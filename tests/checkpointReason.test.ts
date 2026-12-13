// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import { checkpointReasonText } from "../src/renderer/checkpointReason";
import { translate } from "../src/renderer/i18n";

const zh = (key: string) => translate("zh-Hans", key);

describe("checkpointReasonText", () => {
  it("localizes known Git availability codes instead of exposing diagnostics", () => {
    expect(checkpointReasonText(zh, "no-git")).toBe("找不到 Git 可执行文件");
    expect(checkpointReasonText(zh, "not-repository")).toBe("不是 Git 仓库");
    expect(checkpointReasonText(zh, "git-containment-capture")).toBe("Git 在此环境中不可用");
    expect(checkpointReasonText(zh, "executor-spawn")).toBe("Git 在此环境中不可用");
  });

  it("hides unknown internal checkpoint diagnostics", () => {
    expect(checkpointReasonText(zh, "turn-not-found")).toBeNull();
    expect(checkpointReasonText(zh, "capture-failed")).toBeNull();
    expect(checkpointReasonText(zh, null)).toBeNull();
  });
});
