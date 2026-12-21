// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano macOS v3.4.0:
//   Tivano/Core/Models/HydraFileClaims.swift
// Pure file-ownership resolution and overlap checking for Hydra delegation
// blocks. Two claims collide when their canonical paths are equal or one is
// an ancestor of the other by whole path components. Running or queued heads
// of the same request hold claims across batches; finished heads release them.

import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { hydraCanonical } from "./hydraBackup";
import { isNetworkShapedPath } from "./projectRuntimePaths";

export type HydraClaimHolderState = "running" | "queued" | "completed" | "failed" | "stopped";

export interface HydraExistingClaim {
  headId?: string | undefined;
  name: string;
  checkout?: string | undefined;
  files: string[];
  state: HydraClaimHolderState;
}

export interface HydraCandidateClaim {
  name: string;
  continueHeadId?: string | undefined;
  checkout?: string | undefined;
  files: string[];
  filesGiven: boolean;
}

export interface HydraClaimHolder {
  name: string;
  path: string;
  existingState?: HydraClaimHolderState | undefined;
}

export interface HydraClaimConflict {
  path: string;
  holders: HydraClaimHolder[];
}

export interface HydraClaimEvaluation {
  resolvedFiles: string[][];
  invalidPaths: string[];
  conflicts: HydraClaimConflict[];
}

const holdsClaim = (state: HydraClaimHolderState): boolean =>
  state === "running" || state === "queued";

/** Canonical spelling for one claim. Local paths use the existing-prefix
 *  realpath port exactly as the frozen PathIdentity resolution does. A
 *  network-shaped Windows spelling is classified lexically instead: model
 *  output must never make the main process probe SMB synchronously, and
 *  such a path cannot be inside a local checkout anyway. */
const claimCanonical = (path: string): string => {
  if (process.platform === "win32" && isNetworkShapedPath(path)) {
    let raw = normalize(path);
    if (/^\\\\\?\\UNC\\/i.test(raw)) raw = "\\\\" + raw.slice(8);
    else if (/^\\\\[?.]\\/i.test(raw)) raw = raw.slice(4);
    return raw.replace(/[\\/]+$/, "");
  }
  return hydraCanonical(path);
};

/** Canonical comparison key for one path. Windows paths fold case and both
 *  separators; POSIX keeps its case-sensitive lexical spelling. */
const claimKey = (path: string): string => {
  const normalized = claimCanonical(path).replace(/\//g, "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

const claimDisplay = (path: string): string =>
  claimCanonical(path).replace(/[\\/]+$/, "");

const sameOrAncestorKey = (ancestor: string, descendant: string): boolean => {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  const rootish = /^([a-z]:)?\\+$/i.test(ancestor) || ancestor === "/";
  return rootish ? descendant.startsWith(ancestor) : descendant.startsWith(ancestor + "\\") || descendant.startsWith(ancestor + "/");
};

interface ResolvedClaimPath {
  display: string;
  key: string;
}

/** Resolve `file` against `checkout` in canonical path space. Empty,
 *  escaping and unresolvable paths are invalid. */
function resolveClaimPath(file: string, checkout: string): ResolvedClaimPath | undefined {
  const trimmedFile = file.trim();
  const trimmedCheckout = checkout.trim();
  if (!trimmedFile || !trimmedCheckout) return undefined;
  const rootDisplay = claimDisplay(trimmedCheckout);
  const rootKey = claimKey(trimmedCheckout);
  const combined = isAbsolute(trimmedFile) ? trimmedFile : resolve(rootDisplay, trimmedFile);
  const display = claimDisplay(combined);
  const key = claimKey(combined);
  if (!sameOrAncestorKey(rootKey, key)) return undefined;
  return { display, key };
}

const relativeClaim = (checkout: string, path: string): string => {
  const rel = relative(claimDisplay(checkout), path);
  return (rel || ".").split(sep).join("/");
};

interface ResolvedEntry {
  origin: { kind: "existing" | "candidate"; index: number };
  name: string;
  headId?: string | undefined;
  existingState?: HydraClaimHolderState | undefined;
  paths: ResolvedClaimPath[];
}

/** Frozen HydraFileClaims.evaluate. Continue entries without an explicit
 *  files array inherit the continued head's current files and checkout, and
 *  never conflict with the head they continue. */
export function evaluateHydraFileClaims(
  candidates: HydraCandidateClaim[],
  existing: HydraExistingClaim[] = [],
): HydraClaimEvaluation {
  const activeExisting: ResolvedEntry[] = [];
  for (const [index, item] of existing.entries()) {
    if (!holdsClaim(item.state) || item.checkout === undefined) continue;
    const seen = new Set<string>();
    const paths: ResolvedClaimPath[] = [];
    for (const file of item.files) {
      const path = resolveClaimPath(file, item.checkout);
      if (path && !seen.has(path.key)) {
        seen.add(path.key);
        paths.push(path);
      }
    }
    if (!paths.length) continue;
    activeExisting.push({
      origin: { kind: "existing", index },
      name: item.name,
      headId: item.headId,
      existingState: item.state,
      paths,
    });
  }

  const resolvedFiles: string[][] = [];
  const invalidPaths: string[] = [];
  const resolvedCandidates: ResolvedEntry[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const continued = candidate.continueHeadId === undefined
      ? undefined
      : [...existing].reverse().find((item) => item.headId === candidate.continueHeadId);
    const effectiveFiles =
      candidate.continueHeadId !== undefined && !candidate.filesGiven
        ? (continued?.files ?? candidate.files)
        : candidate.files;
    const checkout = candidate.checkout ?? continued?.checkout;
    const seen = new Set<string>();
    const paths: ResolvedClaimPath[] = [];
    const admittedFiles: string[] = [];
    for (const file of effectiveFiles) {
      const trimmed = file.trim();
      const path = checkout === undefined ? undefined : resolveClaimPath(file, checkout);
      if (checkout === undefined || path === undefined) {
        invalidPaths.push(`${candidate.name}: ${trimmed === "" ? "<empty path>" : file}`);
        continue;
      }
      if (!seen.has(path.key)) {
        seen.add(path.key);
        paths.push(path);
        admittedFiles.push(relativeClaim(checkout, path.display));
      }
    }
    resolvedFiles.push(admittedFiles);
    resolvedCandidates.push({
      origin: { kind: "candidate", index },
      name: candidate.name,
      headId: candidate.continueHeadId,
      paths,
    });
  }

  const conflictsByKey = new Map<string, {
    display: string;
    order: { kind: "existing" | "candidate"; index: number }[];
    holders: Map<string, HydraClaimHolder>;
  }>();
  const addHolder = (
    acc: { order: { kind: "existing" | "candidate"; index: number }[]; holders: Map<string, HydraClaimHolder> },
    entry: ResolvedEntry,
    path: string,
  ) => {
    const id = `${entry.origin.kind}:${entry.origin.index}`;
    const prior = acc.holders.get(id);
    if (prior) {
      if (path.length > prior.path.length) prior.path = path;
      return;
    }
    acc.order.push(entry.origin);
    acc.holders.set(id, {
      name: entry.name,
      path,
      ...(entry.existingState !== undefined ? { existingState: entry.existingState } : {}),
    });
  };
  const recordPair = (lhs: ResolvedEntry, rhs: ResolvedEntry): void => {
    for (const a of lhs.paths) {
      for (const b of rhs.paths) {
        let collision: ResolvedClaimPath | undefined;
        if (a.key === b.key) collision = a;
        else if (sameOrAncestorKey(a.key, b.key)) collision = b;
        else if (sameOrAncestorKey(b.key, a.key)) collision = a;
        if (!collision) continue;
        const acc = conflictsByKey.get(collision.key) ?? {
          display: collision.display,
          order: [],
          holders: new Map<string, HydraClaimHolder>(),
        };
        addHolder(acc, lhs, a.display);
        addHolder(acc, rhs, b.display);
        conflictsByKey.set(collision.key, acc);
      }
    }
  };

  for (const [i, candidate] of resolvedCandidates.entries()) {
    for (const active of activeExisting) {
      if (candidate.headId !== undefined && active.headId === candidate.headId) continue;
      recordPair(active, candidate);
    }
    for (let j = i + 1; j < resolvedCandidates.length; j++) {
      recordPair(candidate, resolvedCandidates[j]!);
    }
  }

  const conflicts = [...conflictsByKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, acc]) => ({
      path: acc.display,
      holders: acc.order
        .slice()
        .sort((a, b) => (a.kind === b.kind ? a.index - b.index : a.kind === "existing" ? -1 : 1))
        .map((origin) => acc.holders.get(`${origin.kind}:${origin.index}`)!)
        .filter(Boolean),
    }));
  return { resolvedFiles, invalidPaths, conflicts };
}
