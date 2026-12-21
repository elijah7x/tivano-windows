// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano v3.4.0 (tag v3.4.0):
//   Tivano/Core/Support/SearchTokenizer.swift
//   Tivano/Services/Store/ThreadSearchIndex.swift
// The frozen implementation stores the same four weighted columns in SQLite
// FTS5. Windows keeps the same searchable columns in a memory-resident
// inverted index owned by the main process, while preserving the tokenizer,
// column boundaries, weighted ranking, prefix query semantics, and result
// ordering contract.

import type { ChatThread, Message, Project } from "./types";

const MAX_NON_CJK_INDEX_RUN_BYTES = 96;
const MAX_NON_CJK_INDEX_TOKEN_BYTES = 64;
const MAX_QUERY_UTF8_BYTES = 512;
const MAX_QUERY_CLAUSES = 24;
const USER_COLUMN_LIMIT_BYTES = 256 * 1024;
const ASSISTANT_COLUMN_LIMIT_BYTES = 256 * 1024;
const TOOL_COLUMN_LIMIT_BYTES = 128 * 1024;
const USER_ITEM_LIMIT_BYTES = 64 * 1024;
const ASSISTANT_ITEM_LIMIT_BYTES = 64 * 1024;
const HYDRA_USER_ITEM_LIMIT_BYTES = 8 * 1024;
const PLAN_ITEM_LIMIT_BYTES = 32 * 1024;
const TOOL_DETAIL_LIMIT_BYTES = 512;
const ASSISTANT_CODE_FENCE_THRESHOLD_BYTES = 4_096;
const ASSISTANT_CODE_FENCE_KEEP_BYTES = 512;

// bm25(12.0, 6.0, 3.0, 1.0) in the frozen FTS table: metadata, user text,
// assistant text, then tool metadata/detail.
const COLUMN_WEIGHTS = {
  meta: 12,
  user: 6,
  assistant: 3,
  tool: 1,
} as const;

type ColumnName = keyof typeof COLUMN_WEIGHTS;
type ScalarClass = "upper" | "lower" | "digit";

const encoder = new TextEncoder();
const utf8Bytes = (text: string): number => encoder.encode(text).length;

export function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let total = 0;
  let end = 0;
  for (const ch of text) {
    const count = utf8Bytes(ch);
    if (total + count > maxBytes) break;
    total += count;
    end += ch.length;
  }
  return text.slice(0, end);
}

function utf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let total = 0;
  let start = text.length;
  while (start > 0) {
    // Move over a surrogate pair as one scalar.
    const high = start >= 2 ? text.charCodeAt(start - 2) : 0;
    const low = text.charCodeAt(start - 1);
    const width =
      high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? 2 : 1;
    const ch = text.slice(start - width, start);
    const count = utf8Bytes(ch);
    if (total + count > maxBytes) break;
    total += count;
    start -= width;
  }
  return text.slice(start);
}

function isCJK(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ceaf) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0xac00 && cp <= 0xd7af)
  );
}

const isMark = (ch: string): boolean => /^\p{Mn}$/u.test(ch);
const isAlphanumeric = (ch: string): boolean => {
  if (isCJK(ch)) return false;
  return /^[\p{L}\p{N}]$/u.test(ch);
};

function foldNonCJK(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

function scalarClass(ch: string, fallback: ScalarClass): ScalarClass {
  if (isMark(ch)) return fallback;
  if (/^\p{N}$/u.test(ch)) return "digit";
  if (/^\p{Lu}$/u.test(ch)) return "upper";
  return "lower";
}

function splitNonCJKSubwords(text: string): string[] {
  const chars = Array.from(text);
  if (chars.length <= 1) return chars;
  const classes: ScalarClass[] = [];
  let last: ScalarClass = "lower";
  for (const ch of chars) {
    const current = scalarClass(ch, last);
    classes.push(current);
    last = current;
  }
  const parts: string[] = [];
  let start = 0;
  for (let i = 1; i < chars.length; i += 1) {
    if (isMark(chars[i]!)) continue;
    const prev = classes[i - 1];
    const curr = classes[i];
    const letterDigitBoundary = (prev === "digit") !== (curr === "digit");
    const lowerToUpper = prev === "lower" && curr === "upper";
    let acronymEnd = false;
    if (prev === "upper" && curr === "upper") {
      let next = i + 1;
      while (next < chars.length && isMark(chars[next]!)) next += 1;
      if (next < chars.length && classes[next] === "lower") acronymEnd = true;
    }
    if (letterDigitBoundary || lowerToUpper || acronymEnd) {
      parts.push(chars.slice(start, i).join(""));
      start = i;
    }
  }
  parts.push(chars.slice(start).join(""));
  return parts;
}

/** Frozen SearchTokenizer.indexTokens: CJK unigrams+bigrams, folded non-CJK
 *  words, and camel/alphanumeric subwords, all bounded by the same byte caps. */
export function indexTokens(text: string, maxUTF8Bytes = 262_144): string {
  const bounded = utf8Prefix(text, maxUTF8Bytes);
  if (!bounded) return "";
  const output: string[] = [];
  let cjkRun: string[] = [];
  let wordRun: string[] = [];
  let wordRunBytes = 0;

  const flushCJK = () => {
    if (cjkRun.length === 0) return;
    if (cjkRun.length >= 2) {
      for (let i = 0; i < cjkRun.length - 1; i += 1) output.push(cjkRun[i]! + cjkRun[i + 1]!);
    }
    output.push(...cjkRun);
    cjkRun = [];
  };

  const flushWord = () => {
    if (wordRun.length === 0) return;
    const run = wordRun.join("");
    const runBytes = wordRunBytes;
    wordRun = [];
    wordRunBytes = 0;
    if (runBytes > MAX_NON_CJK_INDEX_RUN_BYTES) return;
    const emitted = new Set<string>();
    const full = foldNonCJK(run);
    if (full && utf8Bytes(full) <= MAX_NON_CJK_INDEX_TOKEN_BYTES) {
      emitted.add(full);
      output.push(full);
    }
    const subwords = splitNonCJKSubwords(run);
    if (subwords.length > 1) {
      for (const subword of subwords) {
        const normalized = foldNonCJK(subword);
        if (
          normalized &&
          utf8Bytes(normalized) <= MAX_NON_CJK_INDEX_TOKEN_BYTES &&
          !emitted.has(normalized)
        ) {
          emitted.add(normalized);
          output.push(normalized);
        }
      }
    }
  };

  for (const ch of bounded) {
    if (isCJK(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (isAlphanumeric(ch)) {
      flushCJK();
      wordRun.push(ch);
      wordRunBytes += utf8Bytes(ch);
    } else if (wordRun.length > 0 && isMark(ch)) {
      wordRun.push(ch);
      wordRunBytes += utf8Bytes(ch);
    } else {
      flushCJK();
      flushWord();
    }
  }
  flushCJK();
  flushWord();
  return output.join(" ");
}

interface QueryClause {
  term: string;
  prefix: boolean;
}

/** Frozen SearchTokenizer.ftsQuery translated into structured clauses: plain
 *  non-CJK terms are prefix queries; CJK bigrams/unigrams are exact terms. */
export function queryClauses(rawQuery: string): QueryClause[] {
  const bounded = utf8Prefix(rawQuery, MAX_QUERY_UTF8_BYTES);
  if (!bounded) return [];
  const clauses: QueryClause[] = [];
  const seen = new Set<string>();
  const append = (term: string, prefix: boolean) => {
    if (!term || clauses.length >= MAX_QUERY_CLAUSES) return;
    const key = `${prefix ? "p" : "e"}:${term}`;
    if (!seen.has(key)) {
      seen.add(key);
      clauses.push({ term, prefix });
    }
  };
  let cjkRun: string[] = [];
  let wordRun: string[] = [];
  const flushCJK = () => {
    if (cjkRun.length === 0) return;
    if (cjkRun.length === 1) append(cjkRun[0]!, false);
    else {
      for (let i = 0; i < cjkRun.length - 1; i += 1) append(cjkRun[i]! + cjkRun[i + 1]!, false);
    }
    cjkRun = [];
  };
  const flushWord = () => {
    if (wordRun.length === 0) return;
    const run = wordRun.join("");
    wordRun = [];
    const subwords = splitNonCJKSubwords(run);
    const terms = subwords.length > 1 ? subwords : [run];
    for (const part of terms) append(foldNonCJK(part), true);
  };
  for (const ch of bounded) {
    if (clauses.length >= MAX_QUERY_CLAUSES) break;
    if (isCJK(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (isAlphanumeric(ch)) {
      flushCJK();
      wordRun.push(ch);
    } else if (wordRun.length > 0 && isMark(ch)) {
      wordRun.push(ch);
    } else {
      flushCJK();
      flushWord();
    }
  }
  flushCJK();
  flushWord();
  return clauses;
}

class BoundedColumn {
  readonly limitBytes: number;
  text = "";
  private bytes = 0;
  constructor(limitBytes: number) {
    this.limitBytes = limitBytes;
  }
  get isFull(): boolean {
    return this.bytes >= this.limitBytes;
  }
  append(chunk: string | undefined, itemLimitBytes?: number) {
    if (!chunk || this.isFull) return;
    let fitted = itemLimitBytes ? utf8Prefix(chunk, itemLimitBytes) : chunk;
    if (!fitted) return;
    const separatorBytes = this.text ? 1 : 0;
    const remaining = this.limitBytes - this.bytes - separatorBytes;
    if (remaining <= 0) {
      this.bytes = this.limitBytes;
      return;
    }
    fitted = utf8Prefix(fitted, remaining);
    if (!fitted) {
      this.bytes = this.limitBytes;
      return;
    }
    if (this.text) this.text += "\n";
    this.text += fitted;
    this.bytes += separatorBytes + utf8Bytes(fitted);
  }
}

function trimLargeFencedCodeBlocks(text: string): string {
  if (
    utf8Bytes(text) <= ASSISTANT_CODE_FENCE_THRESHOLD_BYTES ||
    (!text.includes("```") && !text.includes("~~~"))
  ) {
    return text;
  }
  const lines = text.split(/(?<=\n)/);
  let output = "";
  let inFence = false;
  let fenceChar = "";
  let fenceLength = 0;
  let fenceBody = "";
  const opener = (line: string): { char: string; length: number } | null => {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!match) return null;
    const run = match[1]!;
    if (run.charAt(0) === "`" && line.slice(match[0].length).includes("`")) return null;
    return { char: run.charAt(0), length: run.length };
  };
  const closer = (line: string): boolean => {
    if (!fenceChar) return false;
    const escaped = fenceChar === "`" ? "`" : "~";
    return new RegExp(`^ {0,3}${escaped}{${fenceLength},}[ \t\r\n]*$`).test(line);
  };
  const flush = () => {
    if (utf8Bytes(fenceBody) > ASSISTANT_CODE_FENCE_THRESHOLD_BYTES) {
      const tail = utf8Suffix(fenceBody, ASSISTANT_CODE_FENCE_KEEP_BYTES);
      output += utf8Prefix(fenceBody, ASSISTANT_CODE_FENCE_KEEP_BYTES);
      output += "\n";
      output += tail;
      if (!tail.endsWith("\n")) output += "\n";
    } else {
      output += fenceBody;
    }
    fenceBody = "";
  };
  for (const line of lines) {
    if (!inFence) {
      const open = opener(line);
      output += line;
      if (open) {
        inFence = true;
        fenceChar = open.char;
        fenceLength = open.length;
        fenceBody = "";
      }
    } else if (closer(line)) {
      flush();
      output += line;
      inFence = false;
    } else {
      fenceBody += line;
    }
  }
  if (inFence) flush();
  return output;
}

function collectMessage(
  message: Message,
  user: BoundedColumn,
  assistant: BoundedColumn,
  tool: BoundedColumn,
) {
  if (user.isFull && assistant.isFull && tool.isFull) return;
  if (message.kind === "tool") {
    tool.append(message.tool?.title ?? message.content);
    if (message.tool?.detail) tool.append(message.tool.detail, TOOL_DETAIL_LIMIT_BYTES);
    for (const path of message.tool?.paths ?? []) tool.append(path);
    return;
  }
  if (message.kind === "plan") {
    assistant.append(message.content, PLAN_ITEM_LIMIT_BYTES);
    return;
  }
  if (message.kind === "reasoning" || message.kind === "todos" || message.kind === "notice") return;
  if (message.role === "user") {
    if (message.hydraHeads || message.hydraBrief) {
      assistant.append(message.content, HYDRA_USER_ITEM_LIMIT_BYTES);
    } else {
      user.append(message.content, USER_ITEM_LIMIT_BYTES);
    }
    return;
  }
  if (message.role === "assistant") {
    if (message.status === "streaming") return;
    assistant.append(trimLargeFencedCodeBlocks(message.content), ASSISTANT_ITEM_LIMIT_BYTES);
  }
}

export interface ThreadSearchResult {
  orderedIDs: string[];
  totalCount: number;
  /** Newest content excerpt keyed by thread id, populated by the main-owned
   *  search service. Title-only matches have no excerpt. */
  snippets?: Record<string, string>;
}

/** Frozen SearchTokenizer.snippet: find the raw query (or one of its indexed
 *  word/CJK candidates), collapse whitespace inside a 56-character radius,
 *  and mark clipped context with ellipses. */
export function searchSnippet(text: string, query: string, radius = 56): string | null {
  const trimmedQuery = query.trim();
  if (!trimmedQuery || !text) return null;
  const foldedText = foldNonCJK(text);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (term: string) => {
    const folded = foldNonCJK(term.trim());
    if (!folded || seen.has(folded)) return;
    seen.add(folded);
    candidates.push(term.trim());
  };
  addCandidate(trimmedQuery);
  let cjkRun: string[] = [];
  let wordRun: string[] = [];
  const flushCJK = () => {
    if (!cjkRun.length) return;
    addCandidate(cjkRun.join(""));
    if (cjkRun.length >= 2) {
      for (let i = 0; i < cjkRun.length - 1; i += 1) addCandidate(cjkRun[i]! + cjkRun[i + 1]!);
    }
    cjkRun = [];
  };
  const flushWord = () => {
    if (!wordRun.length) return;
    const run = wordRun.join("");
    const subwords = splitNonCJKSubwords(run);
    if (subwords.length > 1) for (const subword of subwords) addCandidate(subword);
    else addCandidate(run);
    wordRun = [];
  };
  for (const ch of utf8Prefix(trimmedQuery, MAX_QUERY_UTF8_BYTES)) {
    if (isCJK(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (isAlphanumeric(ch)) {
      flushCJK();
      wordRun.push(ch);
    } else if (wordRun.length > 0 && isMark(ch)) {
      wordRun.push(ch);
    } else {
      flushCJK();
      flushWord();
    }
  }
  flushCJK();
  flushWord();

  let matchStart = -1;
  let matchEnd = -1;
  for (const candidate of candidates) {
    const foldedCandidate = foldNonCJK(candidate);
    const at = foldedText.indexOf(foldedCandidate);
    if (at >= 0) {
      // ASCII/CJK candidates occupy the same number of UTF-16 units after
      // folding for ordinary input; for combining-mark input this nearest
      // window is still the same bounded excerpt the palette displays.
      matchStart = at;
      matchEnd = at + candidate.length;
      break;
    }
  }
  if (matchStart < 0) return null;

  const effectiveRadius = Math.max(0, radius);
  const windowStart = Math.max(0, matchStart - effectiveRadius);
  const windowEnd = Math.min(text.length, matchEnd + effectiveRadius);
  const collapsed = text
    .slice(windowStart, windowEnd)
    .split(/\s+/u)
    .filter(Boolean)
    .join(" ");
  if (!collapsed) return null;
  const leading = /\S/u.test(text.slice(0, windowStart));
  const trailing = /\S/u.test(text.slice(windowEnd));
  return `${leading ? "…" : ""}${collapsed}${trailing ? "…" : ""}`;
}

interface IndexEntry {
  frequencies: Record<ColumnName, number>;
  updatedAt: number;
}

interface IndexDocument {
  totalLength: number;
  updatedAt: number;
}

const emptyFrequencies = (): Record<ColumnName, number> => ({
  meta: 0,
  user: 0,
  assistant: 0,
  tool: 0,
});

/** Memory-resident Windows counterpart of the frozen shared ThreadSearchIndex. */
export class ThreadSearchIndex {
  private readonly inverted = new Map<string, Map<string, IndexEntry>>();
  private readonly documents = new Map<string, IndexDocument>();
  private readonly documentTokens = new Map<string, Set<string>>();
  private readonly projectNames: Map<string, string>;
  private totalDocumentLength = 0;
  private averageDocumentLength = 0;

  constructor(threads: readonly ChatThread[], projects: readonly Project[]) {
    this.projectNames = new Map(projects.map((p) => [p.id, p.name]));
    for (const thread of threads) this.upsertThread(thread);
  }

  /** Replace one thread's indexed document, the incremental counterpart of
   *  the frozen write queue's dirty-thread reindex. */
  /** Project names live outside the thread documents in the frozen metadata
   *  snapshot. Refreshing the map here lets the service reindex only affected
   *  dirty threads instead of throwing away the whole inverted index. */
  updateProjects(projects: readonly Project[]): void {
    this.projectNames.clear();
    for (const project of projects) this.projectNames.set(project.id, project.name);
  }

  upsertThread(thread: ChatThread): void {
    this.removeThread(thread.id);
    this.addThread(thread, this.projectNames);
  }

  /** Remove a thread document without touching any other posting. */
  removeThread(threadID: string): void {
    const document = this.documents.get(threadID);
    if (!document) return;
    this.totalDocumentLength -= document.totalLength;
    this.documents.delete(threadID);
    for (const token of this.documentTokens.get(threadID) ?? []) {
      const postings = this.inverted.get(token);
      if (!postings) continue;
      postings.delete(threadID);
      if (postings.size === 0) this.inverted.delete(token);
    }
    this.documentTokens.delete(threadID);
    this.refreshAverageDocumentLength();
  }

  private refreshAverageDocumentLength(): void {
    this.averageDocumentLength = this.totalDocumentLength / Math.max(1, this.documents.size);
  }

  private addThread(thread: ChatThread, projectNames: Map<string, string>) {
    const metaParts = [thread.title];
    const projectName = thread.projectId ? projectNames.get(thread.projectId) : undefined;
    if (projectName) metaParts.push(projectName);
    if (thread.branch) metaParts.push(thread.branch);
    if (thread.hydraHead?.name) metaParts.push(thread.hydraHead.name);
    if (thread.hydraHead?.task) metaParts.push(thread.hydraHead.task);

    const user = new BoundedColumn(USER_COLUMN_LIMIT_BYTES);
    const assistant = new BoundedColumn(ASSISTANT_COLUMN_LIMIT_BYTES);
    const tool = new BoundedColumn(TOOL_COLUMN_LIMIT_BYTES);
    // The frozen extractor walks newest-first and stops once every bounded
    // column is full; the same order gives current content ranking precedence.
    for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
      if (user.isFull && assistant.isFull && tool.isFull) break;
      collectMessage(thread.messages[i]!, user, assistant, tool);
    }

    const columns: Record<ColumnName, string> = {
      meta: indexTokens(metaParts.filter(Boolean).join("\n")),
      user: indexTokens(user.text, USER_COLUMN_LIMIT_BYTES),
      assistant: indexTokens(assistant.text, ASSISTANT_COLUMN_LIMIT_BYTES),
      tool: indexTokens(tool.text, TOOL_COLUMN_LIMIT_BYTES),
    };
    const lengths: Record<ColumnName, number> = { meta: 0, user: 0, assistant: 0, tool: 0 };
    const byToken = new Map<string, IndexEntry>();
    for (const column of Object.keys(columns) as ColumnName[]) {
      for (const token of columns[column].split(" ")) {
        if (!token) continue;
        lengths[column] += 1;
        const entry = byToken.get(token) ?? {
          frequencies: emptyFrequencies(),
          updatedAt: thread.updatedAt,
        };
        entry.frequencies[column] += 1;
        byToken.set(token, entry);
      }
    }
    const totalLength = lengths.meta + lengths.user + lengths.assistant + lengths.tool;
    this.documents.set(thread.id, { totalLength, updatedAt: thread.updatedAt });
    this.documentTokens.set(thread.id, new Set(byToken.keys()));
    this.totalDocumentLength += totalLength;
    this.refreshAverageDocumentLength();
    for (const [token, entry] of byToken) {
      let postings = this.inverted.get(token);
      if (!postings) {
        postings = new Map();
        this.inverted.set(token, postings);
      }
      postings.set(thread.id, entry);
    }
  }

  /** bm25(12,6,3,1)-shaped positive score for one FTS query phrase. FTS5
   *  multiplies this by -1 so ascending rank order is best-first; sorting this
   *  positive value descending preserves the same order. Prefix phrases use
   *  one idf for the union of their expanded tokens, while weighted phrase
   *  frequency is the sum of each occurrence's column weight. */
  private clauseScore(
    idf: number,
    threadID: string,
    tokenEntries: Array<[string, IndexEntry]>,
  ): number {
    const document = this.documents.get(threadID);
    if (!document) return 0;
    let phraseFrequency = 0;
    for (const [, entry] of tokenEntries) {
      for (const column of Object.keys(COLUMN_WEIGHTS) as ColumnName[]) {
        phraseFrequency += entry.frequencies[column] * COLUMN_WEIGHTS[column];
      }
    }
    if (phraseFrequency === 0) return 0;
    const k1 = 1.2;
    const b = 0.75;
    const average = this.averageDocumentLength || 1;
    return (
      idf *
      ((phraseFrequency * (k1 + 1)) /
        (phraseFrequency + k1 * (1 - b + (b * document.totalLength) / average)))
    );
  }

  /** Returns ranked matching ids. Multiple query clauses combine with FTS-like
   *  AND semantics; non-CJK terms are prefix matches exactly as in the frozen
   *  quoted `term*` query. */
  search(query: string, scopeIDs?: ReadonlySet<string>, limit = 50): ThreadSearchResult {
    const clauses = queryClauses(query);
    if (clauses.length === 0) return { orderedIDs: [], totalCount: 0 };
    if (scopeIDs && scopeIDs.size === 0) return { orderedIDs: [], totalCount: 0 };
    let candidates: Map<string, { score: number; updatedAt: number }> | null = null;

    for (const clause of clauses) {
      const hits = new Map<string, { score: number; updatedAt: number }>();
      const matchingPostings: Array<[string, Map<string, IndexEntry>]> = [];
      const hitDocumentIDs = new Set<string>();
      for (const [token, postings] of this.inverted) {
        if (clause.prefix ? !token.startsWith(clause.term) : token !== clause.term) continue;
        matchingPostings.push([token, postings]);
        for (const threadID of postings.keys()) hitDocumentIDs.add(threadID);
      }
      const documentCount = this.documents.size;
      const hitCount = hitDocumentIDs.size;
      if (documentCount > 0 && hitCount > 0) {
        let idf = Math.log((documentCount - hitCount + 0.5) / (hitCount + 0.5));
        if (idf <= 0) idf = 1e-6;
        const entriesByThread = new Map<string, Array<[string, IndexEntry]>>();
        for (const [token, postings] of matchingPostings) {
          for (const [threadID, entry] of postings) {
            if (scopeIDs && !scopeIDs.has(threadID)) continue;
            const entries = entriesByThread.get(threadID) ?? [];
            entries.push([token, entry]);
            entriesByThread.set(threadID, entries);
          }
        }
        for (const [threadID, entries] of entriesByThread) {
          const document = this.documents.get(threadID);
          if (!document) continue;
          hits.set(threadID, {
            score: this.clauseScore(idf, threadID, entries),
            updatedAt: document.updatedAt,
          });
        }
      }
      if (!candidates) {
        candidates = hits;
      } else {
        for (const [id, hit] of candidates) {
          const next = hits.get(id);
          if (!next) candidates.delete(id);
          else hit.score += next.score;
        }
      }
      if (candidates.size === 0) break;
    }

    const ordered = [...(candidates ?? [])]
      .sort((a, b) => b[1].score - a[1].score)
      .map(([id]) => id);
    const effectiveLimit = Math.max(0, limit);
    return {
      orderedIDs: ordered.slice(0, effectiveLimit),
      totalCount: ordered.length,
    };
  }
}
