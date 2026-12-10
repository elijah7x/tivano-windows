// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-26.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-18 text-generation Model picker & Codex background engine tests:
//   - baseline Terra-keyword Automatic resolution
//   - old store ("automatic" / "off") loading with identical effect
//   - IPC settings:set validation for textGeneration / model / effort
//   - fake Codex app-server transcript verifying exact model + effort on the wire
//   - TextGenerationPicker component rendering in en and zh-Hans

import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_AUTOMATIC_TEXT_EFFORT,
  CODEX_AUTOMATIC_TEXT_MODEL,
  extractRefreshedTitle,
  findAutomaticCodexTextModel,
  resolveTextGenerationPlan,
} from "../src/shared/textGen";
import { SCHEMA_VERSION, type CodexModelOption, type Settings } from "../src/shared/types";
import { requestValidators } from "../src/shared/ipc";
import { Store, defaultSettings } from "../src/main/store";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import {
  CodexAppServerProvider,
  type CodexProviderLimits,
  type ProviderThreadBinding,
} from "../src/main/codexAppServerProvider";
import { CODEX_ONE_SHOT_CONFIG_ARGS, type CodexRuntimeConfig } from "../src/main/codexRuntimeConfig";
import { TextGenerationPicker } from "../src/renderer/components/TextGenerationPicker";
import { LanguageContext } from "../src/renderer/locale";

const roots: string[] = [];
function tmp(prefix = "tivano-p218-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

class FakeAppServerChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 777;
  private buf = "";

  constructor(private readonly onMsg: (msg: Record<string, unknown>, child: FakeAppServerChild) => void) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        try {
          this.onMsg(JSON.parse(line) as Record<string, unknown>, this);
        } catch {
          /* ignore */
        }
      }
    });
  }

  write(obj: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(obj) + "\n");
  }

  kill(): boolean {
    setTimeout(() => {
      this.emit("exit", 0, null);
      this.stdin.end();
      this.stdout.end();
      this.stderr.end();
      this.emit("close", 0, null);
    }, 2);
    return true;
  }
}

const TERRA_MODEL_ID = "gpt-5.6-terra";

const CATALOG: CodexModelOption[] = [
  {
    id: "gpt-5.4",
    name: "GPT-5.4",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    isDefault: true,
  },
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 Mini",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: false,
  },
  {
    id: TERRA_MODEL_ID,
    name: "GPT-5.6 Terra",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: false,
  },
];

describe("P2-18 text generation resolution and validation", () => {
  it("uses the baseline Terra keyword at low effort for Automatic", () => {
    expect(CODEX_AUTOMATIC_TEXT_MODEL.toLowerCase()).toBe("terra");
    expect(CODEX_AUTOMATIC_TEXT_EFFORT).toBe("low");
    const picked = findAutomaticCodexTextModel(CATALOG);
    expect(picked?.id).toBe(TERRA_MODEL_ID);

    const plan = resolveTextGenerationPlan({ textGeneration: "automatic" }, CATALOG);
    expect(plan).toEqual({
      enabled: true,
      model: TERRA_MODEL_ID,
      effort: "low",
    });

    // Mini-tier rows are not a substitute for the upstream Terra keyword.
    const withoutTerra = CATALOG.filter((m) => m.id !== TERRA_MODEL_ID);
    expect(
      resolveTextGenerationPlan({ textGeneration: "automatic" }, withoutTerra, {
        allowsDefaultModel: false,
      }),
    ).toEqual({ enabled: false });

    // Callers that allow the default may still use it when no Terra row exists.
    expect(resolveTextGenerationPlan({ textGeneration: "automatic" }, withoutTerra)).toEqual({
      enabled: true,
      model: "gpt-5.4",
      effort: "low",
    });
  });

  it("matches the first Terra substring in id or name in catalog order", () => {
    const nameOnlyTerra: CodexModelOption = {
      id: "codex-fast",
      name: "Codex Terra Preview",
      efforts: ["low", "medium"],
      defaultEffort: "medium",
      isDefault: false,
    };
    const miniOnly: CodexModelOption = {
      id: "minimax-1",
      name: "MiniMax",
      efforts: ["low", "high"],
      defaultEffort: "low",
      isDefault: false,
    };
    const idOnlyTerra: CodexModelOption = {
      id: "gpt-terra-fast",
      name: "GPT Fast",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      isDefault: false,
    };

    expect(findAutomaticCodexTextModel([miniOnly, nameOnlyTerra, idOnlyTerra])?.id).toBe(
      "codex-fast",
    );
    expect(findAutomaticCodexTextModel([miniOnly])?.id).toBeUndefined();
    expect(findAutomaticCodexTextModel([miniOnly, idOnlyTerra, CATALOG[2]!])?.id).toBe(
      "gpt-terra-fast",
    );
  });

  it("honors Specific model + effort and Off without falling back to Codex default", () => {
    expect(
      resolveTextGenerationPlan(
        {
          textGeneration: "codex",
          textGenerationModelID: "gpt-5.4-mini",
          textGenerationEffort: "high",
        },
        CATALOG,
      ),
    ).toEqual({ enabled: true, model: "gpt-5.4-mini", effort: "high" });

    // Without a catalog no effort is validated, so none is forwarded.
    expect(
      resolveTextGenerationPlan(
        {
          textGeneration: "codex",
          textGenerationModelID: "gpt-5.4-mini",
          textGenerationEffort: "high",
        },
        null,
      ),
    ).toEqual({ enabled: true, model: "gpt-5.4-mini" });

    // Default or invalid stored effort uses low when the model supports it.
    expect(
      resolveTextGenerationPlan(
        {
          textGeneration: "codex",
          textGenerationModelID: "gpt-5.4-mini",
        },
        CATALOG,
      ),
    ).toEqual({ enabled: true, model: "gpt-5.4-mini", effort: "low" });
    expect(
      resolveTextGenerationPlan(
        {
          textGeneration: "codex",
          textGenerationModelID: "gpt-5.4-mini",
          textGenerationEffort: "xhigh",
        },
        CATALOG,
      ),
    ).toEqual({ enabled: true, model: "gpt-5.4-mini", effort: "low" });

    // Models without low use their own default effort instead.
    const withoutLow = CATALOG.map((m) =>
      m.id === "gpt-5.4-mini"
        ? { ...m, efforts: ["medium", "high"], defaultEffort: "medium" }
        : m,
    );
    expect(
      resolveTextGenerationPlan(
        {
          textGeneration: "codex",
          textGenerationModelID: "gpt-5.4-mini",
        },
        withoutLow,
      ),
    ).toEqual({ enabled: true, model: "gpt-5.4-mini", effort: "medium" });

    expect(
      resolveTextGenerationPlan(
        {
          textGeneration: "off",
          textGenerationModelID: "gpt-5.4",
          textGenerationEffort: "high",
        },
        CATALOG,
      ),
    ).toEqual({ enabled: false });
  });

  it("validates settings:set for textGeneration, textGenerationModelID, and textGenerationEffort", () => {
    expect(
      requestValidators["settings:set"]({
        textGeneration: "codex",
        textGenerationModelID: "gpt-5.4-mini",
        textGenerationEffort: "low",
      }),
    ).toBeTruthy();
    expect(
      requestValidators["settings:set"]({
        textGeneration: "automatic",
        textGenerationModelID: null,
        textGenerationEffort: null,
      }),
    ).toBeTruthy();
    expect(requestValidators["settings:set"]({ textGeneration: "off" })).toBeTruthy();
    expect(() => requestValidators["settings:set"]({ textGeneration: "claude" })).toThrow();
    expect(() => requestValidators["settings:set"]({ textGenerationModelID: "" })).toThrow();
    expect(() => requestValidators["settings:set"]({ textGenerationEffort: "" })).toThrow();
  });

  it("handles KEEP vs updated title replies", () => {
    expect(extractRefreshedTitle("Old title", "KEEP")).toBeNull();
    expect(extractRefreshedTitle("Old title", '"keep"')).toBeNull();
    expect(extractRefreshedTitle("Old title", "Old title")).toBeNull();
    expect(extractRefreshedTitle("Old title", "Refactor auth middleware")).toBe(
      "Refactor auth middleware",
    );
  });
});

describe("P2-18 old store migration", () => {
  it("loads old stores with automatic and off textGeneration values cleanly with identical effect", async () => {
    for (const oldChoice of ["automatic", "off"] as const) {
      const root = tmp(`tivano-p218-old-${oldChoice}-`);
      writeFileSync(
        join(root, "store.json"),
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          projects: [],
          threads: [],
          settings: {
            theme: "breeze",
            language: "en",
            alwaysAllow: [],
            textGeneration: oldChoice,
          },
          ui: { selectedThreadId: null },
        }),
      );
      const store = new Store(root);
      const res = store.open();
      expect(res.recoveredFrom).toBeUndefined();
      expect(store.state.settings.textGeneration).toBe(oldChoice);
      expect(store.state.settings.textGenerationModelID).toBeUndefined();

      const engine = new Engine(store, new MockProvider({ tickMs: 1 }));
      const t = engine.createThread(null);
      engine.sendTurn(t.id, "fix the login flow");
      await new Promise((r) => setTimeout(r, 30));
      const snapTitle = engine.snapshot().threads.find((x) => x.id === t.id)?.title;
      expect(snapTitle).toBe(oldChoice === "automatic" ? "Fix the login flow" : "fix the login flow");

      const commit = await engine.commitMessageFor("M src/app.ts", "diff");
      expect(commit.kind).toBe(oldChoice === "automatic" ? "ok" : "unavailable");
      store.close();
    }
  });
});

describe("P2-18 fake Codex app-server transcript", () => {
  type OneShotTurnScript =
    | "complete"
    | "twoAgentMessages"
    | "failed"
    | "interrupted"
    | "closeMidTurn"
    | "neverComplete";

  function setupTranscriptRig(opts?: {
    failTurnStart?: boolean;
    turnScript?: OneShotTurnScript;
    limits?: Partial<CodexProviderLimits>;
  }) {
    const root = tmp("tivano-p218-codex-");
    const codexHome = join(root, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    const cfg: CodexRuntimeConfig = {
      mode: "fixture",
      fixtureScript: "fake-codex-app-server.mjs",
      fixtureNode: process.execPath,
      codexHome,
      codexHomeId: codexHome,
      args: ["-c", 'cli_auth_credentials_store="file"', "app-server"],
      env: { CODEX_HOME: codexHome },
      treeCapability: { supported: false, platform: "win32", reason: "test" },
    };
    const transcript: Array<{
      args: string[];
      messages: Array<Record<string, unknown>>;
    }> = [];
    const bindings = new Map<string, ProviderThreadBinding>();
    const provider = new CodexAppServerProvider({
      config: cfg,
      ...(opts?.limits ? { limits: opts.limits } : {}),
      lookupBinding: (t) => bindings.get(t),
      bindThread: async (t, b) => {
        bindings.set(t, b);
      },
      spawnImpl: (spec) => {
        const entry = { args: [...spec.args], messages: [] as Array<Record<string, unknown>> };
        transcript.push(entry);
        const child = new FakeAppServerChild((msg, c) => {
          entry.messages.push(msg);
          const id = msg.id;
          const method = msg.method as string | undefined;
          const params = (msg.params ?? {}) as Record<string, unknown>;
          if (method === "initialize") {
            c.write({ id, result: { codexHome, userAgent: "fake-codex/0.164.0" } });
          } else if (method === "model/list") {
            c.write({
              id,
              result: {
                data: CATALOG.map((m) => ({
                  id: m.id,
                  displayName: m.name,
                  hidden: false,
                  supportedReasoningEfforts: m.efforts.map((e) => ({ reasoningEffort: e })),
                  defaultReasoningEffort: m.defaultEffort,
                  isDefault: m.isDefault,
                })),
                nextCursor: null,
              },
            });
          } else if (method === "thread/start") {
            c.write({
              id,
              result: {
                thread: {
                  id: "codex-t-1",
                  model: params.model ?? "gpt-5.4",
                  reasoningEffort: null,
                },
              },
            });
          } else if (method === "turn/start") {
            if (opts?.failTurnStart) {
              c.write({ id, error: { code: -32000, message: "synthetic turn/start failure" } });
              return;
            }
            const turnId = "codex-turn-1";
            const usedModel = String(params.model ?? "none");
            const usedEffort = String(params.effort ?? "default");
            const input = Array.isArray(params.input) ? (params.input[0] as { text?: string }) : undefined;
            const promptText = input?.text ?? "";
            const reply = promptText.includes("git commit message")
              ? `Update parser (${usedModel}/${usedEffort})`
              : `Refine ${usedModel} ${usedEffort}`;
            c.write({ id, result: { turn: { id: turnId, status: "inProgress" } } });
            const script = opts?.turnScript ?? "complete";
            const writeMessage = (itemId: string, text: string) => {
              c.write({
                method: "item/agentMessage/delta",
                params: { threadId: "codex-t-1", turnId, itemId, delta: text },
              });
              c.write({
                method: "item/completed",
                params: {
                  threadId: "codex-t-1",
                  turnId,
                  item: { type: "agentMessage", id: itemId, text },
                },
              });
            };
            const writeTurnCompleted = (status: string) => {
              c.write({
                method: "turn/completed",
                params: { threadId: "codex-t-1", turn: { id: turnId, status } },
              });
            };
            if (script === "twoAgentMessages") {
              writeMessage("a1", `Commentary before tool use (${usedModel})`);
              writeMessage("a2", reply);
              writeTurnCompleted("completed");
            } else if (script === "failed" || script === "interrupted") {
              writeTurnCompleted(script);
            } else if (script === "closeMidTurn") {
              c.kill();
            } else if (script === "neverComplete") {
              return;
            } else {
              writeMessage("a1", reply);
              writeTurnCompleted("completed");
            }
          }
        });
        return child as unknown as ChildProcess;
      },
    });
    const store = new Store(join(root, "store"));
    store.open();
    const engine = new Engine(store, provider);
    return { provider, store, engine, transcript };
  }

  it("Automatic uses the Terra keyword at low effort and Specific model uses exact selected model + effort", async () => {
    const { provider, store, engine, transcript } = setupTranscriptRig();

    // 1. Automatic commit message: uses the first Terra catalog row at low effort, lightweight args, ephemeral read-only.
    const autoCommit = await engine.commitMessageFor("M src/a.ts", "diff --git a/src/a.ts b/src/a.ts");
    expect(autoCommit).toEqual({
      kind: "ok",
      message: `Update parser (${TERRA_MODEL_ID}/${CODEX_AUTOMATIC_TEXT_EFFORT})`,
    });
    expect(transcript).toHaveLength(1);
    expect(transcript[0]!.args).toEqual(["fake-codex-app-server.mjs", ...CODEX_ONE_SHOT_CONFIG_ARGS]);
    const autoThreadStart = transcript[0]!.messages.find((m) => m.method === "thread/start");
    const autoTurnStart = transcript[0]!.messages.find((m) => m.method === "turn/start");
    expect((autoThreadStart?.params as Record<string, unknown>)?.ephemeral).toBe(true);
    expect((autoThreadStart?.params as Record<string, unknown>)?.sandbox).toBe("read-only");
    expect((autoThreadStart?.params as Record<string, unknown>)?.approvalPolicy).toBe("never");
    expect((autoThreadStart?.params as Record<string, unknown>)?.model).toBe(TERRA_MODEL_ID);
    expect((autoTurnStart?.params as Record<string, unknown>)?.model).toBe(TERRA_MODEL_ID);
    expect((autoTurnStart?.params as Record<string, unknown>)?.effort).toBe(CODEX_AUTOMATIC_TEXT_EFFORT);

    // 2. Choose model + effort: sends exact selected model and effort, never the Codex default (gpt-5.4).
    engine.setSettings({
      textGeneration: "codex",
      textGenerationModelID: "gpt-5.4-mini",
      textGenerationEffort: "high",
    });
    const customCommit = await engine.commitMessageFor("M src/b.ts", "diff");
    expect(customCommit).toEqual({
      kind: "ok",
      message: "Update parser (gpt-5.4-mini/high)",
    });
    const customTurnStart = transcript[1]!.messages.find((m) => m.method === "turn/start");
    expect((customTurnStart?.params as Record<string, unknown>)?.model).toBe("gpt-5.4-mini");
    expect((customTurnStart?.params as Record<string, unknown>)?.effort).toBe("high");

    // 3. Choose model with Default effort: sends low effort for the chosen model on turn/start.
    engine.setSettings({
      textGeneration: "codex",
      textGenerationModelID: "gpt-5.4-mini",
      textGenerationEffort: null,
    });
    const customTitle = await provider.generateTitle("fix login crash", {
      mode: "codex",
      model: "gpt-5.4-mini",
    });
    expect(customTitle).toBe("Refine gpt-5.4-mini low");
    const defaultEffortTurn = transcript[2]!.messages.find((m) => m.method === "turn/start");
    expect((defaultEffortTurn?.params as Record<string, unknown>)?.model).toBe("gpt-5.4-mini");
    expect((defaultEffortTurn?.params as Record<string, unknown>)?.effort).toBe("low");

    // 4. A stale effort the chosen model does not list is dropped before turn/start;
    // the low-effort rule supplies the replacement.
    const staleTitle = await provider.generateTitle("fix login crash", {
      mode: "codex",
      model: "gpt-5.4-mini",
      effort: "xhigh",
    });
    expect(staleTitle).toBe("Refine gpt-5.4-mini low");
    const staleEffortTurn = transcript[3]!.messages.find((m) => m.method === "turn/start");
    expect((staleEffortTurn?.params as Record<string, unknown>)?.model).toBe("gpt-5.4-mini");
    expect((staleEffortTurn?.params as Record<string, unknown>)?.effort).toBe("low");

    // 5. Off: spawns nothing for titles or commit messages.
    engine.setSettings({ textGeneration: "off" });
    const offCommit = await engine.commitMessageFor("M src/c.ts", "diff");
    expect(offCommit).toEqual({ kind: "unavailable", reason: "text-generation-off" });
    expect(transcript).toHaveLength(4);

    await provider.dispose();
    store.close();
  });

  it("uses only the final agentMessage item as the one-shot text output", async () => {
    const { provider, store } = setupTranscriptRig({ turnScript: "twoAgentMessages" });
    try {
      const title = await provider.generateTitle("fix crash", {
        mode: "codex",
        model: "gpt-5.4-mini",
        effort: "low",
      });
      expect(title).toBe("Refine gpt-5.4-mini low");
    } finally {
      await provider.dispose();
      store.close();
    }
  });

  it.each(["failed", "interrupted"] as const)(
    "returns null without unhandled rejections for a %s one-shot turn",
    async (turnScript) => {
      const { provider, store } = setupTranscriptRig({ turnScript });
      let unhandled: unknown = null;
      const onUnhandled = (reason: unknown) => {
        unhandled = reason;
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const title = await provider.generateTitle("fix crash", {
          mode: "codex",
          model: "gpt-5.4-mini",
          effort: "low",
        });
        expect(title).toBeNull();
        await new Promise((r) => setTimeout(r, 20));
        expect(unhandled).toBeNull();
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await provider.dispose();
        store.close();
      }
    },
  );

  it("returns null without unhandled rejections when the connection closes mid-turn", async () => {
    const { provider, store } = setupTranscriptRig({ turnScript: "closeMidTurn" });
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const title = await provider.generateTitle("fix crash", {
        mode: "codex",
        model: "gpt-5.4-mini",
        effort: "low",
      });
      expect(title).toBeNull();
      const commit = await provider.generateCommitMessage("M src/a.ts", "diff", "", {
        mode: "codex",
        model: "gpt-5.4-mini",
        effort: "low",
      });
      expect(commit).toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await provider.dispose();
      store.close();
    }
  });

  it("uses predictionTimeoutMs as the one-shot text completion cap", async () => {
    const { provider, store } = setupTranscriptRig({
      turnScript: "neverComplete",
      limits: { predictionTimeoutMs: 40, turnStartTimeoutMs: 5000 },
    });
    try {
      const started = Date.now();
      const title = await provider.generateTitle("fix crash", {
        mode: "codex",
        model: "gpt-5.4-mini",
        effort: "low",
      });
      expect(title).toBeNull();
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await provider.dispose();
      store.close();
    }
  });

  it("handles turn/start RPC errors and connection close without unhandled rejections", async () => {
    const { provider, store, engine } = setupTranscriptRig({ failTurnStart: true });
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      engine.setSettings({
        textGeneration: "codex",
        textGenerationModelID: "gpt-5.4-mini",
        textGenerationEffort: "low",
      });
      const title = await provider.generateTitle("fix crash", {
        mode: "codex",
        model: "gpt-5.4-mini",
        effort: "low",
      });
      expect(title).toBeNull();

      const commit = await engine.commitMessageFor("M src/a.ts", "diff");
      expect(commit.kind).toBe("unavailable");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await provider.dispose();
      store.close();
    }
  });
});

type GlobalDomSlots = {
  window?: unknown;
  document?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
}

function patchEventTarget(target: object): void {
  setRuntimeProp(target, "addEventListener", () => {});
  setRuntimeProp(target, "removeEventListener", () => {});
  setRuntimeProp(target, "dispatchEvent", () => true);
}

function installPickerDom(
  invoke: (channel: string, payload: unknown) => Promise<unknown>,
): { document: Document; cleanup: () => void } {
  const globals = globalThis as GlobalDomSlots;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const originalCreateTextNode = doc.createTextNode.bind(doc);
  setRuntimeProp(doc, "createTextNode", (data: string) => {
    const node = originalCreateTextNode(data);
    Object.defineProperty(node, "nodeValue", {
      configurable: true,
      get: () => node.data,
      set: (value: string) => {
        node.data = String(value);
      },
    });
    return node;
  });
  const originalCreateElement = doc.createElement.bind(doc);
  setRuntimeProp(doc, "createElement", (tag: string) => {
    const el = originalCreateElement(tag);
    patchEventTarget(el);
    setRuntimeProp(el, "style", {});
    setRuntimeProp(el, "focus", () => {});
    setRuntimeProp(el, "blur", () => {});
    setRuntimeProp(el, "getBoundingClientRect", () => ({
      left: 0,
      top: 0,
      right: 120,
      bottom: 28,
      width: 120,
      height: 28,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));
    setRuntimeProp(el, "closest", (selector: string) => {
      const attribute = /^\[([^\]]+)\]$/.exec(selector)?.[1];
      let node: Node | null = el;
      while (node) {
        if (node.nodeType === 1 && attribute && (node as Element).hasAttribute(attribute)) {
          return node as Element;
        }
        node = node.parentNode;
      }
      return null;
    });
    if (tag.toLowerCase() === "select") {
      Object.defineProperty(el, "options", {
        configurable: true,
        get: () => el.getElementsByTagName("option"),
      });
    }
    return el;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  patchEventTarget(doc);
  const testWindow = {
    document: doc,
    HTMLIFrameElement: function HTMLIFrameElement(): void {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    tivano: { platform: "win32", invoke, onEvent: () => () => {} },
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    document: doc,
    cleanup: () => {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousActEnvironment === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    },
  };
}

function clickRenderedElement(element: Element): void {
  const propsKey = Object.keys(element).find((key) => key.startsWith("__reactProps$"));
  if (!propsKey) throw new Error("rendered element has no React props");
  const props = (element as unknown as Record<string, { onClick?: (event: unknown) => void }>)[
    propsKey
  ];
  if (!props?.onClick) throw new Error("rendered element has no click handler");
  props.onClick({
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  });
}

describe("P2-18 TextGenerationPicker UI", () => {
  function renderPicker(
    settingsPatch: Partial<Settings>,
    language: "en" | "zh-Hans" = "en",
    initialOpen = false,
  ): string {
    const settings: Settings = { ...defaultSettings(), language, ...settingsPatch };
    return renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: language },
        createElement(TextGenerationPicker, {
          settings,
          providerMode: "codex",
          initialCatalog: { state: "ready", models: CATALOG },
          initialOpen,
        }),
      ),
    );
  }

  it("renders Automatic, Specific model + effort, and Off in English and zh-Hans", () => {
    const autoEn = renderPicker({ textGeneration: "automatic" }, "en", true);
    expect(autoEn).toContain("Automatic");
    expect(autoEn).toContain("Specific model");
    expect(autoEn).toContain("Choose a model");
    expect(autoEn).toContain("GPT-5.6 Terra");
    expect(autoEn).toContain("at low effort");

    const customEn = renderPicker(
      {
        textGeneration: "codex",
        textGenerationModelID: "gpt-5.4-mini",
        textGenerationEffort: "high",
      },
      "en",
      true,
    );
    expect(customEn).toContain("Codex · GPT-5.4 Mini · High");
    expect(customEn).toContain("Reasoning effort");
    expect(customEn).toContain("Fast, inexpensive models are usually enough.");

    const offZh = renderPicker({ textGeneration: "off" }, "zh-Hans", true);
    expect(offZh).toContain("关闭");
    expect(offZh).toContain("自动");
    expect(offZh).toContain("指定模型");
    expect(offZh).toContain("选择模型");
    expect(offZh).toContain("不生成对话标题、提交信息和输入框预测。");
  });

  it("loads the pre-chat catalog into the picker without requiring a first turn", async () => {
    let resolveCatalog: ((value: unknown) => void) | undefined;
    const catalogRead = new Promise<unknown>((resolve) => {
      resolveCatalog = resolve;
    });
    const calls: string[] = [];
    const settingsPayloads: unknown[] = [];
    const dom = installPickerDom(async (channel, payload) => {
      if (channel === "settings:set") {
        settingsPayloads.push(payload);
        return {};
      }
      if (channel !== "models:list") throw new Error(`unexpected IPC channel ${channel}`);
      calls.push(channel);
      return catalogRead;
    });
    const container = dom.document.createElement("div");
    patchEventTarget(container);
    dom.document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(TextGenerationPicker, {
              settings: { ...defaultSettings(), textGeneration: "automatic" },
              providerMode: "codex",
              initialOpen: true,
            }),
          ),
        );
      });
      expect(calls.length).toBeGreaterThan(0);
      expect(container.textContent ?? "").toContain("Loading model list…");
      expect(container.textContent ?? "").not.toContain("Send a turn in Codex");

      resolveCatalog?.({ state: "ready", models: CATALOG });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => Promise.resolve());

      expect(container.textContent ?? "").toContain("GPT-5.6 Terra");
      expect(container.getElementsByTagName("select")).toHaveLength(0);
      const trigger = Array.from(container.getElementsByTagName("button")).find(
        (el) => el.getAttribute("data-testid") === "tg-model-select",
      );
      if (!trigger) throw new Error("text-generation model picker missing");
      expect(trigger.getAttribute("role")).toBe("combobox");

      await act(async () => {
        clickRenderedElement(trigger);
      });
      const terraOption = Array.from(container.getElementsByTagName("button")).find(
        (el) => el.getAttribute("data-select-value") === TERRA_MODEL_ID,
      );
      if (!terraOption) throw new Error("gpt-5.6-terra is not rendered as a model option");
      expect(terraOption.getAttribute("role")).toBe("option");

      await act(async () => {
        clickRenderedElement(terraOption);
      });
      expect(settingsPayloads).toContainEqual({
        textGeneration: "codex",
        textGenerationModelID: TERRA_MODEL_ID,
        textGenerationEffort: null,
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });

  it("shows an honest catalog failure instead of a send-a-turn instruction", async () => {
    const dom = installPickerDom(async (channel) => {
      if (channel !== "models:list") throw new Error(`unexpected IPC channel ${channel}`);
      return { state: "unavailable", reason: "synthetic catalog failure" };
    });
    const container = dom.document.createElement("div");
    patchEventTarget(container);
    dom.document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(TextGenerationPicker, {
              settings: { ...defaultSettings(), textGeneration: "automatic" },
              providerMode: "codex",
              initialOpen: true,
            }),
          ),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => Promise.resolve());

      const text = container.textContent ?? "";
      expect(text).toContain("synthetic catalog failure");
      expect(text).not.toContain("Loading model list…");
      expect(text).not.toContain("Send a turn in Codex");
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });

  it("clears a stale persisted effort through settings:set without clearing a valid one", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const dom = installPickerDom(async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    });
    const container = dom.document.createElement("div");
    patchEventTarget(container);
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const render = (effort: string, modelID = "gpt-5.4-mini") =>
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(TextGenerationPicker, {
          settings: {
            ...defaultSettings(),
            textGeneration: "codex",
            textGenerationModelID: modelID,
            textGenerationEffort: effort,
          },
          providerMode: "codex",
          initialCatalog: { state: "ready", models: CATALOG },
        }),
      );

    try {
      await act(async () => {
        root.render(render("xhigh"));
      });
      await act(async () => Promise.resolve());
      expect(calls).toContainEqual({
        channel: "settings:set",
        payload: { textGenerationEffort: null },
      });

      calls.length = 0;
      await act(async () => {
        root.render(render("high"));
      });
      await act(async () => Promise.resolve());
      expect(calls).toEqual([]);

      await act(async () => {
        root.render(render("high", "missing-model"));
      });
      await act(async () => Promise.resolve());
      expect(calls).toContainEqual({
        channel: "settings:set",
        payload: { textGenerationEffort: null },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });
});
