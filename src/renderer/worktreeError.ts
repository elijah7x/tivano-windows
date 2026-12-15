// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Frozen AppModel worktree failure wording shared by the explicit worktree entry points.

export function worktreeCreateFailureMessage(
  reason: string | undefined,
  t: (key: string, ...vars: string[]) => string,
): string {
  const value = reason ?? "";
  if (value === "git-repository-with-commit-required") {
    return `${t("Worktree unavailable")}: ${t("New worktrees need a git repository with at least one commit.")}`;
  }
  const title = t("Could not create a worktree");
  const machineCode = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
  return !value || machineCode ? title : `${title}: ${value}`;
}

export function worktreeCreateExceptionMessage(
  error: unknown,
  t: (key: string, ...vars: string[]) => string,
): string {
  const title = t("Could not create a worktree");
  const detail = error instanceof Error ? error.message : String(error ?? "");
  return detail ? `${title}: ${detail}` : title;
}
