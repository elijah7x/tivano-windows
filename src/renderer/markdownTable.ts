// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano macOS v3.4.0:
//   Tivano/UI/Markdown/MarkdownTableLayout.swift
//   Tivano/UI/Markdown/MarkdownParser.swift (table row and <br> handling)
// CoreText measurement is translated to canvas measurement when a DOM is
// available, with a deterministic offline estimator for the unit-test VM.

export interface MarkdownTableCellMetrics {
  minWidth: number;
  maxWidth: number;
  totalWidth: number;
}

export interface MarkdownTableColumnPlan {
  columnWidths: number[];
  tableWidth: number;
  overflows: boolean;
}

export type MarkdownTableAlignment = "leading" | "center" | "trailing";

/** Swift `MarkdownParser.tableDelimiterAlignments`. */
export function tableDelimiterAlignments(line: string): MarkdownTableAlignment[] | null {
  const cells = tableCells(line);
  if (cells.length === 0) return null;
  const out: MarkdownTableAlignment[] = [];
  for (const cell of cells) {
    let body = cell.trim();
    const leading = body.startsWith(":");
    if (leading) body = body.slice(1);
    const trailing = body.endsWith(":");
    if (trailing) body = body.slice(0, -1);
    if (body.length === 0 || !/^-+$/.test(body)) return null;
    out.push(leading && trailing ? "center" : trailing ? "trailing" : "leading");
  }
  return out;
}

export function normalizedTableAlignments(
  alignments: readonly MarkdownTableAlignment[],
  count: number,
): MarkdownTableAlignment[] {
  if (count <= 0) return [];
  const out = alignments.slice(0, count);
  while (out.length < count) out.push("leading");
  return out;
}

function isEscapedByBackslashesAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 0x5c; i--) slashes++;
  return (slashes & 1) === 1;
}

/** Matched inline backtick spans, using the delimiter run length exactly. */
function matchedBacktickSpans(text: string): Array<[number, number]> {
  if (!text.includes("`")) return [];
  const spans: Array<[number, number]> = [];
  let index = 0;
  while (index < text.length) {
    const ch = text.charCodeAt(index);
    if (ch === 0x5c) {
      const next = text.charCodeAt(index + 1);
      index += next === 0x5c || next === 0x60 ? 2 : 1;
      continue;
    }
    if (ch !== 0x60) {
      index++;
      continue;
    }
    const openStart = index;
    while (index < text.length && text.charCodeAt(index) === 0x60) index++;
    const openCount = index - openStart;
    let scan = index;
    let closeEnd = -1;
    while (scan < text.length) {
      if (text.charCodeAt(scan) !== 0x60) {
        scan++;
        continue;
      }
      const closeStart = scan;
      while (scan < text.length && text.charCodeAt(scan) === 0x60) scan++;
      if (scan - closeStart === openCount) {
        closeEnd = scan;
        break;
      }
    }
    if (closeEnd >= 0) {
      spans.push([openStart, closeEnd]);
      index = closeEnd;
    }
  }
  return spans;
}

function inSpans(index: number, spans: Array<[number, number]>, spanIndex: number): number {
  while (spanIndex < spans.length && index >= spans[spanIndex]![1]) spanIndex++;
  return spanIndex;
}

/** Swift `MarkdownParser.tableCells`: escaped pipes and pipes inside matched code spans do not split. */
export function tableCells(line: string): string[] {
  let content = line.trim();
  if (content.startsWith("|")) content = content.slice(1);
  if (content.endsWith("|") && !isEscapedByBackslashesAt(content, content.length - 1)) {
    content = content.slice(0, -1);
  }
  const spans = matchedBacktickSpans(content);
  const cells: string[] = [];
  let cellStart = 0;
  let spanIndex = 0;
  let index = 0;
  while (index < content.length) {
    spanIndex = inSpans(index, spans, spanIndex);
    if (spanIndex < spans.length) {
      const [lo, hi] = spans[spanIndex]!;
      if (index >= lo && index < hi) {
        index = hi;
        spanIndex++;
        continue;
      }
    }
    if (content.charCodeAt(index) === 0x7c && !isEscapedByBackslashesAt(content, index)) {
      cells.push(unescapeTableCellPipes(content.slice(cellStart, index)));
      index++;
      cellStart = index;
      continue;
    }
    index++;
  }
  cells.push(unescapeTableCellPipes(content.slice(cellStart)));
  return cells;
}

function unescapeTableCellPipes(raw: string): string {
  const cell = raw.trim();
  if (!cell.includes("\\") || !cell.includes("|")) return cell;
  let out = "";
  let index = 0;
  while (index < cell.length) {
    if (cell.charCodeAt(index) !== 0x5c) {
      out += cell[index];
      index++;
      continue;
    }
    let run = 0;
    while (index < cell.length && cell.charCodeAt(index) === 0x5c) {
      run++;
      index++;
    }
    if (index < cell.length && cell.charCodeAt(index) === 0x7c) {
      const keep = (run & 1) === 1 ? run - 1 : run;
      out += "\\".repeat(keep) + "|";
      index++;
    } else {
      out += "\\".repeat(run);
    }
  }
  return out;
}

function matchHTMLBreakTag(text: string, start: number): number {
  if (text.charCodeAt(start) !== 0x3c) return -1;
  const b = text.charCodeAt(start + 1);
  const r = text.charCodeAt(start + 2);
  if ((b !== 0x62 && b !== 0x42) || (r !== 0x72 && r !== 0x52)) return -1;
  let cursor = start + 3;
  while (cursor < text.length && (text.charCodeAt(cursor) === 0x20 || text.charCodeAt(cursor) === 0x09)) cursor++;
  if (text.charCodeAt(cursor) === 0x3e) return cursor + 1;
  if (text.charCodeAt(cursor) === 0x2f && text.charCodeAt(cursor + 1) === 0x3e) return cursor + 2;
  return -1;
}

/** Swift `MarkdownParser.normalizeTableCell`: `<br>` outside inline code becomes a newline. */
export function normalizeTableCell(raw: string): string {
  if (!raw.includes("<")) return raw;
  const spans = matchedBacktickSpans(raw);
  let out = "";
  let copiedTo = 0;
  let didReplace = false;
  let spanIndex = 0;
  let index = 0;
  while (index < raw.length) {
    spanIndex = inSpans(index, spans, spanIndex);
    if (spanIndex < spans.length) {
      const [lo, hi] = spans[spanIndex]!;
      if (index >= lo && index < hi) {
        index = hi;
        spanIndex++;
        continue;
      }
    }
    if (raw.charCodeAt(index) === 0x3c && !isEscapedByBackslashesAt(raw, index)) {
      const end = matchHTMLBreakTag(raw, index);
      if (end >= 0) {
        if (!didReplace) {
          out = raw.slice(0, index);
          didReplace = true;
        } else {
          out += raw.slice(copiedTo, index);
        }
        out = out.replace(/[ \t]+$/, "") + "\n";
        index = end;
        while (index < raw.length && (raw.charCodeAt(index) === 0x20 || raw.charCodeAt(index) === 0x09)) index++;
        copiedTo = index;
        continue;
      }
    }
    index++;
  }
  return didReplace ? out + raw.slice(copiedTo) : raw;
}

/** Exact port of `MarkdownTableSolver.solveColumns`. */
export function solveColumns(
  minimums: readonly number[],
  maximums: readonly number[],
  totals: readonly number[] = [],
  availableWidth: number,
  columnSpacing: number,
  dampingExponent = 0.85,
): MarkdownTableColumnPlan {
  const count = Math.max(minimums.length, maximums.length);
  if (count === 0) return { columnWidths: [], tableWidth: 0, overflows: false };
  const spacing = Number.isFinite(columnSpacing) ? Math.max(0, columnSpacing) : 0;
  const minW = Array<number>(count).fill(0);
  const maxW = Array<number>(count).fill(0);
  const demand = Array<number>(count).fill(0);
  for (let i = 0; i < count; i++) {
    const rawMin = i < minimums.length && Number.isFinite(minimums[i]!) ? minimums[i]! : 0;
    const rawMax = i < maximums.length && Number.isFinite(maximums[i]!) ? maximums[i]! : 0;
    const rawTotal = i < totals.length && Number.isFinite(totals[i]!) ? totals[i]! : rawMax;
    const lo = Math.max(0, Math.ceil(rawMin));
    const hi = Math.max(lo, Math.ceil(rawMax));
    minW[i] = lo;
    maxW[i] = hi;
    demand[i] = Math.max(hi, Math.ceil(rawTotal));
  }
  const totalSpacing = Math.max(0, count - 1) * spacing;
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    const widths = maxW.map((w) => Math.min(w, 360));
    return {
      columnWidths: widths,
      tableWidth: widths.reduce((a, b) => a + b, 0) + totalSpacing,
      overflows: false,
    };
  }
  const assignable = Math.max(0, availableWidth - totalSpacing);
  const sumMin = minW.reduce((a, b) => a + b, 0);
  const sumMax = maxW.reduce((a, b) => a + b, 0);
  if (sumMax <= assignable) {
    return { columnWidths: maxW, tableWidth: sumMax + totalSpacing, overflows: false };
  }
  if (sumMin > assignable) {
    return { columnWidths: minW, tableWidth: sumMin + totalSpacing, overflows: true };
  }

  const targetTotal = Math.round(assignable);
  const widths = minW.slice();
  let remaining = Math.max(0, targetTotal - sumMin);
  let active: number[] = [];
  for (let i = 0; i < count; i++) if (widths[i]! < maxW[i]!) active.push(i);
  const exponent = Number.isFinite(dampingExponent) ? dampingExponent : 0.85;
  while (remaining > 1e-9 && active.length > 0) {
    const weights = active.map((col) => Math.pow(Math.max(1, demand[col]! - widths[col]!), exponent));
    const weightSum = weights.reduce((a, b) => a + b, 0);
    if (weightSum <= 0) break;
    const iterationRemaining = remaining;
    let consumed = 0;
    let clampedAny = false;
    const nextActive: number[] = [];
    for (let idx = 0; idx < active.length; idx++) {
      const col = active[idx]!;
      const share = iterationRemaining * (weights[idx]! / weightSum);
      if (widths[col]! + share >= maxW[col]! - 1e-9) {
        consumed += maxW[col]! - widths[col]!;
        widths[col] = maxW[col]!;
        clampedAny = true;
      } else {
        nextActive.push(col);
      }
    }
    if (clampedAny) {
      remaining = Math.max(0, iterationRemaining - consumed);
      active = nextActive;
    } else {
      for (let idx = 0; idx < active.length; idx++) {
        const col = active[idx]!;
        widths[col] = Math.min(maxW[col]!, widths[col]! + iterationRemaining * (weights[idx]! / weightSum));
      }
      remaining = 0;
    }
  }

  const rounded = Array<number>(count).fill(0);
  const remainders: Array<{ col: number; frac: number }> = [];
  let roundedSum = 0;
  for (let i = 0; i < count; i++) {
    const lo = Math.floor(minW[i]!);
    const hi = Math.floor(maxW[i]!);
    const clamped = Math.min(hi, Math.max(lo, widths[i]!));
    const base = Math.min(hi, Math.max(lo, Math.floor(clamped)));
    rounded[i] = base;
    roundedSum += base;
    remainders.push({ col: i, frac: clamped - base });
  }
  let delta = targetTotal - roundedSum;
  if (delta > 0) {
    remainders.sort((a, b) => b.frac - a.frac || a.col - b.col);
    for (const entry of remainders) {
      if (delta <= 0) break;
      if (rounded[entry.col]! < Math.floor(maxW[entry.col]!)) {
        rounded[entry.col]!++;
        delta--;
      }
    }
    for (let col = 0; delta > 0 && col < count; col++) {
      const room = Math.floor(maxW[col]!) - rounded[col]!;
      const give = Math.min(room, delta);
      rounded[col]! += give;
      delta -= give;
    }
  } else if (delta < 0) {
    remainders.sort((a, b) => a.frac - b.frac || b.col - a.col);
    for (const entry of remainders) {
      if (delta >= 0) break;
      if (rounded[entry.col]! > Math.floor(minW[entry.col]!)) {
        rounded[entry.col]!--;
        delta++;
      }
    }
    for (let col = 0; delta < 0 && col < count; col++) {
      const room = rounded[col]! - Math.floor(minW[col]!);
      const take = Math.min(room, -delta);
      rounded[col]! -= take;
      delta += take;
    }
  }
  const finalWidths = rounded;
  return {
    columnWidths: finalWidths,
    tableWidth: finalWidths.reduce((a, b) => a + b, 0) + totalSpacing,
    overflows: false,
  };
}

const enum MeasureKind {
  body = 0,
  strong = 1,
  code = 2,
  em = 3,
}

interface FormattedCell {
  text: string;
  kinds: MeasureKind[];
}

const INLINE_MEASURE_RE =
  /!\[([^\]]{0,200})\]\(([^)\s]{1,2048})\)|\[([^\]]{0,500})\]\(([^)\s]{1,2048})\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~/g;

function formattedCell(normalized: string): FormattedCell {
  const pieces: string[] = [];
  const kinds: MeasureKind[] = [];
  const push = (text: string, kind: MeasureKind): void => {
    pieces.push(text);
    for (let i = 0; i < text.length; i++) kinds.push(kind);
  };
  let last = 0;
  INLINE_MEASURE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_MEASURE_RE.exec(normalized)) !== null) {
    if (m.index > last) push(normalized.slice(last, m.index), MeasureKind.body);
    if (m[1] !== undefined) push(m[1], MeasureKind.body);
    else if (m[3] !== undefined) push(m[3], MeasureKind.body);
    else if (m[5] !== undefined) push(m[5], MeasureKind.code);
    else if (m[6] !== undefined) push(m[6], MeasureKind.strong);
    else if (m[7] !== undefined) push(m[7], MeasureKind.em);
    else if (m[8] !== undefined) push(m[8], MeasureKind.body);
    last = m.index + m[0].length;
  }
  if (last < normalized.length) push(normalized.slice(last), MeasureKind.body);
  return { text: pieces.join(""), kinds };
}

let measureCanvas: CanvasRenderingContext2D | null | undefined;
let proseFontFamily = '-apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif';
let codeFontFamily = 'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace';

function canvasMeasure(text: string, size: number, kind: MeasureKind, isHeader: boolean): number | null {
  if (typeof document === "undefined") return null;
  if (measureCanvas === undefined) {
    measureCanvas = document.createElement("canvas").getContext("2d");
  }
  if (!measureCanvas) return null;
  const weight = isHeader ? 600 : kind === MeasureKind.strong ? 700 : 400;
  const style = kind === MeasureKind.em ? "italic " : "";
  const family = kind === MeasureKind.code ? codeFontFamily : proseFontFamily;
  measureCanvas.font = `${style}${weight} ${size}px ${family}`;
  const width = measureCanvas.measureText(text).width;
  return Number.isFinite(width) && width > 0 ? width : null;
}

function isCJKCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x2e80 && cp <= 0x2fdf) ||
    (cp >= 0x3001 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0x31f0 && cp <= 0x31ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xd7b0 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fa1f) ||
    (cp >= 0x30000 && cp <= 0x323af)
  );
}

function fallbackWidth(text: string, size: number, kind: MeasureKind): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (/\s/u.test(ch)) units += 0.3;
    else if (isCJKCodePoint(cp)) units += 1.0;
    else if (cp >= 0x41 && cp <= 0x5a) units += 0.62;
    else if (cp >= 0x30 && cp <= 0x39) units += 0.56;
    else if (cp < 0x80) units += /[\w]/.test(ch) ? 0.52 : 0.38;
    else units += 0.62;
  }
  if (kind === MeasureKind.strong) units *= 1.045;
  if (kind === MeasureKind.code) units *= 1.08;
  return units * size;
}

function measureRange(
  cell: FormattedCell,
  start: number,
  end: number,
  pointSize: number,
  codePointSize: number,
  isHeader: boolean,
): number {
  if (end <= start) return 0;
  let raw = 0;
  let pos = start;
  while (pos < end) {
    const kind = cell.kinds[pos] ?? MeasureKind.body;
    let next = pos + 1;
    while (next < end && (cell.kinds[next] ?? MeasureKind.body) === kind) next++;
    const text = cell.text.slice(pos, next);
    const size = kind === MeasureKind.code ? codePointSize : pointSize;
    raw += canvasMeasure(text, size, kind, isHeader) ?? fallbackWidth(text, size, kind);
    pos = next;
  }
  return Math.ceil(raw) + 2;
}

const metricsCache = new Map<string, MarkdownTableCellMetrics>();
const METRICS_LIMIT = 2048;

/** Translated `MarkdownTableSolver.measureCell`, preserving its token/CJK floors and caps. */
export function measureCell(
  raw: string,
  pointSize: number,
  codePointSize: number,
  isHeader: boolean,
): MarkdownTableCellMetrics {
  const normalized = normalizeTableCell(raw);
  const safePoint = Number.isFinite(pointSize) && pointSize > 0 ? pointSize : 13;
  const safeCode = Number.isFinite(codePointSize) && codePointSize > 0
    ? codePointSize
    : Math.max(9, safePoint - 1);
  const key = `${normalized}\0${isHeader}\0${safePoint}\0${safeCode}\0${proseFontFamily}\0${codeFontFamily}`;
  const hit = metricsCache.get(key);
  if (hit) return hit;

  const cell = formattedCell(normalized);
  if (cell.text.length === 0) return { minWidth: 0, maxWidth: 0, totalWidth: 0 };
  const lines: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < cell.text.length; i++) {
    if (cell.text.charCodeAt(i) === 10) {
      let end = i;
      if (end > start && cell.text.charCodeAt(end - 1) === 13) end--;
      lines.push([start, end]);
      start = i + 1;
    }
  }
  let finalEnd = cell.text.length;
  if (finalEnd > start && cell.text.charCodeAt(finalEnd - 1) === 13) finalEnd--;
  lines.push([start, finalEnd]);

  const tokenCap = Math.round(safePoint * 13);
  let maxWidth = 0;
  let totalWidth = 0;
  let tokenMin = 0;
  let cjkClusterMin = 0;

  for (const [segStart, segEnd] of lines) {
    if (segEnd <= segStart) continue;
    const segWidth = measureRange(cell, segStart, segEnd, safePoint, safeCode, isHeader);
    maxWidth = Math.max(maxWidth, segWidth);
    totalWidth += segWidth;

    const tokens: Array<{ chars: number; start: number; end: number }> = [];
    const cjks: Array<{ chars: number; start: number; end: number }> = [];
    const record = (
      list: Array<{ chars: number; start: number; end: number }>,
      chars: number,
      a: number,
      b: number,
    ): void => {
      if (chars <= 0 || a >= b) return;
      if (list.length < 4) list.push({ chars, start: a, end: b });
      else {
        let minIndex = 0;
        for (let i = 1; i < list.length; i++) if (list[i]!.chars < list[minIndex]!.chars) minIndex = i;
        if (chars > list[minIndex]!.chars) list[minIndex] = { chars, start: a, end: b };
      }
    };
    let tokenStart = -1;
    let tokenChars = 0;
    let cjkStart = -1;
    let cjkChars = 0;
    let cjkClusterEnd = -1;
    const flushToken = (end: number): void => {
      if (tokenStart >= 0) record(tokens, tokenChars, tokenStart, end);
      tokenStart = -1;
      tokenChars = 0;
    };
    const flushCJK = (end: number): void => {
      if (cjkStart >= 0) {
        const clusterEnd = cjkClusterEnd >= 0 ? cjkClusterEnd : end;
        record(cjks, Math.min(cjkChars, 4), cjkStart, clusterEnd);
      }
      cjkStart = -1;
      cjkChars = 0;
      cjkClusterEnd = -1;
    };

    let cursor = segStart;
    while (cursor < segEnd) {
      const cp = cell.text.codePointAt(cursor)!;
      const width = cp > 0xffff ? 2 : 1;
      const next = cursor + width;
      const ch = cell.text.slice(cursor, next);
      if (/\s/u.test(ch)) {
        flushToken(cursor);
        flushCJK(cursor);
      } else if (isCJKCodePoint(cp)) {
        flushToken(cursor);
        if (cjkStart < 0) {
          cjkStart = cursor;
          cjkChars = 1;
        } else cjkChars++;
        if (cjkChars === 4) cjkClusterEnd = next;
      } else {
        flushCJK(cursor);
        if (tokenStart < 0) {
          tokenStart = cursor;
          tokenChars = 1;
        } else tokenChars++;
        if (ch === "/" || ch === "-") flushToken(next);
      }
      cursor = next;
    }
    flushToken(segEnd);
    flushCJK(segEnd);

    if (tokenMin < tokenCap) {
      tokens.sort((a, b) => b.chars - a.chars);
      for (const candidate of tokens) {
        if (tokenMin >= tokenCap) break;
        const width = candidate.start === segStart && candidate.end === segEnd
          ? segWidth
          : measureRange(cell, candidate.start, candidate.end, safePoint, safeCode, isHeader);
        tokenMin = Math.max(tokenMin, Math.min(width, tokenCap));
      }
    }
    for (const candidate of cjks.sort((a, b) => b.chars - a.chars)) {
      const width = candidate.start === segStart && candidate.end === segEnd
        ? segWidth
        : measureRange(cell, candidate.start, candidate.end, safePoint, safeCode, isHeader);
      cjkClusterMin = Math.max(cjkClusterMin, width);
    }
  }

  const headerFloor = isHeader ? Math.min(maxWidth, Math.round(safePoint * 7.5)) : 0;
  const baselineFloor = maxWidth > 0 ? Math.ceil(safePoint * 2.2) : 0;
  const minWidth = Math.min(maxWidth, Math.max(tokenMin, cjkClusterMin, headerFloor, baselineFloor));
  const metrics = { minWidth, maxWidth, totalWidth };
  if (metricsCache.size >= METRICS_LIMIT) metricsCache.delete(metricsCache.keys().next().value!);
  metricsCache.set(key, metrics);
  return metrics;
}

export function measureColumns(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  pointSize: number,
  codePointSize: number,
  streaming = false,
): { minimums: number[]; maximums: number[]; totals: number[] } {
  const minimums = Array<number>(header.length).fill(0);
  const maximums = Array<number>(header.length).fill(0);
  const totals = Array<number>(header.length).fill(0);
  for (let col = 0; col < header.length; col++) {
    const m = measureCell(header[col]!, pointSize, codePointSize, true);
    minimums[col] = Math.max(minimums[col]!, m.minWidth);
    maximums[col] = Math.max(maximums[col]!, m.maxWidth);
    totals[col]! += m.totalWidth;
  }
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const partialTrailing = streaming && rows.length > 1 && rowIndex === rows.length - 1;
    const row = rows[rowIndex]!;
    for (let col = 0; col < Math.min(row.length, header.length); col++) {
      const m = measureCell(row[col]!, pointSize, codePointSize, false);
      minimums[col] = Math.max(minimums[col]!, m.minWidth);
      maximums[col] = Math.max(maximums[col]!, m.maxWidth);
      if (partialTrailing) totals[col] = Math.max(totals[col]!, m.totalWidth);
      else totals[col]! += m.totalWidth;
    }
  }
  return { minimums, maximums, totals };
}

interface StreamingSlot {
  key: string;
  minimums: number[];
  maximums: number[];
  totals: number[];
  rowCount: number;
  availableWidth: number;
  columnSpacing: number;
  plan: MarkdownTableColumnPlan;
}

const streamingSlots: StreamingSlot[] = [];
const STREAMING_SLOT_LIMIT = 48;

/** Exact port of the streaming-slot latch in `MarkdownTableSolver.resolvePlan`. */
export function resolveMeasuredPlan(input: {
  scopeKey?: string | undefined;
  header: readonly string[];
  minimums: readonly number[];
  maximums: readonly number[];
  totals: readonly number[];
  rowCount: number;
  availableWidth: number;
  columnSpacing: number;
  streaming: boolean;
}): MarkdownTableColumnPlan {
  const key = `${input.scopeKey ?? ""}\0${input.header.join("\u001f")}`;
  if (!input.streaming) {
    const at = streamingSlots.findIndex((s) => s.key === key);
    if (at >= 0) streamingSlots.splice(at, 1);
    return solveColumns(
      input.minimums,
      input.maximums,
      input.totals,
      input.availableWidth,
      input.columnSpacing,
    );
  }
  const existingIndex = streamingSlots.findIndex((s) => s.key === key);
  if (existingIndex >= 0) {
    const slot = streamingSlots.splice(existingIndex, 1)[0]!;
    const count = Math.max(slot.minimums.length, input.minimums.length, input.maximums.length);
    const mergedMin = Array<number>(count).fill(0);
    const mergedMax = Array<number>(count).fill(0);
    const mergedTotal = Array<number>(count).fill(0);
    for (let i = 0; i < count; i++) {
      mergedMin[i] = Math.max(slot.minimums[i] ?? 0, input.minimums[i] ?? 0);
      mergedMax[i] = Math.max(slot.maximums[i] ?? 0, input.maximums[i] ?? 0);
      mergedTotal[i] = Math.max(slot.totals[i] ?? 0, input.totals[i] ?? 0);
    }
    const metricsUnchanged =
      mergedMin.length === slot.minimums.length && mergedMin.every((v, i) => v === slot.minimums[i]) &&
      mergedMax.length === slot.maximums.length && mergedMax.every((v, i) => v === slot.maximums[i]) &&
      mergedTotal.length === slot.totals.length && mergedTotal.every((v, i) => v === slot.totals[i]);
    slot.minimums = mergedMin;
    slot.maximums = mergedMax;
    slot.totals = mergedTotal;
    const widthChanged = slot.availableWidth !== input.availableWidth;
    const spacingChanged = slot.columnSpacing !== input.columnSpacing;
    slot.rowCount = input.rowCount;
    if (widthChanged || spacingChanged || !metricsUnchanged) {
      const fresh = solveColumns(
        mergedMin,
        mergedMax,
        mergedTotal,
        input.availableWidth,
        input.columnSpacing,
      );
      const widthDiffExceeded =
        slot.plan.columnWidths.length !== fresh.columnWidths.length ||
        fresh.columnWidths.some((w, i) => Math.abs((slot.plan.columnWidths[i] ?? 0) - w) >= 6);
      if (widthChanged || spacingChanged || widthDiffExceeded) {
        slot.availableWidth = input.availableWidth;
        slot.columnSpacing = input.columnSpacing;
        slot.plan = fresh;
      }
    }
    streamingSlots.push(slot);
    return slot.plan;
  }
  const plan = solveColumns(
    input.minimums,
    input.maximums,
    input.totals,
    input.availableWidth,
    input.columnSpacing,
  );
  if (streamingSlots.length >= STREAMING_SLOT_LIMIT) streamingSlots.shift();
  streamingSlots.push({
    key,
    minimums: input.minimums.slice(),
    maximums: input.maximums.slice(),
    totals: input.totals.slice(),
    rowCount: input.rowCount,
    availableWidth: input.availableWidth,
    columnSpacing: input.columnSpacing,
    plan,
  });
  return plan;
}

export function resolveTablePlan(input: {
  scopeKey?: string | undefined;
  header: readonly string[];
  rows: readonly (readonly string[])[];
  availableWidth: number;
  pointSize: number;
  codePointSize: number;
  columnSpacing?: number;
  streaming: boolean;
}): MarkdownTableColumnPlan {
  const spacing = input.columnSpacing ?? Math.round(input.pointSize * 1.1);
  const bounds = measureColumns(
    input.header,
    input.rows,
    input.pointSize,
    input.codePointSize,
    input.streaming,
  );
  return resolveMeasuredPlan({
    scopeKey: input.scopeKey,
    header: input.header,
    minimums: bounds.minimums,
    maximums: bounds.maximums,
    totals: bounds.totals,
    rowCount: input.rows.length,
    availableWidth: input.availableWidth,
    columnSpacing: spacing,
    streaming: input.streaming,
  });
}

let lastContainerWidth = 0;

export function rememberedTableContainerWidth(): number {
  return lastContainerWidth;
}

export interface TableLayoutInput {
  scopeKey: string;
  header: readonly string[];
  rows: readonly (readonly string[])[];
  streaming: boolean;
}

const tableStyleSubscribers = new Set<() => void>();
let sharedTableStyleObserver: MutationObserver | null = null;

function subscribeTableStyleUpdates(update: () => void): () => void {
  tableStyleSubscribers.add(update);
  if (
    !sharedTableStyleObserver &&
    typeof MutationObserver !== "undefined" &&
    typeof document !== "undefined"
  ) {
    sharedTableStyleObserver = new MutationObserver(() => {
      for (const subscriber of [...tableStyleSubscribers]) subscriber();
    });
    sharedTableStyleObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-appearance"],
    });
  }
  return () => {
    tableStyleSubscribers.delete(update);
    if (tableStyleSubscribers.size === 0) {
      sharedTableStyleObserver?.disconnect();
      sharedTableStyleObserver = null;
    }
  };
}

/** Bind the pure renderer's table DOM to the measured solver without React state. */
export function bindMarkdownTableLayout(frame: HTMLElement, input: TableLayoutInput): () => void {
  const update = (): void => {
    const width = Math.round(frame.clientWidth);
    if (!Number.isFinite(width) || width <= 0) return;
    lastContainerWidth = width;
    const computed = globalThis.getComputedStyle(frame);
    if (computed.fontFamily) proseFontFamily = computed.fontFamily;
    const mono = computed.getPropertyValue("--mono").trim();
    if (mono) codeFontFamily = mono;
    const fontSize = Number.parseFloat(computed.fontSize) || 15;
    const pointSize = fontSize;
    const codeOffset = Number.parseFloat(computed.getPropertyValue("--fs-code-off"));
    const codePointSize = 12 + (Number.isFinite(codeOffset) ? codeOffset : 1);
    const columnSpacing = Math.round(pointSize * 1.1);
    const rowSpacing = Math.round(pointSize * 0.6);
    const horizontalPadding = Math.round(pointSize * 0.95);
    const verticalPadding = Math.round(pointSize * 0.8);
    const innerAvailable = Math.max(1, width - horizontalPadding * 2 - columnSpacing * 2);
    const plan = resolveTablePlan({
      scopeKey: input.scopeKey,
      header: input.header,
      rows: input.rows,
      availableWidth: innerAvailable,
      pointSize,
      codePointSize,
      columnSpacing,
      streaming: input.streaming,
    });
    const wrap = frame.querySelector<HTMLElement>(".md-table-wrap");
    const table = frame.querySelector<HTMLTableElement>("table.md-table");
    if (!wrap || !table) return;
    const displayTableWidth = plan.tableWidth + columnSpacing * 2;
    const cardWidth = Math.min(width, displayTableWidth + horizontalPadding * 2);
    wrap.style.maxWidth = `${cardWidth}px`;
    wrap.style.padding = `${verticalPadding}px ${horizontalPadding}px`;
    table.style.tableLayout = "fixed";
    table.style.borderSpacing = `${columnSpacing}px ${rowSpacing}px`;
    table.style.width = `${displayTableWidth}px`;
    const cols = table.querySelectorAll<HTMLTableColElement>("colgroup col");
    for (let i = 0; i < cols.length; i++) {
      cols[i]!.style.width = `${plan.columnWidths[i] ?? 0}px`;
    }
    table.dataset.mdPlannedWidth = String(displayTableWidth);
    table.dataset.mdOverflows = plan.overflows ? "1" : "0";
  };
  update();
  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(update);
    observer.observe(frame);
  }
  const unsubscribeStyles = subscribeTableStyleUpdates(update);
  return () => {
    observer?.disconnect();
    unsubscribeStyles();
  };
}

/** Test hook: drop measurement and streaming-slot caches. */
export function clearMarkdownTableCaches(): void {
  metricsCache.clear();
  streamingSlots.length = 0;
  lastContainerWidth = 0;
}
