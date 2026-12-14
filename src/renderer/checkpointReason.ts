// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Public wording for checkpoint availability codes. Service reasons are
// internal diagnostics; users get the product wording instead.

const exactKeys: Record<string, string> = {
  "no-git": "Git executable not found",
  "not-repository": "Not a Git repository",
  "git-containment": "Git is unavailable in this environment",
  "git-config-invalid": "The configured Git executable is invalid",
  unavailable: "Checkpoints are unavailable",
  unsupported: "This repository cannot be captured safely",
  "not-complete": "The checkpoint is incomplete",
  "grant-path-semicolon": "Project folder unavailable",
  "unsafe-ownership": "This repository cannot be captured safely",
  bare: "This repository format is not supported for checkpoints",
  "split-index": "This repository format is not supported for checkpoints",
  "sparse-index": "This repository format is not supported for checkpoints",
  "appeared-during-capture": "The repository changed while the checkpoint was being prepared",
  disposed: "The app closed before the checkpoint finished",
  "no-thread-scope": "This checkpoint is no longer available",
  "too-many-paths": "Too many files to capture safely",
  "capture-over-budget": "The checkpoint is too large to capture safely",
  "capture-failed": "The checkpoint could not be captured",
  "probe-failed": "The repository state could not be read",
  "view-failed": "The repository state could not be read",
  "diff-failed": "The checkpoint diff could not be prepared",
  "turn-not-found": "This checkpoint is no longer available",
  "thread-not-found": "This checkpoint is no longer available",
  "record-not-found": "This checkpoint is no longer available",
  "foreign-record": "This checkpoint does not belong to this conversation",
  "foreign-checkpoint": "This checkpoint does not belong to this conversation",
  "grant-mismatch": "The project folder changed or is unavailable",
  "grant-rebound": "The project folder changed or is unavailable",
  "no-grant": "Project folder unavailable",
  "checkpoint-order": "This checkpoint is no longer available",
  "turn-ended-before-start": "The turn ended before its first checkpoint was ready",
  "ownership-lost-before-end": "The turn changed before its final checkpoint was ready",
  "thread-deleted": "The conversation was deleted before the checkpoint finished",
  "project-deleted": "The project was deleted before the checkpoint finished",
  closing: "The app closed before the checkpoint finished",
  "checkpoints-unavailable": "Checkpoints are unavailable",
  "in-place-restore-disabled": "In-place restore is temporarily unavailable",
  "unsafe-path": "This file path cannot be checked safely",
  "untouched-path": "This file was not part of the checkpoint",
  "base-unknown": "The file's original state is unknown",
  "end-unknown": "The file's checkpoint state is unknown",
  "changed-since-end": "The file changed after the checkpoint",
  "worktree-changed": "The file changed in the working copy",
  "index-changed": "The file's Git index state changed",
  "index-differs": "The file's Git index state differs, so it cannot be restored safely",
  "changed-during-capture": "The repository changed while the checkpoint was being prepared",
  "index-changed-during-capture": "The repository changed while the checkpoint was being prepared",
  "changed-during-preview": "The repository changed while the preview was being prepared",
  "index-changed-during-preview": "The repository changed while the preview was being prepared",
  "index-changed-before-restore": "The repository changed before files could be restored",
  "changed-since-analysis": "The file changed after the preview was prepared",
  "unsafe-type": "This file type cannot be changed safely",
  "unlink-failed": "The file could not be removed",
  "unsupported-base-kind": "The original file type cannot be restored safely",
  "write-failed": "The file could not be written",
};

const prefixKeys: [string, string][] = [
  ["git-containment-", "Git is unavailable in this environment"],
  ["executor-", "Git is unavailable in this environment"],
  ["probe-", "The repository state could not be read"],
  ["rev-parse:", "The repository state could not be read"],
  ["index-parse:", "The repository state could not be read"],
  ["object-format:", "This repository format is not supported for checkpoints"],
  ["ref-storage:", "This repository format is not supported for checkpoints"],
  ["changed:", "The repository changed while the checkpoint was being prepared"],
  ["unsafe-path:", "This file path cannot be checked safely"],
  ["ledger", "Checkpoint history is unavailable"],
  ["capture", "The checkpoint could not be captured"],
  ["store-", "Checkpoint data is missing or unreadable"],
  ["blob-", "Checkpoint data is missing or unreadable"],
  ["manifest-", "Checkpoint data is missing or unreadable"],
  ["foreign-", "This checkpoint does not belong to this conversation"],
  ["grant-", "The project folder changed or is unavailable"],
  ["unsupported-kind:", "This file type cannot be compared"],
  ["unsupported-type:", "This file type cannot be captured safely"],
  ["parent-symlink:", "This file path cannot be captured safely"],
  ["link-target:", "This file path cannot be captured safely"],
  ["submodule:", "This repository content cannot be captured safely"],
  ["turn-", "The turn ended before a complete checkpoint was captured"],
];

function reasonWithoutContext(reason: string): string {
  let r = reason;
  for (;;) {
    if (r.startsWith("not-complete:")) {
      r = r.slice("not-complete:".length);
      continue;
    }
    if (r.startsWith("after-capture:")) {
      r = r.slice("after-capture:".length);
      continue;
    }
    return r;
  }
}

export function checkpointReasonText(
  t: (key: string) => string,
  reason: string | null | undefined,
): string | null {
  if (!reason) return null;
  const diagnostic = reasonWithoutContext(reason);
  const exact = exactKeys[diagnostic];
  if (exact) return t(exact);
  for (const [prefix, key] of prefixKeys) {
    if (diagnostic.startsWith(prefix)) return t(key);
  }
  return t("Checkpoint details are unavailable");
}
