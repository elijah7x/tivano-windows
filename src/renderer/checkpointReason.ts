// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Public wording for checkpoint availability codes. Service reasons are
// internal diagnostics; users get the product wording instead.

export function checkpointReasonText(
  t: (key: string) => string,
  reason: string | null | undefined,
): string | null {
  if (!reason) return null;
  if (reason === "no-git") return t("Git executable not found");
  if (reason === "not-repository") return t("Not a Git repository");
  if (reason.startsWith("git-containment-") || reason.startsWith("executor-")) {
    return t("Git is unavailable in this environment");
  }
  return null;
}
