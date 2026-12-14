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
    expect(checkpointReasonText(zh, "git-containment")).toBe("Git 在此环境中不可用");
    expect(checkpointReasonText(zh, "git-containment-capture")).toBe("Git 在此环境中不可用");
    expect(checkpointReasonText(zh, "git-config-invalid")).toBe("配置的 Git 可执行文件无效");
    expect(checkpointReasonText(zh, "executor-spawn")).toBe("Git 在此环境中不可用");
  });

  it("keeps stable capture and per-file safety explanations visible", () => {
    expect(checkpointReasonText(zh, "too-many-paths")).toBe("文件过多，无法安全捕获");
    expect(checkpointReasonText(zh, "capture-over-budget")).toBe("检查点过大，无法安全捕获");
    expect(checkpointReasonText(zh, "turn-ended-before-start")).toBe("轮次在首个检查点就绪前已结束");
    expect(checkpointReasonText(zh, "changed-since-end")).toBe("文件在检查点之后已更改");
    expect(checkpointReasonText(zh, "base-unknown")).toBe("文件的原始状态未知");
    expect(checkpointReasonText(zh, "index-differs")).toBe(
      "文件的 Git 索引状态不同，因此无法安全恢复",
    );
  });

  it("unwraps checkpoint completion context and uses safe fallback copy", () => {
    expect(checkpointReasonText(zh, "not-complete:changed-since-end")).toBe("文件在检查点之后已更改");
    expect(checkpointReasonText(zh, "after-capture:capture-over-budget")).toBe(
      "检查点过大，无法安全捕获",
    );
    expect(checkpointReasonText(zh, "turn-not-found")).toBe("此检查点不再可用");
    expect(checkpointReasonText(zh, "capture-failed")).toBe("无法捕获检查点");
    expect(checkpointReasonText(zh, "unsupported")).toBe("无法安全捕获此仓库");
    expect(checkpointReasonText(zh, "not-complete")).toBe("检查点不完整");
    expect(checkpointReasonText(zh, "probe-shape")).toBe("无法读取仓库状态");
    expect(checkpointReasonText(zh, "object-format:sha256")).toBe("检查点不支持此仓库格式");
    expect(checkpointReasonText(zh, "changed:write failed")).toBe("准备检查点期间仓库已变化");
    expect(checkpointReasonText(zh, "unsafe-path:src/file.txt")).toBe("无法安全检查此文件路径");
    expect(checkpointReasonText(zh, "unexpected-diagnostic")).toBe("检查点详情不可用");
    expect(checkpointReasonText(zh, null)).toBeNull();
  });
});
