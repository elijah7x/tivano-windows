// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import { packagedJobHelperTestLayout } from "../src/main/packagedJobHelperTestHook";

const TEMP = "C:\\Temp";
const DATA = "C:\\Temp\\tivano-e2e-data-test";
const LAYOUT = "C:\\Temp\\tivano-p253-helper-layout-test";

function arm(env: NodeJS.ProcessEnv = {}, over: Partial<Parameters<typeof packagedJobHelperTestLayout>[1]> = {}) {
  return packagedJobHelperTestLayout(
    { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: LAYOUT, ...env },
    {
      packaged: false,
      platform: "win32",
      dataRoot: DATA,
      tempRoot: TEMP,
      ...over,
    },
  );
}

describe("packagedJobHelperTestLayout", () => {
  it("arms only for an unpackaged win32 process with both roots under temp", () => {
    const layout = arm();
    expect(layout).toEqual({
      root: LAYOUT,
      appPath: "C:\\Temp\\tivano-p253-helper-layout-test\\app.asar",
      resourcesPath: "C:\\Temp\\tivano-p253-helper-layout-test\\resources",
    });
  });

  it("never arms in a packaged app or off win32", () => {
    expect(arm({}, { packaged: true })).toBeNull();
    expect(arm({}, { platform: "linux" })).toBeNull();
    expect(arm({}, { platform: "darwin" })).toBeNull();
  });

  it("requires an explicit absolute layout path", () => {
    expect(arm({ TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: "" })).toBeNull();
    expect(arm({ TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: "relative\\layout" })).toBeNull();
    expect(arm({ TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: undefined })).toBeNull();
  });

  it("refuses a data root outside the isolated temp tree", () => {
    expect(arm({}, { dataRoot: "C:\\tivano\\dev-loop\\work\\data" })).toBeNull();
  });

  it("refuses a helper layout outside the isolated temp tree", () => {
    expect(
      arm({ TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: "C:\\tivano\\helper-layout" }),
    ).toBeNull();
  });

  it("matches Windows temp prefixes case-insensitively without prefix confusion", () => {
    expect(
      arm(
        { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: "c:\\tEmp\\layout" },
        { dataRoot: "c:\\TEMP\\data" },
      ),
    ).not.toBeNull();
    expect(
      arm(
        { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: "C:\\Temp2\\layout" },
        { dataRoot: "C:\\Temp2\\data" },
      ),
    ).toBeNull();
  });
});
