// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Launch provider-family routing: deterministic development tests, real
// installed-build defaults, and the explicit packaged offline-test switch.

import { describe, expect, it } from "vitest";
import { launchProviderRoute, shouldPinUnconfiguredCodex } from "../src/main/providerSelection";

const route = (
  explicitProvider: string | undefined,
  isPackaged: boolean,
  testProvidersAllowed = false,
  savedExecutable: string | undefined = undefined,
) =>
  launchProviderRoute({
    explicitProvider,
    savedExecutable,
    isPackaged,
    testProvidersAllowed,
  });

describe("launchProviderRoute", () => {
  it("keeps development launches on the deterministic test default", () => {
    expect(route(undefined, false)).toBe("test");
  });

  it("does not let host discovery implicitly reroute development launches", () => {
    // Discovery itself lives inside the Codex runtime resolver; the launch
    // family stays mock unless Codex is explicit or a path was saved.
    expect(route(undefined, false)).toBe("test");
  });

  it("uses Codex in development when explicitly requested or saved", () => {
    expect(route("codex", false)).toBe("codex");
    expect(route(undefined, false, false, "codex.exe")).toBe("codex");
  });

  it("uses Codex as the packaged zero-override state", () => {
    expect(route(undefined, true)).toBe("codex");
  });

  it("refuses unaccompanied fake-provider overrides in packaged builds", () => {
    expect(route("mock", true)).toBe("codex");
    expect(route("synthetic-stdio", true)).toBe("codex");
    expect(route("", true)).toBe("codex");
  });

  it("honors fake-provider overrides only behind the packaged test switch", () => {
    expect(route("mock", true, true)).toBe("test");
    expect(route("synthetic-stdio", true, true)).toBe("test");
  });

  it("keeps explicit Codex on the real route even in a test harness", () => {
    expect(route("codex", true, true)).toBe("codex");
  });

  it("pins ignored packaged test-provider overrides away from host discovery", () => {
    const input = {
      savedExecutable: undefined,
      isPackaged: true,
      testProvidersAllowed: false,
    };
    expect(shouldPinUnconfiguredCodex({ ...input, explicitProvider: "mock" })).toBe(true);
    expect(shouldPinUnconfiguredCodex({ ...input, explicitProvider: "synthetic-stdio" })).toBe(true);
    expect(shouldPinUnconfiguredCodex({ ...input, explicitProvider: "unknown" })).toBe(true);
    expect(shouldPinUnconfiguredCodex({ ...input, explicitProvider: undefined })).toBe(false);
    expect(shouldPinUnconfiguredCodex({ ...input, explicitProvider: "codex" })).toBe(false);
    expect(
      shouldPinUnconfiguredCodex({ ...input, explicitProvider: "mock", testProvidersAllowed: true }),
    ).toBe(false);
    expect(
      shouldPinUnconfiguredCodex({ ...input, explicitProvider: "mock", isPackaged: false }),
    ).toBe(false);
  });
});
