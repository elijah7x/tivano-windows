// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-11.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F03 timeline grouping: turnId clusters, legacy user-message claiming,
// lone rows, partition and frozen duration formatting.

import { describe, expect, it } from "vitest";
import {
  groupMessages,
  partitionGroup,
  finishedAgentRows,
  finishedOpenRows,
  foldedNarrationIds,
  turnCompletion,
  turnGroupKey,
  formatDuration,
  type TurnGroup,
} from "../src/renderer/messageGroups";
import type { Message } from "../src/shared/types";

let n = 0;
function msg(partial: Partial<Message>): Message {
  n += 1;
  return {
    id: `m${n}`,
    role: "assistant",
    content: `c${n}`,
    status: "done",
    ts: n * 1000,
    ...partial,
  };
}

describe("F03 messageGroups", () => {
  it("clusters turnId messages into one group in order", () => {
    const a = msg({ role: "user", turnId: "t1" });
    const b = msg({ turnId: "t1" });
    const c = msg({ turnId: "t1" });
    const items = groupMessages([a, b, c]);
    expect(items).toHaveLength(1);
    const g = items[0] as TurnGroup;
    expect(g.kind).toBe("turn");
    expect(g.turnId).toBe("t1");
    expect(g.messages.map((m) => m.id)).toEqual([a.id, b.id, c.id]);
  });

  it("an untagged user message is claimed by the turn it precedes", () => {
    const u = msg({ role: "user" }); // legacy store row — no turnId
    const a = msg({ turnId: "t1" });
    const items = groupMessages([u, a]);
    expect(items).toHaveLength(1);
    const g = items[0] as TurnGroup;
    expect(g.messages.map((m) => m.id)).toEqual([u.id, a.id]);
    expect(g.messages[0]!.turnId).toBe("t1");
    expect(u.turnId).toBeUndefined();
  });

  it("an untagged user message with no following turn stays a lone row", () => {
    const u = msg({ role: "user" });
    const items = groupMessages([u]);
    expect(items).toEqual([{ kind: "lone", message: u }]);
  });

  it("system rows between turns stay lone rows in place", () => {
    const a = msg({ turnId: "t1" });
    const s = msg({ role: "system", content: "limit note" });
    const b = msg({ turnId: "t2" });
    const items = groupMessages([a, s, b]);
    expect(items.map((i) => i.kind)).toEqual(["turn", "lone", "turn"]);
  });

  it("keys split runs of one turn by their first row", () => {
    const a = msg({ turnId: "t1" });
    const untagged = msg({ role: "system", content: "limit note" });
    const b = msg({ turnId: "t1" });
    const groups = groupMessages([a, untagged, b]).filter(
      (item): item is TurnGroup => item.kind === "turn",
    );
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.turnId)).toEqual(["t1", "t1"]);
    expect(turnGroupKey(groups[0]!)).toBe(`turn-t1-${a.id}`);
    expect(turnGroupKey(groups[1]!)).toBe(`turn-t1-${b.id}`);
    expect(new Set(groups.map(turnGroupKey)).size).toBe(2);
  });

  it("an untagged user between turns claims the FOLLOWING turn", () => {
    const a = msg({ turnId: "t1" });
    const u = msg({ role: "user" });
    const b = msg({ turnId: "t2" });
    const items = groupMessages([a, u, b]);
    expect(items).toHaveLength(2);
    const g = items[1] as TurnGroup;
    expect(g.turnId).toBe("t2");
    expect(g.messages[0]!.id).toBe(u.id);
  });

  it("partitionGroup splits step kinds from open rows", () => {
    const u = msg({ role: "user", turnId: "t1" });
    const r = msg({ turnId: "t1", kind: "reasoning" });
    const tl = msg({ turnId: "t1", kind: "tool" });
    const a = msg({ turnId: "t1" });
    const p = msg({ turnId: "t1", kind: "plan" });
    const td = msg({ turnId: "t1", kind: "todos" });
    const n = msg({ role: "system", turnId: "t1", kind: "notice", noticeLevel: "warning" });
    const g = { kind: "turn", turnId: "t1", messages: [u, r, tl, a, p, td, n] } as TurnGroup;
    const { steps, open } = partitionGroup(g);
    // Frozen: reasoning is `continue`d before grouping — it is never a
    // step row and never lands among the open rows either.
    expect(steps.map((m) => m.id)).toEqual([tl.id, td.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, a.id, p.id, n.id]);
  });

  it("a finished reply can never fold under the step rows", () => {
    // P1-40 (frozen .36): a completed turn folds its plan/tool/notice
    // work under "Worked for …" but the user's ask and the assistant's
    // final answer always stay open — the reply is never hidden.
    const u = msg({ role: "user", turnId: "t1" });
    const tool = msg({ turnId: "t1", kind: "tool" });
    const plan = msg({ turnId: "t1", kind: "plan" });
    const reply = msg({ turnId: "t1", content: "the finished answer" });
    const g = { kind: "turn", turnId: "t1", messages: [u, tool, plan, reply] } as TurnGroup;
    const { steps, open } = partitionGroup(g);
    expect(steps.map((m) => m.id)).toEqual([tool.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, plan.id, reply.id]);
    expect(open.at(-1)!.content).toBe("the finished answer");
  });

  it("folds substantive pre-tool narration while keeping the trailing reply open", () => {
    const u = msg({ role: "user", turnId: "t1" });
    const narration = msg({ turnId: "t1", content: "I will inspect the files first." });
    const tool = msg({ turnId: "t1", kind: "tool" });
    const reply = msg({ turnId: "t1", content: "the finished answer" });
    const messages = [u, narration, tool, reply];
    const g = { kind: "turn", turnId: "t1", messages } as TurnGroup;
    expect([...foldedNarrationIds(messages)]).toEqual([narration.id]);
    const { steps, open } = partitionGroup(g);
    expect(steps.map((m) => m.id)).toEqual([narration.id, tool.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, reply.id]);
    expect(finishedOpenRows(g, new Set(steps.map((m) => m.id)), new Set()).map((m) => m.id)).toEqual([reply.id]);
  });

  it("keeps the last substantive reply visible when work has no trailing response", () => {
    const u = msg({ role: "user", turnId: "t1" });
    const first = msg({ turnId: "t1", content: "first narration" });
    const tool1 = msg({ turnId: "t1", kind: "tool" });
    const last = msg({ turnId: "t1", content: "last visible reply" });
    const tool2 = msg({ turnId: "t1", kind: "tool" });
    const messages = [u, first, tool1, last, tool2];
    const g = { kind: "turn", turnId: "t1", messages } as TurnGroup;
    expect([...foldedNarrationIds(messages)]).toEqual([first.id]);
    const { steps, open } = partitionGroup(g);
    expect(steps.map((m) => m.id)).toEqual([first.id, tool1.id, tool2.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, last.id]);
  });

  it("does not fold replies when the turn has no work boundary", () => {
    const first = msg({ turnId: "t1", content: "one" });
    const second = msg({ turnId: "t1", content: "two" });
    expect(foldedNarrationIds([first, second]).size).toBe(0);
  });

  it("agent tool rows stay outside the finished-turn steps", () => {
    const u = msg({ role: "user", turnId: "t1" });
    const tool = msg({
      role: "system",
      turnId: "t1",
      kind: "tool",
      tool: { kind: "command", state: "completed" },
    });
    const agent = msg({
      role: "system",
      turnId: "t1",
      kind: "tool",
      tool: { kind: "agent", state: "completed", title: "Helper" },
    });
    const reply = msg({ turnId: "t1", content: "the finished answer" });
    const g = { kind: "turn", turnId: "t1", messages: [u, tool, agent, reply] } as TurnGroup;
    const { steps, open } = partitionGroup(g);
    expect(steps.map((m) => m.id)).toEqual([tool.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, agent.id, reply.id]);
    expect(finishedOpenRows(g, new Set(steps.map((m) => m.id)), new Set()).map((m) => m.id)).toEqual([reply.id]);
    expect(finishedAgentRows(g).map((m) => m.id)).toEqual([agent.id]);
  });

  it("finishedOpenRows keeps a textless completed assistant row that hosts a checkpoint", () => {
    const u = msg({ role: "user", turnId: "t1" });
    const a = msg({ turnId: "t1", content: "", status: "done" });
    const tool = msg({ turnId: "t1", kind: "tool" });
    const g = { kind: "turn", turnId: "t1", messages: [u, a, tool] } as TurnGroup;
    const stepIds = new Set([tool.id]);
    expect(finishedOpenRows(g, stepIds, new Set(["t1"])).map((m) => m.id)).toEqual([a.id]);
    expect(finishedOpenRows(g, stepIds, new Set()).map((m) => m.id)).toEqual([]);
  });

  it("turnCompletion uses the persisted terminal summary instead of row timestamps", () => {
    const u = msg({ role: "user", turnId: "t1", ts: 1_000 });
    const a = msg({
      turnId: "t1",
      content: "",
      status: "error",
      ts: 1_000,
      turnSummary: { startedAt: 1_000, endedAt: 119_000, status: "error" },
    });
    const tool = msg({ turnId: "t1", kind: "tool", ts: 999_000 });
    const g = { kind: "turn", turnId: "t1", messages: [u, a, tool] } as TurnGroup;
    expect(turnCompletion(g)).toEqual({ status: "error", startedAt: 1_000, endedAt: 119_000 });
  });

  it("turnCompletion keeps the outcome of a blank legacy assistant row", () => {
    const u = msg({ role: "user", turnId: "t1", ts: 1_000 });
    const a = msg({ turnId: "t1", content: "", status: "cancelled", ts: 2_000 });
    const g = { kind: "turn", turnId: "t1", messages: [u, a] } as TurnGroup;
    expect(turnCompletion(g).status).toBe("cancelled");
  });

  it("turnCompletion falls back to the persisted latest turn for legacy rows", () => {
    const u = msg({ role: "user", turnId: "t1", ts: 1_000 });
    const a = msg({ turnId: "t1", content: "done", status: "done", ts: 1_000 });
    const g = { kind: "turn", turnId: "t1", messages: [u, a] } as TurnGroup;
    expect(
      turnCompletion(g, {
        id: "t1",
        threadId: "thread",
        status: "done",
        seq: 0,
        startedAt: 10_000,
        endedAt: 70_000,
        assistantMessageId: a.id,
      }),
    ).toEqual({ status: "done", startedAt: 10_000, endedAt: 70_000 });
  });

  it("formatDuration matches the frozen narrow 2-unit style", () => {
    expect(formatDuration(0, 5000)).toBe("5s");
    expect(formatDuration(0, 80_000)).toBe("1m 20s");
    expect(formatDuration(0, 60_000)).toBe("1m");
    expect(formatDuration(0, 3_780_000)).toBe("1h 3m");
    expect(formatDuration(0, 3_600_000)).toBe("1h");
    expect(formatDuration(0, -5000)).toBe("0s");
    expect(formatDuration(0, 900)).toBe("1s"); // rounds whole seconds
  });

  it("formats durations in the app language with narrow units", () => {
    expect(formatDuration(0, 118_000, "zh-Hans")).toBe("1分钟58秒");
    expect(formatDuration(0, 0, "zh-Hans")).toBe("0秒");
  });
});
