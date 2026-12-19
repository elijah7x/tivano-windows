// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-44 Branch from here — slice semantics (empty, edited, attachments,
// in-flight), engine branch creation, persistence and provider boundary.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/main/attachmentService";
import { captureContinuation } from "../src/main/continuation";
import { Engine } from "../src/main/engine";
import type { GitService } from "../src/main/gitService";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import type {
  ProviderAdapter,
  ProviderCallbacks,
  ProviderTurnHandle,
  TurnContext,
} from "../src/main/provider";
import { Store } from "../src/main/store";
import { branchTitle, sliceThreadForBranch } from "../src/main/threadBranch";
import { ClientStore } from "../src/renderer/client";
import { requestValidators } from "../src/shared/ipc";
import type { Message, Turn, WorktreeResult } from "../src/shared/types";

const dirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

let seq = 0;
const msg = (role: Message["role"], content: string, turnId?: string, extra: Partial<Message> = {}): Message => ({
  id: `m${++seq}`,
  role,
  content,
  status: "done",
  ts: seq,
  ...(turnId !== undefined ? { turnId } : {}),
  ...extra,
});

const turn = (id: string, status: Turn["status"]): Turn => ({
  id,
  threadId: "t-test",
  status,
  seq: 0,
  startedAt: 0,
  assistantMessageId: "a-test",
});

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeEngine(root: string) {
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
  engine.setSettings({ language: "en" });
  return { store, engine };
}

function history(): Message[] {
  return [
    msg("user", "first question", "t1", { providerTurnId: "p-1" }),
    msg("assistant", "first answer", "t1", { providerTurnId: "p-1" }),
    msg("system", "untagged notice"),
    msg("user", "second question", "t2", {
      attachments: [{ id: "a-1", name: "notes.txt", size: 12 }],
    }),
    msg("assistant", "second answer", "t2"),
    msg("user", "third question", "t3"),
    msg("assistant", "third answer", "t3"),
  ];
}

describe("sliceThreadForBranch", () => {
  it("through keeps everything up to and including the reply's turn, in order", () => {
    const src = history();
    const s = sliceThreadForBranch(src, null, "t2", "through")!;
    expect(s.messages.map((m) => m.content)).toEqual([
      "first question",
      "first answer",
      "untagged notice",
      "second question",
      "second answer",
    ]);
    expect(s.lastCopiedMessageId).toBe(src[4]!.id);
    expect(s.draft).toBeUndefined();
    expect(s.draftAttachments).toEqual([]);
    // Attachment metadata is copied as-is; provider ids are not.
    expect(s.messages[3]!.attachments).toEqual([{ id: "a-1", name: "notes.txt", size: 12 }]);
    expect(s.messages.some((m) => m.providerTurnId !== undefined)).toBe(false);
    // Copies, never shared references into the source.
    expect(s.messages[0]).not.toBe(src[0]);
    expect(src[0]!.providerTurnId).toBe("p-1");
  });

  it("before keeps prior turns and restores the user message as the draft", () => {
    const s = sliceThreadForBranch(history(), null, "t2", "before")!;
    expect(s.messages.map((m) => m.content)).toEqual([
      "first question",
      "first answer",
      "untagged notice",
    ]);
    expect(s.draft).toBe("second question");
    expect(s.draftAttachments).toEqual([{ id: "a-1", name: "notes.txt", size: 12 }]);
  });

  it("before uses the canonical turn of a legacy untagged user prompt", () => {
    const src = [
      msg("user", "first question", "t1"),
      msg("assistant", "first answer", "t1"),
      msg("user", "legacy second question"),
      msg("assistant", "second answer", "t2"),
      msg("user", "third question", "t3"),
      msg("assistant", "third answer", "t3"),
    ];
    const s = sliceThreadForBranch(src, null, "t2", "before")!;
    expect(s.messages.map((m) => m.content)).toEqual(["first question", "first answer"]);
    expect(s.draft).toBe("legacy second question");
  });

  it("through writes the inferred turn onto a copied legacy prompt without mutating the source", () => {
    const src = [
      msg("user", "legacy question"),
      msg("assistant", "legacy answer", "t1"),
    ];
    const s = sliceThreadForBranch(src, null, "t1", "through")!;
    expect(s.messages[0]!.turnId).toBe("t1");
    expect(src[0]!.turnId).toBeUndefined();
  });

  it("before the first message yields an empty history with no anchor", () => {
    const s = sliceThreadForBranch(history(), null, "t1", "before")!;
    expect(s.messages).toEqual([]);
    expect(s.lastCopiedMessageId).toBeUndefined();
    expect(s.draft).toBe("first question");
  });

  it("an edited (rewound) chat branches from what it shows now", () => {
    const edited = history().slice(0, 3);
    edited.push(msg("user", "edited second question", "t4"), msg("assistant", "new answer", "t4"));
    expect(sliceThreadForBranch(edited, null, "t2", "through")).toBeNull();
    const s = sliceThreadForBranch(edited, null, "t4", "before")!;
    expect(s.draft).toBe("edited second question");
    expect(s.messages.map((m) => m.content)).toEqual([
      "first question",
      "first answer",
      "untagged notice",
    ]);
  });

  it("rejects missing turns, empty chats and in-flight turns", () => {
    expect(sliceThreadForBranch([], null, "t1", "through")).toBeNull();
    expect(sliceThreadForBranch(history(), null, "nope", "before")).toBeNull();
    expect(sliceThreadForBranch(history(), turn("t3", "running"), "t3", "through")).toBeNull();
    expect(sliceThreadForBranch(history(), turn("t3", "running"), "t3", "before")).toBeNull();
    // Earlier turns stay branchable while a later one runs.
    expect(sliceThreadForBranch(history(), turn("t3", "running"), "t2", "through")).not.toBeNull();
    const streaming = history();
    streaming[4] = { ...streaming[4]!, status: "streaming" };
    expect(sliceThreadForBranch(streaming, null, "t2", "through")).toBeNull();
    expect(sliceThreadForBranch(streaming, null, "t2", "before")).not.toBeNull();
  });

  it("titles a branch once and clamps to the persisted 300-char limit", () => {
    expect(branchTitle("Plan")).toBe("Branch: Plan");
    expect(branchTitle("Branch: Plan")).toBe("Branch: Plan");
    const longTitle = "x".repeat(300);
    expect(branchTitle(longTitle).length).toBe(300);
    expect(branchTitle(longTitle).startsWith("Branch: ")).toBe(true);
    expect(branchTitle("Plan", "zh-Hans")).toBe("分叉：Plan");
    expect(branchTitle("分叉：Plan", "zh-Hans")).toBe("分叉：Plan");
  });
});

describe("threads:branch request", () => {
  const A = "00000000-0000-4000-8000-000000000001";
  const B = "00000000-0000-4000-8000-000000000002";
  it("accepts only before/through points", () => {
    expect(() =>
      requestValidators["threads:branch"]({ threadId: A, turnId: B, point: "through" }),
    ).not.toThrow();
    expect(() =>
      requestValidators["threads:branch"]({ threadId: A, turnId: B, point: "after" }),
    ).toThrow();
    expect(() =>
      requestValidators["threads:branch"]({ threadId: A, turnId: B, point: "before", x: 1 }),
    ).toThrow();
  });
});

describe("engine branchThread", () => {
  async function seeded(root: string) {
    const r = makeEngine(root);
    const proj = r.engine.createProject("p");
    const src = r.engine.createThread(proj.id, "Source");
    const done = () =>
      r.engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done";
    r.engine.sendTurn(src.id, "alpha question");
    await waitFor(done);
    r.engine.sendTurn(src.id, "beta question");
    await waitFor(done);
    const msgs = r.engine.snapshot().threads.find((t) => t.id === src.id)!.messages;
    const turns = [...new Set(msgs.map((m) => m.turnId).filter((x): x is string => !!x))];
    return { ...r, proj, src, turns, msgs };
  }

  it("a reply branch copies history, records provenance and selects the new chat", async () => {
    const r = await seeded(tmp("tivano-branch-"));
    const made = r.engine.branchThread(r.src.id, r.turns[0]!, "through");
    const t = made.thread;
    expect(made.draft).toBeUndefined();
    expect(t.title).toBe("Branch: Source");
    expect(t.projectId).toBe(r.proj.id);
    const copied = t.messages.filter((m) => m.role === "user" || m.role === "assistant");
    expect(copied.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(copied[0]!.content).toBe("alpha question");
    expect(t.branchOrigin).toEqual({
      sourceThreadId: r.src.id,
      sourceTitle: "Source",
      lastCopiedMessageId: t.messages[t.messages.length - 1]!.id,
    });
    expect(t.continuation?.sent).toBe(false);
    expect(r.engine.snapshot().selectedThreadId).toBe(t.id);
    // The source chat is untouched.
    const src = r.engine.snapshot().threads.find((x) => x.id === r.src.id)!;
    expect(src.messages.length).toBe(r.msgs.length);
    r.engine.shutdown();
    r.store.close();
  });

  it("a user-message branch returns the prompt as the draft", async () => {
    const r = await seeded(tmp("tivano-branch-"));
    const made = r.engine.branchThread(r.src.id, r.turns[1]!, "before");
    expect(made.draft).toBe("beta question");
    expect(made.thread.messages.some((m) => m.content === "beta question")).toBe(false);
    expect(made.thread.messages.some((m) => m.content === "alpha question")).toBe(true);
    // Branching before the very first message gives an empty chat.
    const empty = r.engine.branchThread(r.src.id, r.turns[0]!, "before");
    expect(empty.thread.messages).toEqual([]);
    expect(empty.thread.continuation).toBeUndefined();
    expect(empty.thread.branchOrigin?.lastCopiedMessageId).toBeUndefined();
    expect(() => r.engine.branchThread(r.src.id, "missing-turn", "through")).toThrow(
      /no longer be branched/,
    );
    expect(() => r.engine.branchThread("missing-thread", r.turns[0]!, "through")).toThrow();
    r.engine.shutdown();
    r.store.close();
  });

  it("refuses while the source is replying", async () => {
    const r = await seeded(tmp("tivano-branch-"));
    r.engine.sendTurn(r.src.id, "gamma question");
    expect(() => r.engine.branchThread(r.src.id, r.turns[0]!, "through")).toThrow(
      /Wait for the current reply/,
    );
    await waitFor(
      () => r.engine.snapshot().threads.find((t) => t.id === r.src.id)!.turn?.status === "done",
    );
    r.engine.shutdown();
    r.store.close();
  });

  it("provider boundary: the first send carries copied history once; reload keeps provenance", async () => {
    const root = tmp("tivano-branch-");
    const r = await seeded(root);
    const id = r.engine.branchThread(r.src.id, r.turns[0]!, "through").thread.id;
    const branchDone = () =>
      r.engine.snapshot().threads.find((t) => t.id === id)!.turn?.status === "done";
    r.engine.sendTurn(id, "carry on");
    await waitFor(branchDone);
    const t1 = r.engine.snapshot().threads.find((t) => t.id === id)!;
    const reply = t1.messages[t1.messages.length - 1]!;
    expect(reply.content).toContain("alpha question");
    expect(reply.content).not.toContain("beta question");
    expect(t1.continuation?.sent).toBe(true);
    r.engine.shutdown();
    r.store.close();

    const again = makeEngine(root);
    const back = again.engine.snapshot().threads.find((t) => t.id === id)!;
    expect(back.branchOrigin?.sourceThreadId).toBe(r.src.id);
    expect(back.title).toBe("Branch: Source");
    again.engine.shutdown();
    again.store.close();
  });

  it("restages draftAttachments into independent copies and ClientStore.restoreBranchDraft", async () => {
    const root = tmp("tivano-branch-att-");
    const { store, engine } = makeEngine(root);
    const attachments = new AttachmentService({
      attachmentsRoot: join(root, "attachments"),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      add: (threadId, files) => engine.addAttachments(threadId, files),
      remove: (threadId, id) => engine.removeAttachment(threadId, id),
      resolve: (threadId, id) => engine.attachmentDescriptor(threadId, id),
    });
    const proj = engine.createProject("p");
    const src = engine.createThread(proj.id, "WithAttach");
    const staged = await attachments.addBlobs(src.id, [
      { name: "spec.txt", data: Buffer.from("hello branch") },
    ]);
    expect(staged.attached.length).toBe(1);
    const srcAttId = staged.attached[0]!.id;
    engine.sendTurn(src.id, "");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done",
    );
    const turnId = engine
      .snapshot()
      .threads.find((t) => t.id === src.id)!
      .messages.find((m) => m.role === "user")!.turnId!;

    const made = engine.branchThread(src.id, turnId, "before");
    expect(made.draft).toBe("");
    expect(made.draftAttachments?.length).toBe(1);
    const branchAtt = made.draftAttachments![0]!;
    expect(branchAtt.id).not.toBe(srcAttId);
    expect(branchAtt.name).toBe("spec.txt");
    const pendingPaths = engine.pendingAttachmentPaths(made.thread.id);
    expect(pendingPaths.length).toBe(1);
    expect(existsSync(pendingPaths[0]!)).toBe(true);
    expect(readFileSync(pendingPaths[0]!, "utf8")).toBe("hello branch");

    // Removing the branch draft chip cleans only the branch copy, never source's.
    attachments.remove(made.thread.id, branchAtt.id);
    expect(existsSync(pendingPaths[0]!)).toBe(false);
    expect(attachments.read(src.id, srcAttId)).toEqual({
      kind: "file",
      name: "spec.txt",
      size: 12,
    });

    const cs = new ClientStore(() => Promise.resolve({}));
    cs.restoreBranchDraft(made.thread.id, made.draft ?? "", made.draftAttachments);
    expect(cs.draft(made.thread.id)).toBe("");
    expect(cs.draftAttachments(made.thread.id)).toEqual(made.draftAttachments);

    engine.shutdown();
    store.close();
  });

  it("re-branching a branched chat avoids duplicating continuation or leaking into empty before branches", async () => {
    const r = await seeded(tmp("tivano-rebranch-"));
    const b1 = r.engine.branchThread(r.src.id, r.turns[0]!, "through").thread;
    const b1CopiedTurns = [
      ...new Set(b1.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    const b1Again = r.engine.branchThread(b1.id, b1CopiedTurns[0]!, "through").thread;
    expect(b1Again.continuation?.context).toBe(
      captureContinuation(b1.messages, b1.id, b1.title).context,
    );

    r.engine.sendTurn(b1.id, "follow up on branch");
    await waitFor(
      () => r.engine.snapshot().threads.find((t) => t.id === b1.id)!.turn?.status === "done",
    );
    const b1Msgs = r.engine.snapshot().threads.find((t) => t.id === b1.id)!.messages;
    const b1Turns = [...new Set(b1Msgs.map((m) => m.turnId).filter((x): x is string => !!x))];

    const b2 = r.engine.branchThread(b1.id, b1Turns[b1Turns.length - 1]!, "through").thread;
    expect(b2.continuation?.context).toBe(
      captureContinuation(b1Msgs, b1.id, b1.title).context,
    );
    expect(b2.continuation?.context).toContain("follow up on branch");

    const empty = r.engine.branchThread(b1.id, b1Turns[0]!, "before").thread;
    expect(empty.messages).toEqual([]);
    expect(empty.continuation).toBeUndefined();
    expect(empty.hasStartedTurn).toBe(false);
    r.engine.shutdown();
    r.store.close();
  });

  it("re-branching and rewinding a forwarded chat's branch keeps the inherited forwarded preamble", async () => {
    const r = await seeded(tmp("tivano-fwbranch-"));
    // Forward the source chat: the forwarded thread carries the original
    // history as continuation preamble, then receives its own first turn.
    const fwd = r.engine.forwardThread(r.src.id);
    expect(fwd.continuation?.context).toContain("alpha question");
    r.engine.sendTurn(fwd.id, "post-forward question");
    await waitFor(
      () => r.engine.snapshot().threads.find((t) => t.id === fwd.id)!.turn?.status === "done",
    );
    const fwdMsgs = r.engine.snapshot().threads.find((t) => t.id === fwd.id)!.messages;
    const fwdTurns = [...new Set(fwdMsgs.map((m) => m.turnId).filter((x): x is string => !!x))];

    // Branch the forwarded chat: preamble + copied post-forward turn.
    const b1 = r.engine.branchThread(fwd.id, fwdTurns[0]!, "through").thread;
    expect(b1.continuation?.context).toContain("alpha question");
    expect(b1.continuation?.context).toContain("post-forward question");
    expect(b1.continuation?.inheritedContext).toContain("alpha question");
    expect(b1.continuation?.inheritedContext).not.toContain("post-forward question");

    // Re-branch the branch: the preamble must survive exactly once, the
    // copied post-forward turn must not be duplicated.
    const b1Turns = [
      ...new Set(b1.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    const b2 = r.engine.branchThread(b1.id, b1Turns[0]!, "through").thread;
    // Mock answers echo their prompt, so occurrence counts are fragile —
    // the exact duplication test is context equality with the first branch:
    // same slice content + same preamble must yield the same capture.
    const b1Context = b1.continuation?.context ?? "";
    const b2Context = b2.continuation?.context ?? "";
    expect(b2Context).toContain("alpha question");
    expect(b2Context).toContain("post-forward question");
    expect(b2Context).toBe(b1Context);
    expect(b2.continuation?.inheritedContext).toBe(b1.continuation?.inheritedContext);

    // Rewind the copied turn on the unsent branch: recapture must keep the
    // forwarded preamble instead of silently dropping it.
    await r.engine.revertTurn(b1.id, b1Turns[0]!);
    const afterRewind = r.engine.snapshot().threads.find((t) => t.id === b1.id)!;
    expect(afterRewind.messages.some((m) => m.content.includes("post-forward question"))).toBe(false);
    expect(afterRewind.continuation?.context).toContain("alpha question");
    expect(afterRewind.continuation?.context).not.toContain("post-forward question");
    expect(afterRewind.continuation?.sent).toBe(false);

    // Resend on the rewound branch: the provider receives the preamble again.
    r.engine.sendTurn(b1.id, "after rewind");
    await waitFor(
      () => r.engine.snapshot().threads.find((t) => t.id === b1.id)!.turn?.status === "done",
    );
    r.engine.shutdown();
    r.store.close();
  });

  it("sets hasStartedTurn on copied branches, blocks moving branches, and copies standalone task workspaces", async () => {
    const root = tmp("tivano-branch-ws-");
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], undefined, root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);

    const p1 = engine.createProject("p1");
    const p2 = engine.createProject("p2");
    const projThread = engine.createThread(p1.id, "Long".repeat(75));
    engine.sendTurn(projThread.id, "one");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === projThread.id)!.turn?.status === "done",
    );
    const ptid = engine
      .snapshot()
      .threads.find((t) => t.id === projThread.id)!
      .messages.find((m) => m.role === "user")!.turnId!;
    const copiedBranch = engine.branchThread(projThread.id, ptid, "through").thread;
    expect(copiedBranch.hasStartedTurn).toBe(true);
    expect(copiedBranch.title.length).toBe(300);
    expect(engine.moveThreadToProject(copiedBranch.id, p2.id)).toBe(false);

    const emptyBranch = engine.branchThread(projThread.id, ptid, "before").thread;
    expect(emptyBranch.hasStartedTurn).toBe(false);
    expect(engine.moveThreadToProject(emptyBranch.id, p2.id)).toBe(false);

    // Standalone thread task workspace is copied on branch.
    const solo = engine.createThread(null, "Solo");
    const srcTaskDir = paths.ensureTaskWorkspace(solo.id).directory;
    mkdirSync(join(srcTaskDir, "sub"), { recursive: true });
    writeFileSync(join(srcTaskDir, "sub", "artifact.txt"), "kept-file", "utf8");
    engine.sendTurn(solo.id, "solo turn");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === solo.id)!.turn?.status === "done",
    );
    const soloTurnId = engine
      .snapshot()
      .threads.find((t) => t.id === solo.id)!
      .messages.find((m) => m.role === "user")!.turnId!;
    const soloBranch = engine.branchThread(solo.id, soloTurnId, "through").thread;
    const branchTaskDir = paths.taskWorkspaceIfExists(soloBranch.id);
    expect(branchTaskDir).not.toBeNull();
    expect(readFileSync(join(branchTaskDir!, "sub", "artifact.txt"), "utf8")).toBe("kept-file");

    engine.shutdown();
    store.close();

    // Verify 300-char branch title and branchOrigin survive Store reopen validation.
    const reopened = makeEngine(root);
    const persisted = reopened.engine.snapshot().threads.find((t) => t.id === copiedBranch.id);
    expect(persisted?.title.length).toBe(300);
    expect(persisted?.branchOrigin?.sourceThreadId).toBe(projThread.id);
    reopened.engine.shutdown();
    reopened.store.close();
  });

  it("refuses removeThreadWorktree while shared with a branch and blocks branching mid-removal", async () => {
    const root = realpathSync(tmp("tivano-branch-shared-wt-"));
    const repoDir = realpathSync(tmp("tivano-branch-repo-"));
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const { project } = engine.openUserDirectory(repoDir);
    const wtDir = join(root, "worktrees", project.id, "shared-wt");
    mkdirSync(wtDir, { recursive: true });

    const removedDirs: string[] = [];
    let releaseRemove: ((r: WorktreeResult) => void) | undefined;
    const fail: WorktreeResult = { kind: "unavailable", reason: "stub" };
    type WorktreePort = Pick<
      GitService,
      | "worktreeCheck"
      | "worktreeAdd"
      | "worktreeRemove"
      | "branches"
      | "switchBranch"
      | "createBranch"
      | "renameBranch"
      | "hydraCapture"
      | "hydraCopyAdd"
      | "hydraEndTree"
      | "hydraLand"
      | "hydraCopyRemove"
      | "hydraReviewDiff"
      | "autoWorktreeEligibility"
    >;
    const worktrees: WorktreePort = {
      autoWorktreeEligibility: async () => "eligible",
      worktreeCheck: async (_p, name) => ({ kind: "ok", name }),
      worktreeAdd: async () => ({ kind: "created", directory: wtDir, branch: "wt-shared" }),
      worktreeRemove: async (_p, dir) =>
        new Promise<WorktreeResult>((resolve) => {
          releaseRemove = (r) => {
            if (r.kind === "removed") removedDirs.push(dir);
            resolve(r);
          };
        }),
      branches: async () => fail,
      switchBranch: async () => fail,
      createBranch: async () => fail,
      renameBranch: async () => fail,
      hydraCapture: async () => fail,
      hydraCopyAdd: async () => fail,
      hydraEndTree: async () => fail,
      hydraLand: async () => fail,
      hydraCopyRemove: async () => fail,
      hydraReviewDiff: async () => fail,
    };
    engine.attachWorktrees(worktrees);

    const src = engine.createThread(project.id, "Shared WT");
    const created = await engine.createThreadWorktree(src.id, "wt-shared");
    expect(created.kind).toBe("created");

    const firstTurn = engine.sendTurn(src.id, "first");
    expect(firstTurn.status).not.toBe("error");
    expect(firstTurn.status).not.toBe("cancelled");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done",
    );
    const turnId = engine
      .snapshot()
      .threads.find((t) => t.id === src.id)!
      .messages.find((m) => m.role === "user")!.turnId!;

    const branch = engine.branchThread(src.id, turnId, "through").thread;
    expect(branch.worktreeDir).toBe(wtDir);

    // Refuses removal from either chat while the other still references wtDir.
    expect(await engine.removeThreadWorktree(src.id)).toEqual({
      kind: "unavailable",
      reason: "worktree-shared",
    });
    expect(await engine.removeThreadWorktree(branch.id)).toEqual({
      kind: "unavailable",
      reason: "worktree-shared",
    });
    expect(removedDirs).toEqual([]);
    expect(engine.snapshot().threads.find((t) => t.id === src.id)?.worktreeDir).toBe(wtDir);
    expect(engine.snapshot().threads.find((t) => t.id === branch.id)?.worktreeDir).toBe(wtDir);

    // Sibling continues working in the shared worktree.
    const follow = engine.sendTurn(branch.id, "in shared wt");
    expect(follow.status).not.toBe("error");
    expect(follow.status).not.toBe("cancelled");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branch.id)!.turn?.status === "done",
    );

    // Deleting the branch keeps the shared worktree; removing on the last holder
    // then proceeds and blocks concurrent branchThread while worktreeRemove is in flight.
    engine.deleteThread(branch.id);
    expect(removedDirs).toEqual([]);

    const pendingRemove = engine.removeThreadWorktree(src.id);
    await waitFor(() => releaseRemove !== undefined);
    expect(() => engine.branchThread(src.id, turnId, "through")).toThrow(
      /worktree removal to finish/,
    );
    releaseRemove!({ kind: "removed" });
    expect(await pendingRemove).toEqual({ kind: "removed" });
    expect(removedDirs).toEqual([wtDir]);
    expect(engine.snapshot().threads.find((t) => t.id === src.id)?.worktreeDir).toBeUndefined();

    engine.shutdown();
    store.close();
  });

  it("rewinding or editing copied turns before first send recaptures or clears continuation on non-rollback providers", async () => {
    const root = tmp("tivano-branch-rewind-mock-");
    const r = await seeded(root);
    const branch = r.engine.branchThread(r.src.id, r.turns[1]!, "through").thread;
    const copiedTurns = [
      ...new Set(branch.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    expect(copiedTurns.length).toBe(2);

    // Rewind the second copied turn before any send: continuation keeps only the first turn
    // and lastCopiedMessageId moves to the remaining copied turn.
    await r.engine.revertTurn(branch.id, copiedTurns[1]!);
    const afterPartial = r.engine.snapshot().threads.find((t) => t.id === branch.id)!;
    expect(afterPartial.continuation?.sent).toBe(false);
    expect(afterPartial.continuation?.context).toContain("alpha question");
    expect(afterPartial.continuation?.context).not.toContain("beta question");
    expect(afterPartial.branchOrigin?.lastCopiedMessageId).toBe(
      afterPartial.messages.find((m) => m.turnId === copiedTurns[0] && m.role === "assistant")?.id,
    );

    r.engine.sendTurn(branch.id, "after partial rewind");
    await waitFor(
      () => r.engine.snapshot().threads.find((t) => t.id === branch.id)!.turn?.status === "done",
    );
    const afterPartialReply = r.engine
      .snapshot()
      .threads.find((t) => t.id === branch.id)!
      .messages.at(-1)!;
    expect(afterPartialReply.content).toContain("alpha question");
    expect(afterPartialReply.content).not.toContain("beta question");

    // Rewind all copied turns on a fresh unsent branch: continuation is cleared completely.
    const branchAll = r.engine.branchThread(r.src.id, r.turns[1]!, "through").thread;
    const allTurns = [
      ...new Set(branchAll.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    await r.engine.revertTurn(branchAll.id, allTurns[0]!);
    const afterFull = r.engine.snapshot().threads.find((t) => t.id === branchAll.id)!;
    expect(afterFull.continuation).toBeUndefined();
    expect(afterFull.branchOrigin?.lastCopiedMessageId).toBeUndefined();

    r.engine.sendTurn(branchAll.id, "clean prompt");
    await waitFor(
      () => r.engine.snapshot().threads.find((t) => t.id === branchAll.id)!.turn?.status === "done",
    );
    const afterFullReply = r.engine
      .snapshot()
      .threads.find((t) => t.id === branchAll.id)!
      .messages.at(-1)!;
    expect(afterFullReply.content).not.toContain("alpha question");
    expect(afterFullReply.content).not.toContain("FORWARDED CONTEXT");

    r.engine.shutdown();
    r.store.close();
  });

  it("rewinding or editing copied turns before first send succeeds on a Codex-like rollback provider", async () => {
    const root = realpathSync(tmp("tivano-branch-rewind-codex-"));
    const repoDir = realpathSync(tmp("tivano-branch-codex-repo-"));
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);

    const prompts: string[] = [];
    const rollbackCalls: string[] = [];
    let ptSeq = 0;
    let engineRef: Engine | undefined;
    const codexLike: ProviderAdapter = {
      descriptor: {
        id: "codex-stub",
        label: "Codex Stub",
        mode: "codex",
        synthetic: true,
      },
      start(ctx: TurnContext, cb: ProviderCallbacks): ProviderTurnHandle {
        prompts.push(ctx.prompt);
        let cancelled = false;
        const t = setTimeout(() => {
          if (cancelled) return;
          void (async () => {
            if (engineRef && !engineRef.lookupProviderThread(ctx.threadId)) {
              await engineRef.bindProviderThread(ctx.threadId, {
                providerId: "codex",
                codexThreadId: `codex-${ctx.threadId}`,
                codexHomeId: "test-home",
                cwd: repoDir,
                schemaPin: "test",
                cliVersion: "unknown",
                savedAt: Date.now(),
              });
            }
            cb.onTurnStarted?.(`pt-${++ptSeq}`);
            cb.onChunk(0, `reply:${ctx.prompt}`);
            cb.onDone();
          })();
        }, 1);
        return {
          cancel() {
            cancelled = true;
            clearTimeout(t);
          },
          resume() {},
        };
      },
      async rollback(_localThreadId: string, targetTurnId: string) {
        rollbackCalls.push(targetTurnId);
        return "codex-rolled-back";
      },
      async dispose() {
        return { children: [], orphanedPending: 0 };
      },
    };

    const engine = new Engine(store, codexLike, root, "0.0.0-test", paths);
    engineRef = engine;
    const { project } = engine.openUserDirectory(repoDir);
    const src = engine.createThread(project.id, "Codex Source");
    engine.sendTurn(src.id, "first prompt");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done",
    );
    engine.sendTurn(src.id, "second prompt");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done",
    );
    const srcTurns = [
      ...new Set(
        engine
          .snapshot()
          .threads.find((t) => t.id === src.id)!
          .messages.map((m) => m.turnId)
          .filter((x): x is string => !!x),
      ),
    ];

    const branch = engine.branchThread(src.id, srcTurns[1]!, "through").thread;
    const copiedTurns = [
      ...new Set(branch.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    expect(branch.providerThread).toBeUndefined();
    expect(branch.messages.some((m) => m.providerTurnId !== undefined)).toBe(false);

    // Rewind the second copied turn before any send: no rollback RPC, continuation updated.
    await engine.revertTurn(branch.id, copiedTurns[1]!);
    expect(rollbackCalls).toEqual([]);
    const mid = engine.snapshot().threads.find((t) => t.id === branch.id)!;
    expect(mid.continuation?.context).toContain("first prompt");
    expect(mid.continuation?.context).not.toContain("second prompt");

    // Edit/resend the remaining copied turn before any send: no rollback RPC, stale continuation cleared.
    prompts.length = 0;
    await engine.resendTurn(branch.id, copiedTurns[0]!, "edited first");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branch.id)!.turn?.status === "done",
    );
    expect(rollbackCalls).toEqual([]);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).not.toContain("first prompt");
    expect(prompts[0]).not.toContain("second prompt");
    expect(prompts[0]).toContain("edited first");

    // Once a branch has bound its own Codex session, rewinding a copied turn
    // crosses the provider boundary by rolling back the first provider turn in
    // the removed suffix, then recapturing continuation from the copied turns
    // that remain.
    const branch2 = engine.branchThread(src.id, srcTurns[1]!, "through").thread;
    const b2CopiedTurns = [
      ...new Set(branch2.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    expect(b2CopiedTurns.length).toBe(2);
    const b2LiveTurn = engine.sendTurn(branch2.id, "live branch turn");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branch2.id)!.turn?.status === "done",
    );
    const b2SecondLiveTurn = engine.sendTurn(branch2.id, "second live branch turn");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branch2.id)!.turn?.status === "done",
    );
    const b2LiveProviderTurnId = engine
      .snapshot()
      .threads.find((t) => t.id === branch2.id)!
      .messages.find((m) => m.turnId === b2LiveTurn.id)?.providerTurnId;
    const b2SecondLiveProviderTurnId = engine
      .snapshot()
      .threads.find((t) => t.id === branch2.id)!
      .messages.find((m) => m.turnId === b2SecondLiveTurn.id)?.providerTurnId;
    expect(b2LiveProviderTurnId).toBeDefined();
    expect(b2SecondLiveProviderTurnId).toBeDefined();
    expect(b2SecondLiveProviderTurnId).not.toBe(b2LiveProviderTurnId);

    await engine.revertTurn(branch2.id, b2CopiedTurns[1]!);
    expect(rollbackCalls).toEqual([b2LiveProviderTurnId]);
    const afterBoundaryRewind = engine.snapshot().threads.find((t) => t.id === branch2.id)!;
    expect(afterBoundaryRewind.providerThread).toBeUndefined();
    expect(afterBoundaryRewind.continuation?.sent).toBe(false);
    expect(afterBoundaryRewind.continuation?.context).toContain("first prompt");
    expect(afterBoundaryRewind.continuation?.context).not.toContain("second prompt");
    expect(afterBoundaryRewind.messages.some((m) => m.turnId === b2CopiedTurns[0])).toBe(true);
    expect(afterBoundaryRewind.messages.some((m) => m.turnId === b2CopiedTurns[1])).toBe(false);
    expect(afterBoundaryRewind.messages.some((m) => m.turnId === b2LiveTurn.id)).toBe(false);
    expect(afterBoundaryRewind.messages.some((m) => m.turnId === b2SecondLiveTurn.id)).toBe(false);

    prompts.length = 0;
    const afterBoundaryTurn = engine.sendTurn(branch2.id, "after boundary rewind");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branch2.id)!.turn?.status === "done",
    );
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("first prompt");
    expect(prompts[0]).not.toContain("second prompt");
    expect(prompts[0]).toContain("after boundary rewind");

    const afterBoundaryProviderTurnId = engine
      .snapshot()
      .threads.find((t) => t.id === branch2.id)!
      .messages.find((m) => m.turnId === afterBoundaryTurn.id)?.providerTurnId;
    expect(afterBoundaryProviderTurnId).toBeDefined();
    prompts.length = 0;
    const editedCopiedTurnPromise = engine.resendTurn(branch2.id, b2CopiedTurns[0]!, "edited copied first");
    await editedCopiedTurnPromise;
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branch2.id)!.turn?.status === "done",
    );
    expect(rollbackCalls).toEqual([b2LiveProviderTurnId, afterBoundaryProviderTurnId]);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).not.toContain("BEGIN FORWARDED CONTEXT");
    expect(prompts[0]).not.toContain("first prompt");
    expect(prompts[0]).not.toContain("second prompt");
    expect(prompts[0]).toContain("edited copied first");

    engine.shutdown();
    store.close();
  });

  it("branching from a hydraHead thread omits its ephemeral scratch worktreeDir", async () => {
    const root = realpathSync(tmp("tivano-branch-hydra-"));
    const repoDir = realpathSync(tmp("tivano-branch-hydra-repo-"));
    const scratchDir = join(root, "worktrees", "p1", "hydra-copy");
    mkdirSync(scratchDir, { recursive: true });
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const { project } = engine.openUserDirectory(repoDir);
    const lead = engine.createThread(project.id, "Lead");
    const head = engine.createThread(project.id, "Head");
    store.update((d) => {
      const h = d.threads.find((t) => t.id === head.id)!;
      h.worktreeDir = scratchDir;
      h.hydraHead = {
        leadId: lead.id,
        headIndex: 0,
        batchId: "b-1",
        name: "Worker",
        task: "head task",
        profile: "dev",
        status: "completed",
        spawnedAt: 0,
      };
      h.messages.push(
        msg("user", "head task", "ht-1"),
        msg("assistant", "head done", "ht-1"),
      );
    });

    const branch = engine.branchThread(head.id, "ht-1", "through").thread;
    expect(branch.worktreeDir).toBeUndefined();
    expect(branch.projectId).toBe(project.id);

    engine.shutdown();
    store.close();
  });

  it("sequential post-anchor rewinds recapture branch continuation on non-rollback providers", async () => {
    const r = await seeded(tmp("tivano-branch-sequential-rewind-"));
    const branch = r.engine.branchThread(r.src.id, r.turns[1]!, "through").thread;
    const done = () =>
      r.engine.snapshot().threads.find((t) => t.id === branch.id)!.turn?.status === "done";

    const first = r.engine.sendTurn(branch.id, "first post-anchor turn");
    await waitFor(done);
    const second = r.engine.sendTurn(branch.id, "second post-anchor turn");
    await waitFor(done);

    await r.engine.revertTurn(branch.id, second.id);
    const afterSecond = r.engine.snapshot().threads.find((t) => t.id === branch.id)!;
    expect(afterSecond.continuation?.sent).toBe(false);
    expect(afterSecond.continuation?.context).toContain("first post-anchor turn");
    expect(afterSecond.continuation?.context).not.toContain("second post-anchor turn");

    await r.engine.revertTurn(branch.id, first.id);
    const afterFirst = r.engine.snapshot().threads.find((t) => t.id === branch.id)!;
    expect(afterFirst.continuation?.sent).toBe(false);
    expect(afterFirst.continuation?.context).toContain("alpha question");
    expect(afterFirst.continuation?.context).toContain("beta question");
    expect(afterFirst.continuation?.context).not.toContain("first post-anchor turn");
    expect(afterFirst.continuation?.context).not.toContain("second post-anchor turn");

    r.engine.sendTurn(branch.id, "replacement after sequential rewind");
    await waitFor(done);
    const reply = r.engine
      .snapshot()
      .threads.find((t) => t.id === branch.id)!
      .messages.at(-1)!;
    expect(reply.content).toContain("alpha question");
    expect(reply.content).toContain("replacement after sequential rewind");
    expect(reply.content).not.toContain("first post-anchor turn");
    expect(reply.content).not.toContain("second post-anchor turn");

    r.engine.shutdown();
    r.store.close();
  });

  it("rewinding or editing a branch's first sent turn preserves copied history across Codex revert, fork-archive null, failed first bind, and non-rollback providers", async () => {
    // 1) Non-rollback provider (MockProvider): rewinding/resending first sent turn
    //    or rewinding second sent turn keeps copied history in pending continuation.
    const mockRoot = tmp("tivano-branch-sent-rewind-mock-");
    const mockRig = await seeded(mockRoot);
    const mockBranch = mockRig.engine.branchThread(mockRig.src.id, mockRig.turns[1]!, "through").thread;
    const mockFirstTurn = mockRig.engine.sendTurn(mockBranch.id, "branch one");
    await waitFor(
      () => mockRig.engine.snapshot().threads.find((t) => t.id === mockBranch.id)!.turn?.status === "done",
    );
    expect(
      mockRig.engine.snapshot().threads.find((t) => t.id === mockBranch.id)!.continuation?.sent,
    ).toBe(true);

    await mockRig.engine.resendTurn(mockBranch.id, mockFirstTurn.id, "branch one edited");
    await waitFor(
      () => mockRig.engine.snapshot().threads.find((t) => t.id === mockBranch.id)!.turn?.status === "done",
    );
    const mockEditedReply = mockRig.engine
      .snapshot()
      .threads.find((t) => t.id === mockBranch.id)!
      .messages.at(-1)!;
    expect(mockEditedReply.content).toContain("BEGIN FORWARDED CONTEXT");
    expect(mockEditedReply.content).toContain("alpha question");
    expect(mockEditedReply.content).toContain("beta question");
    expect(mockEditedReply.content).toContain("branch one edited");

    const mockSecondTurn = mockRig.engine.sendTurn(mockBranch.id, "branch two");
    await waitFor(
      () => mockRig.engine.snapshot().threads.find((t) => t.id === mockBranch.id)!.turn?.status === "done",
    );
    await mockRig.engine.revertTurn(mockBranch.id, mockSecondTurn.id);
    mockRig.engine.sendTurn(mockBranch.id, "branch two replacement");
    await waitFor(
      () => mockRig.engine.snapshot().threads.find((t) => t.id === mockBranch.id)!.turn?.status === "done",
    );
    const mockAfterSecondRewind = mockRig.engine
      .snapshot()
      .threads.find((t) => t.id === mockBranch.id)!
      .messages.at(-1)!;
    expect(mockAfterSecondRewind.content).toContain("BEGIN FORWARDED CONTEXT");
    expect(mockAfterSecondRewind.content).toContain("alpha question");
    expect(mockAfterSecondRewind.content).toContain("branch one edited");
    mockRig.engine.shutdown();
    mockRig.store.close();

    // 2) Codex-like rollback provider: handles thread/revert keeping threadId,
    //    fork-archive returning null, and failed first-send before bind.
    const root = realpathSync(tmp("tivano-branch-sent-rewind-codex-"));
    const repoDir = realpathSync(tmp("tivano-branch-sent-codex-repo-"));
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);

    const prompts: string[] = [];
    let ptSeq = 0;
    let nextRollbackReturn: string | null = "codex-reverted";
    let failNextStart = false;
    let engineRef: Engine | undefined;
    const codexLike: ProviderAdapter = {
      descriptor: {
        id: "codex-stub",
        label: "Codex Stub",
        mode: "codex",
        synthetic: true,
      },
      start(ctx: TurnContext, cb: ProviderCallbacks): ProviderTurnHandle {
        prompts.push(ctx.prompt);
        let cancelled = false;
        const t = setTimeout(() => {
          if (cancelled) return;
          if (failNextStart) {
            failNextStart = false;
            cb.onError("simulated async start failure");
            return;
          }
          void (async () => {
            if (engineRef && !engineRef.lookupProviderThread(ctx.threadId)) {
              await engineRef.bindProviderThread(ctx.threadId, {
                providerId: "codex",
                codexThreadId: `codex-${ctx.threadId}`,
                codexHomeId: "test-home",
                cwd: repoDir,
                schemaPin: "test",
                cliVersion: "unknown",
                savedAt: Date.now(),
              });
            }
            cb.onTurnStarted?.(`pt-${++ptSeq}`);
            cb.onChunk(0, `reply:${ctx.prompt}`);
            cb.onDone();
          })();
        }, 1);
        return {
          cancel() {
            cancelled = true;
            clearTimeout(t);
          },
          resume() {},
        };
      },
      async rollback() {
        return nextRollbackReturn;
      },
      async dispose() {
        return { children: [], orphanedPending: 0 };
      },
    };

    const engine = new Engine(store, codexLike, root, "0.0.0-test", paths);
    engineRef = engine;
    const { project } = engine.openUserDirectory(repoDir);
    const src = engine.createThread(project.id, "Codex Source");
    engine.sendTurn(src.id, "copied alpha");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done",
    );
    engine.sendTurn(src.id, "copied beta");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === src.id)!.turn?.status === "done",
    );
    const srcTurns = [
      ...new Set(
        engine
          .snapshot()
          .threads.find((t) => t.id === src.id)!
          .messages.map((m) => m.turnId)
          .filter((x): x is string => !!x),
      ),
    ];

    // 2a) forkHistory returns null when reverting Turn 1: clears providerThread,
    //     resets continuation.sent, re-delivers copied history on resendTurn,
    //     and allows rewinding copied turns afterwards.
    const branchNull = engine.branchThread(src.id, srcTurns[1]!, "through").thread;
    const bNullT1 = engine.sendTurn(branchNull.id, "first on null branch");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branchNull.id)!.turn?.status === "done",
    );
    nextRollbackReturn = null;
    prompts.length = 0;
    await engine.resendTurn(branchNull.id, bNullT1.id, "edited after null rollback");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branchNull.id)!.turn?.status === "done",
    );
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("BEGIN FORWARDED CONTEXT");
    expect(prompts[0]).toContain("copied alpha");
    expect(prompts[0]).toContain("copied beta");
    expect(prompts[0]).toContain("edited after null rollback");

    const bNullLiveTurns = [
      ...new Set(
        engine
          .snapshot()
          .threads.find((t) => t.id === branchNull.id)!
          .messages.map((m) => m.turnId)
          .filter((x): x is string => !!x),
      ),
    ];
    await engine.revertTurn(branchNull.id, bNullLiveTurns[2]!);
    const afterNullRevert = engine.snapshot().threads.find((t) => t.id === branchNull.id)!;
    expect(afterNullRevert.providerThread).toBeUndefined();
    expect(afterNullRevert.continuation?.sent).toBe(false);
    // Rewinding a copied turn now works without "no Codex turn ID".
    await engine.revertTurn(branchNull.id, bNullLiveTurns[1]!);
    const afterCopiedRewind = engine.snapshot().threads.find((t) => t.id === branchNull.id)!;
    expect(afterCopiedRewind.continuation?.context).toContain("copied alpha");
    expect(afterCopiedRewind.continuation?.context).not.toContain("copied beta");

    // 2b) thread/revert returns threadId when reverting Turn 1: since 0 provider
    //     turns remain, providerThread is cleared and continuation.sent resets.
    const branchRevert = engine.branchThread(src.id, srcTurns[0]!, "through").thread;
    const bRevT1 = engine.sendTurn(branchRevert.id, "first on revert branch");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branchRevert.id)!.turn?.status === "done",
    );
    nextRollbackReturn = `codex-${branchRevert.id}`;
    prompts.length = 0;
    await engine.resendTurn(branchRevert.id, bRevT1.id, "edited after revert");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branchRevert.id)!.turn?.status === "done",
    );
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("BEGIN FORWARDED CONTEXT");
    expect(prompts[0]).toContain("copied alpha");
    expect(prompts[0]).toContain("edited after revert");

    // 2c) Async start failure before bind leaves continuation.sent === false
    //     so retry delivers copied history and copied turns remain rewindable.
    const branchFail = engine.branchThread(src.id, srcTurns[1]!, "through").thread;
    const branchFailCopied = [
      ...new Set(branchFail.messages.map((m) => m.turnId).filter((x): x is string => !!x)),
    ];
    failNextStart = true;
    prompts.length = 0;
    engine.sendTurn(branchFail.id, "will fail before bind");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branchFail.id)!.turn?.status === "error",
    );
    const afterFail = engine.snapshot().threads.find((t) => t.id === branchFail.id)!;
    expect(afterFail.providerThread).toBeUndefined();
    expect(afterFail.continuation?.sent).toBe(false);

    // Rewinding the second copied turn after a failed send works and updates continuation.
    await engine.revertTurn(branchFail.id, branchFailCopied[1]!);
    prompts.length = 0;
    engine.sendTurn(branchFail.id, "retry after fail");
    await waitFor(
      () => engine.snapshot().threads.find((t) => t.id === branchFail.id)!.turn?.status === "done",
    );
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("BEGIN FORWARDED CONTEXT");
    expect(prompts[0]).toContain("copied alpha");
    expect(prompts[0]).not.toContain("copied beta");
    expect(prompts[0]).toContain("retry after fail");

    engine.shutdown();
    store.close();
  });
});
