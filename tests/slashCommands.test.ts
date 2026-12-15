// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F05 slash suggestions — frozen SlashCommand.suggestions ordering and
// the start==0 activation rule, plus engine recordCommand recency.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/main/store";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import type { ProviderAdapter, ProviderSlashCommand, TurnContext } from "../src/main/provider";
import {
  builtinSlashCommands,
  quickSlashQueryAt,
  slashQueryAt,
  slashSuggestions,
  type SlashCommand,
} from "../src/shared/slashCommands";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-slash-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const cmd = (name: string, isBuiltIn = false): SlashCommand => ({
  name,
  detail: `${name} detail`,
  isBuiltIn,
});
const names = (items: SlashCommand[]): string[] => items.map((c) => c.name);

describe("frozen slashSuggestions ordering", () => {
  const all = [cmd("plan", true), cmd("compact", true), cmd("review"), cmd("status")];

  it("lists everything on an empty query, alphabetical without recency", () => {
    expect(names(slashSuggestions(all, "", []))).toEqual([
      "compact",
      "plan",
      "review",
      "status",
    ]);
  });

  it("contains-filters case-insensitively; prefix beats contains", () => {
    expect(names(slashSuggestions(all, "PL", []))).toEqual(["plan"]);
    // "plan" is a prefix match, "compact" only contains the needle.
    expect(names(slashSuggestions(all, "p", []))).toEqual(["plan", "compact"]);
  });

  it("prefix matches lead contains matches, alphabetical inside a tier", () => {
    const cmds = [cmd("xport"), cmd("port"), cmd("export")];
    expect(names(slashSuggestions(cmds, "po", []))).toEqual(["port", "export", "xport"]);
  });

  it("recency orders inside a rank, never beats a prefix advantage", () => {
    expect(names(slashSuggestions(all, "", ["status", "compact"]))).toEqual([
      "status",
      "compact",
      "plan",
      "review",
    ]);
    // "status" is filtered out by the needle entirely.
    expect(names(slashSuggestions(all, "p", ["status"]))).toEqual(["plan", "compact"]);
    // Inside the non-prefix tier the recent entry leads.
    const cmds = [cmd("xto"), cmd("ato"), cmd("top")];
    expect(names(slashSuggestions(cmds, "t", []))).toEqual(["top", "ato", "xto"]);
    expect(names(slashSuggestions(cmds, "t", ["xto"]))).toEqual(["top", "xto", "ato"]);
  });

  it("dedupes repeated names", () => {
    expect(names(slashSuggestions([cmd("plan"), cmd("plan")], "", []))).toEqual(["plan"]);
  });

  it("builtins: plan always, compact only when supported", () => {
    expect(names(builtinSlashCommands(false))).toEqual(["plan"]);
    expect(names(builtinSlashCommands(true))).toEqual(["plan", "compact"]);
  });
});

describe("frozen slashQueryAt activation (start == 0, word under caret)", () => {
  it("activates inside a leading slash word", () => {
    expect(slashQueryAt("/", 1)).toEqual({ query: "", start: 0, end: 1 });
    expect(slashQueryAt("/pl", 1)).toEqual({ query: "pl", start: 0, end: 3 });
    expect(slashQueryAt("/plan", 5)).toEqual({ query: "plan", start: 0, end: 5 });
  });

  it("stays active with text after the word while the caret is inside", () => {
    expect(slashQueryAt("/plan more", 2)).toEqual({ query: "plan", start: 0, end: 5 });
  });

  it("is inactive when the caret leaves the word or the word is not first", () => {
    expect(slashQueryAt("/plan more", 7)).toBeNull();
    expect(slashQueryAt("hi /plan", 6)).toBeNull();
    expect(slashQueryAt("plan", 2)).toBeNull();
    expect(slashQueryAt("", 0)).toBeNull();
  });
});

describe("P0-21 quick slash activation (whitespace-bounded prefix before the caret)", () => {
  it("activates at the start like the full composer", () => {
    expect(quickSlashQueryAt("/pl", 3)).toEqual({ query: "pl", start: 0, end: 3 });
  });

  it("uses only the word prefix before the caret, never the suffix after it", () => {
    expect(quickSlashQueryAt("/plan more", 2)).toEqual({ query: "p", start: 0, end: 2 });
    expect(quickSlashQueryAt("hello /comp world", 9)).toEqual({
      query: "co",
      start: 6,
      end: 9,
    });
    expect(quickSlashQueryAt("hello /comp world", 11)).toEqual({
      query: "comp",
      start: 6,
      end: 11,
    });
    expect(slashQueryAt("hello /comp world", 11)).toBeNull();
  });

  it("closes outside the word and once a second slash is before the caret", () => {
    expect(quickSlashQueryAt("hello /comp world", 2)).toBeNull();
    // Frozen caret-prefix behavior: a slash still only in the suffix does
    // not close the row; once typed before the caret, it does.
    expect(quickSlashQueryAt("/a/b", 2)).toEqual({ query: "a", start: 0, end: 2 });
    expect(quickSlashQueryAt("/a/b", 3)).toBeNull();
    expect(quickSlashQueryAt("hello world", 8)).toBeNull();
    expect(quickSlashQueryAt("/plan", 0)).toBeNull();
    // QuickChatView.isWhitespace is only space, LF or tab: Unicode
    // whitespace such as NBSP remains part of the scanned word.
    expect(quickSlashQueryAt("hello\u00a0/plan", 11)).toBeNull();
    expect(quickSlashQueryAt("hello\t/plan", 11)).toEqual({ query: "plan", start: 6, end: 11 });
  });
});

describe("frozen provider command loading before a Codex turn", () => {
  const skillRow: ProviderSlashCommand = {
    name: "review-pr",
    detail: "Review a pull request",
    isBuiltIn: false,
    skillPath: "C:\\skills\\review-pr\\SKILL.md",
  };

  function rig(commands: ProviderSlashCommand[] = [skillRow]) {
    const root = tmp();
    const projectDir = tmp();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const catalogCalls: string[] = [];
    const contexts: TurnContext[] = [];
    const resolved: ({ name: string; path: string } | undefined)[] = [];
    const provider: ProviderAdapter = {
      descriptor: { id: "command-stub", label: "Command Stub", mode: "codex", synthetic: true },
      async commandCatalog(workspaceDir) {
        catalogCalls.push(workspaceDir);
        return commands;
      },
      start(ctx, cb) {
        contexts.push(ctx);
        void ctx.resolveSkill?.(ctx.prompt).then((skill) => {
          resolved.push(skill);
          // The adapter-side frozen ordering test double reports acceptance
          // only here, immediately before its successful provider completion.
          if (skill) ctx.skillAccepted?.(skill);
          setTimeout(() => cb.onDone(), 1);
        }, (err) => cb.onError((err as Error).message));
        return { cancel() {}, resume() {} };
      },
      dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }),
    };
    const engine = new Engine(store, provider, root, "0.0.0-test", paths);
    const { project } = engine.openUserDirectory(projectDir);
    return { root, store, engine, project, projectDir, catalogCalls, contexts, resolved };
  }

  async function waitFor(cond: () => boolean, ms = 3_000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error("waitFor timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("loads the workspace catalog on demand, resolves the trusted path and records accepted use once", async () => {
    const r = rig();
    try {
      const th = r.engine.createThread(r.project.id);
      r.engine.sendTurn(th.id, "ordinary first");
      await waitFor(() => r.resolved.length === 1);
      expect(r.catalogCalls).toEqual([]);
      expect(r.resolved[0]).toBeUndefined();

      r.engine.sendTurn(th.id, "/review-pr please look");
      await waitFor(() => r.resolved.length === 2);
      expect(r.catalogCalls).toEqual([realpathSync(r.projectDir)]);
      expect(r.resolved[1]).toEqual({ name: "review-pr", path: skillRow.skillPath });
      const wire = r.contexts[1]?.prompt ?? "";
      // Frozen splitLeadingCommandToken ordering: provider policy context
      // is added behind the command token, never before it.
      expect(wire.startsWith("/review-pr\n\n[Hydra setting:")).toBe(true);
      expect(wire.endsWith("please look")).toBe(true);
      expect(wire.indexOf("please look")).toBeGreaterThan(wire.indexOf("[Hydra setting:"));
      expect(r.engine.snapshot().recentCommands?.codex).toEqual(["review-pr"]);

      await waitFor(() => r.engine.snapshot().threads.find((t) => t.id === th.id)?.turn?.status === "done");
      r.engine.sendTurn(th.id, "/review-pr again");
      await waitFor(() => r.resolved.length === 3);
      // ProviderRegistry freshness: the second turn inside ten minutes
      // reuses the shared main-side catalog instead of launching another probe.
      expect(r.catalogCalls).toHaveLength(1);
      expect(r.engine.snapshot().recentCommands?.codex).toEqual(["review-pr"]);

      await waitFor(() => r.engine.snapshot().threads.find((t) => t.id === th.id)?.turn?.status === "done");
      r.engine.sendTurn(th.id, "/review-pr");
      await waitFor(() => r.resolved.length === 4);
      const bareWire = r.contexts[3]?.prompt ?? "";
      // Frozen assembleTurnPrompt trims the assembled body: even though the
      // provider-policy prefix ends in its own separator, a bare command
      // never gains trailing whitespace on the wire.
      expect(bareWire.startsWith("/review-pr\n\n[Hydra setting:")).toBe(true);
      expect(/\s$/.test(bareWire)).toBe(false);
      await waitFor(() => r.engine.snapshot().threads.find((t) => t.id === th.id)?.turn?.status === "done");

      const direct = await r.engine.loadProviderCommands(r.project.id, true);
      expect(r.catalogCalls).toHaveLength(2);
      // Renderer-visible rows are deliberately pathless; trusted paths stay
      // in main's private cache for codexInput resolution.
      expect(direct.commands).toEqual([{ name: "review-pr", detail: "Review a pull request", isBuiltIn: false }]);
    } finally {
      r.store.close();
    }
  });

  it("coalesces in-flight loads before freshness and clears a prior error on success", async () => {
    const root = tmp();
    const projectDir = tmp();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const catalogCalls: string[] = [];
    let failNext = false;
    const probeReleaser: { current: ((rows: ProviderSlashCommand[]) => void) | null } = { current: null };
    const provider: ProviderAdapter = {
      descriptor: { id: "command-cache-stub", label: "Command Cache Stub", mode: "codex", synthetic: true },
      commandCatalog(workspaceDir) {
        catalogCalls.push(workspaceDir);
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("probe failed"));
        }
        return new Promise<ProviderSlashCommand[]>((resolve) => {
          probeReleaser.current = resolve;
        });
      },
      start(_ctx, cb) {
        setTimeout(() => cb.onDone(), 1);
        return { cancel() {}, resume() {} };
      },
      dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }),
    };
    const flushProbe = (rows: ProviderSlashCommand[]) => {
      const release = probeReleaser.current;
      probeReleaser.current = null;
      if (!release) throw new Error("missing in-flight probe");
      release(rows);
    };
    try {
      const engine = new Engine(store, provider, root, "0.0.0-test", paths);
      const { project } = engine.openUserDirectory(projectDir);
      const firstA = engine.loadProviderCommands(project.id, false);
      const firstB = engine.loadProviderCommands(project.id, false);
      expect(catalogCalls).toHaveLength(1);
      flushProbe([skillRow]);
      expect((await firstA).commands[0]?.name).toBe("review-pr");
      expect((await firstB).commands[0]?.name).toBe("review-pr");

      failNext = true;
      // A forced retry is the row every caller waits for, even when the
      // previous successful cache entry is still inside ten minutes.
      const failingForce = engine.loadProviderCommands(project.id, true);
      const coalesced = engine.loadProviderCommands(project.id, false);
      expect(catalogCalls).toHaveLength(2);
      await failingForce;
      await coalesced;
      expect((await engine.loadProviderCommands(project.id, false)).error).toContain("probe failed");

      const retry = engine.loadProviderCommands(project.id, true);
      expect(catalogCalls).toHaveLength(3);
      flushProbe([{ ...skillRow, name: "fixed-skill" }]);
      const retried = await retry;
      expect(retried.error).toBeUndefined();
      expect(retried.commands[0]?.name).toBe("fixed-skill");
    } finally {
      probeReleaser.current?.([]);
      store.close();
    }
  });

  it("keeps the turn ordinary when the catalog probe fails", async () => {
    const root = tmp();
    const projectDir = tmp();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const resolved: ({ name: string; path: string } | undefined)[] = [];
    const provider: ProviderAdapter = {
      descriptor: { id: "command-error-stub", label: "Command Error Stub", mode: "codex", synthetic: true },
      commandCatalog: () => Promise.reject(new Error("probe failed")),
      start(ctx, cb) {
        void ctx.resolveSkill?.(ctx.prompt).then((skill) => {
          resolved.push(skill);
          setTimeout(() => cb.onDone(), 1);
        });
        return { cancel() {}, resume() {} };
      },
      dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }),
    };
    try {
      const engine = new Engine(store, provider, root, "0.0.0-test", paths);
      const { project } = engine.openUserDirectory(projectDir);
      const th = engine.createThread(project.id);
      engine.sendTurn(th.id, "/review-pr please look");
      await waitFor(() => resolved.length === 1);
      expect(resolved[0]).toBeUndefined();
      expect(engine.snapshot().recentCommands?.codex).toBeUndefined();
      const catalog = await engine.loadProviderCommands(project.id, false);
      expect(catalog.error).toContain("probe failed");
      expect(catalog.commands).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("engine recordCommand — frozen recency", () => {
  function make(root = tmp()) {
    const store = new Store(root);
    store.open();
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    return { store, engine };
  }

  it("prepends, dedupes and persists under the provider mode key", async () => {
    const root = tmp();
    const { engine, store } = make(root);
    engine.recordCommand("plan");
    engine.recordCommand("compact");
    engine.recordCommand("plan");
    expect(engine.snapshot().recentCommands).toEqual({ mock: ["plan", "compact"] });
    store.flushNow();
    store.close();

    const store2 = new Store(root);
    store2.open();
    const engine2 = new Engine(store2, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    expect(engine2.snapshot().recentCommands).toEqual({ mock: ["plan", "compact"] });
    store2.close();
  });

  it("rejects non-command names and survives a 100-entry cap", () => {
    const { engine, store } = make();
    expect(() => engine.recordCommand("Plan Mode")).toThrow();
    expect(() => engine.recordCommand("../x")).toThrow();
    for (let i = 0; i < 130; i++) engine.recordCommand(`cmd-${String(i).padStart(3, "0")}`);
    expect(engine.snapshot().recentCommands?.mock).toHaveLength(100);
    store.close();
  });
});
