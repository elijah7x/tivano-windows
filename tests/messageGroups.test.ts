// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F03 timeline grouping: turnId clusters, legacy user-message claiming,
// lone rows, partition and frozen duration formatting.

import { describe, expect, it } from "vitest";
import {
  groupMessages,
  partitionGroup,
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

  it("keeps system-authored sub-agent notes, report batches and briefs in the timeline", () => {
    const refusal = msg({
      role: "user",
      turnId: "t1",
      content: "[Hydra] A sub-agent did not go out\nThe sub-agent you just asked for did not go out — sub-agents are off. Do that part yourself and answer the user.",
      hydraHeads: [],
      unauthored: true,
    });
    const review = msg({
      role: "user",
      turnId: "t1",
      content: "[Hydra] Review: an independent review of this job's changes.",
      hydraHeads: [],
      unauthored: true,
    });
    const report = msg({ role: "user", turnId: "t2", hydraHeads: [0], unauthored: true });
    const brief = msg({ role: "user", turnId: "t3", hydraBrief: true, unauthored: true });
    const answer = msg({ turnId: "t1", content: "answer" });
    const items = groupMessages([refusal, review, answer, report, brief]);
    const all = items.flatMap((item) => item.kind === "turn" ? item.messages : [item.message]);
    expect(all.map((m) => m.id)).toEqual([refusal.id, review.id, answer.id, report.id, brief.id]);
  });

  it("keeps the automatic usage-limit continuation visible like the frozen Mac timeline", () => {
    const continuation = msg({
      role: "user",
      turnId: "t1",
      content:
        "The usage limit has reset. Continue exactly where you left off and finish the task.",
      unauthored: true,
    });
    const answer = msg({ turnId: "t1", content: "answer" });
    const items = groupMessages([continuation, answer]);
    const all = items.flatMap((item) => item.kind === "turn" ? item.messages : [item.message]);
    expect(all.map((m) => m.id)).toEqual([continuation.id, answer.id]);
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
    expect(steps.map((m) => m.id)).toEqual([tl.id, p.id, td.id, n.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, a.id]);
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
    expect(steps.map((m) => m.id)).toEqual([tool.id, plan.id]);
    expect(open.map((m) => m.id)).toEqual([u.id, reply.id]);
    expect(open.at(-1)!.content).toBe("the finished answer");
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
});
