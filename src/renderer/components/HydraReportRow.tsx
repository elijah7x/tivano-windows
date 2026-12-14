// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-31.
// Ported from Tivano/App/Views/Chat/TimelineRows.swift and
// Tivano/App/Views/Chat/HydraReportsPopover.swift at macOS v3.2.2
// (7e5e17bdc440ac8c472460ab5e3b37bdb37d4660).
// Frozen HydraReportRow + HydraReportsPopover: a heads' report batch
// renders on the user's side as a pill — glyphs, "Hank and Walter are
// done" — that opens the digest popover: intro, then one card per head
// with its outcome, its landed files and its report. With several heads
// the reports start collapsed to their files; a single head reads whole.
// The lead's closing instructions never leave the last head's body.

import { useEffect, useMemo, useRef, useState } from "react";
import { personaAt } from "../../shared/hydraDelegation";
import { parseHydraReportDigest, type Head, type Landing } from "../../shared/hydraReportDigest";
import { useT } from "../locale";
import { translateError } from "../i18n";
import { renderMarkdown } from "../markdown";

const hex = (n: number): string => `#${n.toString(16).padStart(6, "0")}`;

/** Frozen HydraReportsPopover.stillAtWorkSentence: the report batch's
 *  machine-readable opening stays out of the popover; only a pending
 *  "still at work" sentence is user-facing there. */
function stillAtWorkSentence(intro: string): string | undefined {
  const at = intro.indexOf("still at work");
  if (at < 0) return undefined;
  const stop = intro.lastIndexOf(".", at);
  const sentence = intro.slice(stop < 0 ? 0 : stop + 1).trim();
  return sentence === "" ? undefined : sentence;
}

function list(names: string[], t: (k: string, ...v: string[]) => string): string {
  if (names.length <= 1) return names[0] ?? "";
  return (
    names.slice(0, -1).join(t(", ")) + t(" and ") + (names[names.length - 1] ?? "")
  );
}

/** "Hank is done", "Hank and Walter are done" — a head whose section
 *  says otherwise is named with its outcome instead (frozen). */
function reportSummary(
  heads: Head[],
  t: (k: string, ...v: string[]) => string,
): string {
  const done = heads.filter((h) => h.outcome === "done").map((h) => h.name);
  const others = heads.filter((h) => h.outcome !== "done");
  const parts: string[] = [];
  if (done.length)
    parts.push(t(done.length === 1 ? "%@ is done" : "%@ are done", list(done, t)));
  for (const h of others)
    parts.push(t(h.outcome === "stopped" ? "%@ stopped" : "%@ failed", h.name));
  return parts.join(t(", "));
}

/** Frozen TimelineRows.review: the findings turn's protocol header stays
 *  out of the pill; only the reviewer and the findings are user-facing. */
export function parseHydraReview(
  text: string,
): { reviewer: string; findings: string } | undefined {
  if (!text.startsWith("[Hydra] Review")) return undefined;
  const lines = text.split("\n");
  const header = lines[0] ?? "";
  const prefix = "[Hydra] Review: an independent review by ";
  const reviewer = header.startsWith(prefix)
    ? (header.slice(prefix.length).split(" of this job")[0] || "Sub-agents")
    : "Sub-agents";
  const body = lines.slice(1).join("\n").trim();
  const bodyLines = body.split("\n");
  const separator = bodyLines.findIndex((line, index) => {
    if (line.trim() !== "---") return false;
    return bodyLines
      .slice(index + 1)
      .find((l) => l.trim() !== "")
      ?.trim()
      .startsWith("For the lead:");
  });
  if (separator >= 0)
    return { reviewer, findings: bodyLines.slice(0, separator).join("\n").trim() };
  return {
    reviewer,
    findings: (body.split("\n\nFor each finding, write one line")[0] ?? body).trim(),
  };
}

function splitNote(text: string): { firstLine: string; body: string } {
  const lines = text.split("\n");
  return {
    firstLine: (lines[0] ?? "").trim(),
    body: lines.slice(1).join("\n").trim(),
  };
}

/** A note's public label. The frozen title is its first line without one
 *  trailing full stop; the internal protocol prefix/name never leaves the
 *  model-facing payload as application chrome. */
function noteKey(firstLine: string): string {
  const line = firstLine.replace(/^\[Hydra\]\s*/, "").trim();
  return line.endsWith(".") ? line.slice(0, -1) : line;
}

/** Refusal turns carry a lead-facing instruction after their public first
 *  line. The timeline keeps that instruction (and the internal resend
 *  protocol it may quote) out of the popover, but still tells the user the
 *  real cause in catalogued product copy. Every refusal reason emitted by
 *  Engine.refuseDelegation is classified here; an unknown future reason gets
 *  accurate neutral copy rather than the repeated-refusal text. */
const REFUSAL_CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
  [/a delegation block holds at most [0-9]+ tasks/i, "That block asked for more sub-agents than one block can send."],
  [/this chat has sub-agents off/i, "Sub-agents are off for this chat."],
  [/sub-agents cannot delegate/i, "A sub-agent cannot send other sub-agents."],
  [/sub-agents are off/i, "Sub-agents are off."],
  [/all [0-9]+ of its rounds of sub-agents/i, "This request has used all its rounds of sub-agents."],
  [/the thread store is full/i, "The conversation store is full."],
  [/no sub-agent of that name/i, "No sub-agent of that name exists in this request."],
  [/belongs to an earlier request/i, "That sub-agent belongs to an earlier request."],
  [/it is still at work/i, "That sub-agent is still at work."],
  [/its copy was already released/i, "That sub-agent's copy was already released."],
  [/its copy is being released/i, "That sub-agent's copy is being released."],
  [/already queued for continuation/i, "That sub-agent is already queued for continuation."],
  [/Tivano keeps its own data in/i, "That folder is reserved for Tivano's own data."],
  [/outside its target checkout|no resolvable checkout/i, "One or more owned paths are empty, outside their target folder, or cannot be resolved."],
  [/more than one task claims the same path/i, "More than one task claimed the same file."],
  [/no "files" array/i, "The entry did not list the files that sub-agent could change."],
  [/which is outside /i, "One or more files are outside the sub-agent's folder."],
  [/rework of .+ could not start/i, "The sub-agent's rework could not start."],
];

function publicRefusalCause(
  body: string,
  t: (k: string, ...v: string[]) => string,
): string {
  for (const [pattern, key] of REFUSAL_CAUSES) if (pattern.test(body)) return t(key);
  return t("The conversation continues without that sub-agent.");
}

function canonicalNoteKey(firstLine: string): string {
  const key = noteKey(firstLine);
  if (/^Hydra did not send\b/.test(key)) return "A sub-agent did not go out";
  if (/^No heads went out\b/.test(key)) return "No sub-agents went out";
  return key;
}

const internalNoteName = /\b(?:Hydra|Chimera|heads?)\b/i;

export function publicNoteDetails(
  firstLine: string,
  body: string,
  t: (k: string, ...v: string[]) => string,
): string {
  const key = canonicalNoteKey(firstLine);
  if (key === "A sub-agent did not go out") return publicRefusalCause(body, t);
  if (key === "No sub-agents went out") return t("Every sub-agent role was skipped.");
  return internalNoteName.test(body) ? "" : body;
}

/** A note's public label. New notes open with catalogued public titles;
 *  already-persisted internal titles are classified back to those keys rather
 *  than rewritten word by word, so a non-English title never becomes mixed
 *  language copy. */
export function publicNoteTitle(
  firstLine: string,
  t: (k: string, ...v: string[]) => string,
): string {
  const key = canonicalNoteKey(firstLine);
  if (!key) return t("Sub-agents");
  const catalogued = t(key);
  if (catalogued !== key) return catalogued;
  if (!internalNoteName.test(key) && t("Sub-agents") === "Sub-agents") return key;
  return t("Sub-agents");
}

function effortLabel(effort: string, t: (k: string) => string): string {
  return effort
    .split(" · ")
    .map((part) => {
      if (part === "xhigh" || part === "extra-high") return t("Extra High");
      const cap = part.charAt(0).toUpperCase() + part.slice(1);
      const translatedCap = t(cap);
      if (translatedCap !== cap) return translatedCap;
      return t(part);
    })
    .join(" · ");
}

function landingView(landing: Landing, t: (k: string, ...v: string[]) => string) {
  if (landing.kind === "none") return null;
  if (landing.kind === "nothing")
    return <div className="hr-landing s-none">{t("Changed nothing.")}</div>;
  if (landing.kind === "unfinished")
    return (
      <div className="hr-landing s-unfinished">
        {t("Nothing landed")}
        {landing.copyPath ? (
          <>
            {" — "}
            <code>{landing.copyPath}</code>
          </>
        ) : null}
      </div>
    );
  const cls = landing.kind === "landed" ? "s-landed" : "s-failed";
  return (
    <div className={`hr-landing ${cls}`}>
      <div className="hr-landing-head">
        {landing.kind === "landed" ? t("Landed in your checkout") : t("Did not land")}
        {landing.kind === "notLanded" && landing.error ? ` (${translateError(t, landing.error)})` : ""}
      </div>
      {landing.files.length > 0 && (
        <ul className="hr-files">
          {landing.files.map((f) => (
            <li key={f.path} className="hr-file">
              <code className="ckpt-path">{f.path}</code>
              <span className="tc-add">+{f.additions}</span>
              <span className="tc-del">−{f.deletions}</span>
              {f.hasConflicts && <span className="hr-conflict">{t("conflicts")}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function HydraReportRow(props: {
  heads: number[];
  content: string;
}): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Fixed-position popover (frozen badgePopover): measured off the
  // pill's rect and clamped inside the window — an absolute child
  // would be clipped by the timeline's scroll box once it grows past
  // the top edge on card expansion.
  const [pos, setPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    maxH: number;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const digest = useMemo(() => parseHydraReportDigest(props.content), [props.content]);
  const personas = useMemo(() => props.heads.map((i) => personaAt(i)), [props.heads]);
  const generic = props.heads.length === 0;
  const review = useMemo(() => parseHydraReview(props.content), [props.content]);
  const note = useMemo(() => splitNote(props.content), [props.content]);
  const single = digest.heads.length === 1 ? digest.heads[0]! : null;

  const toggleOpen = (): void => {
    setOpen((o) => {
      if (o) return false;
      const el = rootRef.current?.querySelector(".hydra-report-pill");
      const r = el?.getBoundingClientRect();
      if (r) {
        const W = 460;
        const left = Math.max(8, Math.min(r.right - W, window.innerWidth - W - 8));
        const above = r.top - 8;
        const below = window.innerHeight - r.bottom - 8;
        const maxH = 560;
        // Up when there's room above; otherwise below — capped so card
        // expansion can never grow past the window edge.
        if (above >= Math.min(maxH, 200) || above >= below) {
          setPos({ bottom: window.innerHeight - r.top + 8, left, maxH: Math.min(maxH, above - 8) });
        } else {
          setPos({ top: r.bottom + 8, left, maxH: Math.min(maxH, below - 8) });
        }
      }
      return true;
    });
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const title = generic
    ? review
      ? t("Independent review by %@", review.reviewer)
      : publicNoteTitle(note.firstLine, t)
    : reportSummary(digest.heads, t);
  const details = generic
    ? (review?.findings ?? publicNoteDetails(note.firstLine, note.body, t))
    : props.content;
  const hasDetails = details.trim() !== "";
  const collapsible = digest.heads.length > 1;
  const isExpanded = (h: Head) => !collapsible || expanded.has(h.name);
  const toggle = (name: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });

  const headCard = (h: Head) => (
    <div className="hr-card" key={h.name}>
      <button
        type="button"
        className="hr-card-head"
        aria-expanded={collapsible ? isExpanded(h) : true}
        onClick={() => collapsible && toggle(h.name)}
      >
        <span className="hr-card-name">{h.name}</span>
        <span className={`hr-outcome s-${h.outcome}`}>
          {h.outcome === "done" ? t("done") : h.outcome === "failed" ? t("failed") : t("stopped")}
        </span>
        {h.effort && <span className="hr-effort">{effortLabel(h.effort, t)}</span>}
        <span className="hr-card-task">{h.task}</span>
        {collapsible && <span className="hr-chev" aria-hidden="true" />}
      </button>
      {landingView(h.landing, t)}
      {(h.reportFormatMissing || h.flags.unfinished || h.flags.deviations || h.flags.uncertain) && (
        <div className="hr-flags">
          {h.reportFormatMissing && <div>{t("Report format not followed.")}</div>}
          {h.flags.unfinished && <div>{t("Unfinished: %@", h.flags.unfinished)}</div>}
          {h.flags.deviations && <div>{t("Deviations: %@", h.flags.deviations)}</div>}
          {h.flags.uncertain && <div>{t("Uncertain: %@", h.flags.uncertain)}</div>}
        </div>
      )}
      {isExpanded(h) && h.body && (
        <div className="hr-body">{renderMarkdown(h.body, { copy: t("Copy"), copied: t("Copied") })}</div>
      )}
    </div>
  );

  return (
    <div className="hydra-report" ref={rootRef}>
      <button
        type="button"
        className="hydra-report-pill"
        aria-expanded={open}
        disabled={!hasDetails}
        onClick={toggleOpen}
      >
        <span className="hr-glyphs" aria-hidden="true">
          {generic ? (
            <span className="hydra-dot hr-note-mark" />
          ) : (
            personas.slice(0, 9).map((p, i) => (
              <span
                key={i}
                className="hydra-dot"
                style={{ background: hex(p.hex) }}
              />
            ))
          )}
        </span>
        <span className="hr-title">{title}</span>
        {hasDetails && <span className="hr-pill-chev" aria-hidden="true" />}
      </button>
      {open && pos && (
        <div
          className="hydra-report-pop"
          role="dialog"
          aria-label={generic ? title : t("Sub-agent reports")}
          style={{
            left: pos.left,
            maxHeight: pos.maxH,
            ...(pos.top !== undefined ? { top: pos.top } : {}),
            ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
          }}
        >
          {generic ? (
            <div className="hr-body hr-note-body">
              {renderMarkdown(details, { copy: t("Copy"), copied: t("Copied") })}
            </div>
          ) : (
            <>
              {!single && (
                <div className="hr-pop-head">
                  <span className="hr-glyphs" aria-hidden="true">
                    {personas.slice(0, 9).map((p, i) => (
                      <span key={i} className="hydra-dot" style={{ background: hex(p.hex) }} />
                    ))}
                  </span>
                  <span className="hr-pop-names">{digest.heads.map((h) => h.name).join(", ")}</span>
                </div>
              )}
              {digest.intro && stillAtWorkSentence(digest.intro) && (
                <p className="hr-intro">{stillAtWorkSentence(digest.intro)}</p>
              )}
              <div className="hr-cards">{digest.heads.map(headCard)}</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
