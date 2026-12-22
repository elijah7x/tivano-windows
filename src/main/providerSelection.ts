// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ports the launch-time provider-family choice in
// Tivano/Services/Providers/ProviderRegistry.swift from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb), adapted so packaged
// Windows builds cannot be routed onto a fake provider outside the explicit
// offline test switch.

export type LaunchProviderRoute = "codex" | "test";

export interface LaunchProviderRouteInput {
  /** TIVANO_PROVIDER exactly as supplied at launch; undefined means absent. */
  explicitProvider: string | undefined;
  /** Persisted user-selected codex.exe, when one is already validated enough
   *  to make Codex the launch family. */
  savedExecutable: string | undefined;
  isPackaged: boolean;
  /** Test-only escape hatch set by offline smoke harnesses, never implied by
   *  an ordinary packaged installation. */
  testProvidersAllowed: boolean;
}

/** Choose the provider family before any adapter is constructed.
 *
 *  Development launches keep the historical mock default unless the user or
 *  test harness explicitly chooses Codex or has saved an executable. Packaged
 *  builds are different: their zero-override state is Codex (possibly the
 *  honest unconfigured card), and even an explicit mock/synthetic value is
 *  honored only when the harness also sets the test-only switch. Unknown
 *  TIVANO_PROVIDER values keep their legacy mock meaning in development, but
 *  never defeat the real-provider default in an installed build. */
export function launchProviderRoute(input: LaunchProviderRouteInput): LaunchProviderRoute {
  if (input.explicitProvider === "codex") return "codex";
  const testRouteAllowed = !input.isPackaged || input.testProvidersAllowed;
  if (input.explicitProvider !== undefined)
    return testRouteAllowed ? "test" : "codex";
  if (input.savedExecutable !== undefined || input.isPackaged) return "codex";
  return "test";
}

export function shouldPinUnconfiguredCodex(input: LaunchProviderRouteInput): boolean {
  return (
    input.isPackaged &&
    !input.testProvidersAllowed &&
    input.explicitProvider !== undefined &&
    input.explicitProvider !== "codex"
  );
}
