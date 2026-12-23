// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline read-only shell approval matcher tests. Strings only; no shell,
// child process, credential, fixture CLI, or network is involved.

import { describe, expect, it } from "vitest";
import { acpLaunchArguments, shellReadOnlyApprovalAllows } from "../src/main/acpVendors";

describe("shellReadOnlyApprovalAllows", () => {
  it("allows only commands whose every simple command is a proven reader", () => {
    for (const command of [
      "git status",
      "git --no-pager log --oneline",
      "git branch --show-current",
      "git remote -v",
      "rg pattern src",
      "sed -n '10,40p' file.txt",
      "find . -name '*.txt'",
      "ls -la | grep src",
      "printf '%s' hello",
    ]) expect(shellReadOnlyApprovalAllows(command), command).toBe(true);
  });

  it("refuses writers, executors, redirection, substitution, expansion and unknown tools", () => {
    for (const command of [
      "git push",
      "git branch -D feature",
      "git diff --output=out.txt",
      "git -c core.pager=cat log",
      "find . -delete",
      "find . -exec ls {} \\;",
      "fd -x rm {}",
      "rg --pre cat pattern",
      "sort -o out.txt in.txt",
      "sed -i s/a/b/ file.txt",
      "ls > out.txt",
      "ls $(rm -rf x)",
      "ls `id`",
      "PAGER=cat git log",
      "./ls",
      "C:\\tools\\ls",
      "npm test",
    ]) expect(shellReadOnlyApprovalAllows(command), command).toBe(false);
  });

  it("honors quoting but refuses unterminated quotes and control operators it cannot prove", () => {
    expect(shellReadOnlyApprovalAllows("grep 'hello world' file.txt")).toBe(true);
    expect(shellReadOnlyApprovalAllows("grep \"hello world\" file.txt")).toBe(true);
    expect(shellReadOnlyApprovalAllows("grep 'hello world file.txt")).toBe(false);
    expect(shellReadOnlyApprovalAllows("echo hi; rm file")).toBe(false);
    // Separators are safe only when every separated command is itself read-only.
    expect(shellReadOnlyApprovalAllows("echo hi && cat file")).toBe(true);
  });
});

describe("Grok Build launch arguments", () => {
  const base = {
    provider: "grok" as const,
    workingDirectory: "C:\work\project",
    additionalDirectories: [] as string[],
    deniesShell: false,
    interactionMode: "build" as const,
  };

  it("maps the four frozen runtime modes onto the Grok CLI exactly", () => {
    expect(acpLaunchArguments({ ...base, runtimeMode: "supervised" })).toEqual([
      "--permission-mode", "default", "agent", "stdio",
    ]);
    expect(acpLaunchArguments({ ...base, runtimeMode: "autoAcceptEdits" })).toEqual([
      "--permission-mode", "acceptEdits", "agent", "stdio",
    ]);
    expect(acpLaunchArguments({ ...base, runtimeMode: "auto" })).toEqual([
      "--permission-mode", "auto", "agent", "stdio",
    ]);
    expect(acpLaunchArguments({ ...base, runtimeMode: "fullAccess" })).toEqual([
      "agent", "--always-approve", "stdio",
    ]);
  });

  it("uses default instead of acceptEdits when shell is denied and emits deduplicated --add-dir pairs before agent stdio", () => {
    expect(acpLaunchArguments({
      ...base,
      runtimeMode: "autoAcceptEdits",
      deniesShell: true,
      additionalDirectories: ["C:\work\project", "D:\assets", "D:\assets"],
    })).toEqual([
      "--permission-mode", "default", "--add-dir", "D:\assets", "agent", "stdio",
    ]);
    expect(acpLaunchArguments({
      ...base,
      runtimeMode: "fullAccess",
      additionalDirectories: ["D:\assets"],
    })).toEqual(["--add-dir", "D:\assets", "agent", "--always-approve", "stdio"]);
  });
});

describe("Devin launch arguments", () => {
  const base = {
    provider: "devin" as const,
    workingDirectory: "C:\work\project",
    additionalDirectories: [] as string[],
    deniesShell: false,
    interactionMode: "build" as const,
  };

  it("maps the four frozen runtime modes onto Devin CLI exactly", () => {
    expect(acpLaunchArguments({ ...base, runtimeMode: "supervised" })).toEqual([
      "--permission-mode", "auto", "acp",
    ]);
    expect(acpLaunchArguments({ ...base, runtimeMode: "autoAcceptEdits" })).toEqual([
      "--permission-mode", "accept-edits", "acp",
    ]);
    expect(acpLaunchArguments({ ...base, runtimeMode: "auto" })).toEqual([
      "--permission-mode", "smart", "acp",
    ]);
    expect(acpLaunchArguments({ ...base, runtimeMode: "fullAccess" })).toEqual([
      "--permission-mode", "dangerous", "acp",
    ]);
  });

  it("keeps auto instead of accept-edits when shell is denied", () => {
    expect(acpLaunchArguments({
      ...base,
      runtimeMode: "autoAcceptEdits",
      deniesShell: true,
    })).toEqual(["--permission-mode", "auto", "acp"]);
  });
});
