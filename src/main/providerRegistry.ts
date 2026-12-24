// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Per-thread provider routing ported from the registry/session ownership in
// Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderRegistry.swift
//   Tivano/App/Runtime/ThreadRuntime.swift
// The registry itself is main-only. Renderer input names only the bounded
// ProviderKind it was shown; the adapter instance and every executable detail
// stay on this side of the IPC boundary.

import { PROVIDER_KINDS, type ProviderKind } from "../shared/types";
import type {
  AdapterDisposeResult,
  ProviderAdapter,
  ProviderCallbacks,
  ProviderTurnHandle,
  TurnContext,
} from "./provider";

export interface ProviderRegistryBinding {
  /** Frozen ProviderKind stored on ChatThread.provider. */
  readonly id: ProviderKind;
  readonly adapter: ProviderAdapter;
  /** Test fixtures may make their synthetic nature explicit in the picker. */
  readonly label?: string;
}

export interface ChatProviderOption {
  id: ProviderKind;
  label: string;
  synthetic: boolean;
  ready: boolean;
  runtimeState?: "fixture" | "real" | "unconfigured" | "unsupported";
  unavailableReason?: string;
  version?: string;
  supportsCompact?: true;
}

export interface RegistryProviderAdapter extends ProviderAdapter {
  /** Frozen ProviderRegistry default — the provider a legacy thread without
   *  an explicit identity uses. */
  readonly defaultProviderId: ProviderKind;
  providerOptions(): ChatProviderOption[];
  adapterForProvider(id: string): ProviderAdapter | undefined;
}

function isProviderKind(value: string): value is ProviderKind {
  return (PROVIDER_KINDS as readonly string[]).includes(value);
}

/**
 * Compose independently owned adapters without changing their process,
 * session or cleanup contracts. A turn carries the thread's provider identity
 * in TurnContext.providerId; unknown identities fail closed rather than being
 * silently substituted onto another provider.
 */
export function composeProviderAdapters(
  defaultId: ProviderKind,
  bindings: readonly ProviderRegistryBinding[],
): RegistryProviderAdapter {
  const byId = new Map<ProviderKind, ProviderRegistryBinding>();
  for (const binding of bindings) {
    if (!isProviderKind(binding.id)) throw new Error(`unknown provider kind: ${binding.id}`);
    if (byId.has(binding.id)) throw new Error(`duplicate provider adapter: ${binding.id}`);
    byId.set(binding.id, binding);
  }
  const defaultBinding = byId.get(defaultId);
  if (!defaultBinding) throw new Error(`default provider adapter is missing: ${defaultId}`);

  // Local-thread ownership is learned when this process starts a turn. A
  // binding restored from disk does not own an in-memory session until its
  // first resume/start, so endSession remains a harmless no-op before then.
  const threadOwners = new Map<string, ProviderRegistryBinding>();
  const uniqueAdapters = () => [...new Set([...byId.values()].map((b) => b.adapter))];
  const ownerFor = (threadId: string) => threadOwners.get(threadId) ?? defaultBinding;

  const adapter: RegistryProviderAdapter = {
    descriptor: defaultBinding.adapter.descriptor,
    defaultProviderId: defaultId,

    start(context: TurnContext, callbacks: ProviderCallbacks): ProviderTurnHandle {
      const key = context.providerId ?? defaultId;
      const binding = isProviderKind(key) ? byId.get(key) : undefined;
      if (!binding) throw new Error(`PROVIDER_NOT_AVAILABLE: ${key}`);
      threadOwners.set(context.threadId, binding);
      return binding.adapter.start(context, callbacks);
    },

    endSession(localThreadId: string): void {
      const owner = threadOwners.get(localThreadId);
      if (owner) {
        owner.adapter.endSession?.(localThreadId);
      } else {
        for (const candidate of uniqueAdapters()) candidate.endSession?.(localThreadId);
      }
      threadOwners.delete(localThreadId);
    },

    deleteSessionData(localThreadId: string, binding?: import("../shared/types").ProviderThreadBinding): void {
      const owner = threadOwners.get(localThreadId);
      if (owner) owner.adapter.deleteSessionData?.(localThreadId, binding);
      else for (const candidate of uniqueAdapters()) candidate.deleteSessionData?.(localThreadId, binding);
    },

    hasSession(localThreadId: string): boolean {
      const owner = threadOwners.get(localThreadId);
      if (owner) return owner.adapter.hasSession?.(localThreadId) === true;
      return uniqueAdapters().some((candidate) => candidate.hasSession?.(localThreadId) === true);
    },

    isAvailable(): boolean {
      return defaultBinding.adapter.isAvailable?.() ?? true;
    },

    async dispose(): Promise<AdapterDisposeResult> {
      const results = await Promise.all(uniqueAdapters().map((candidate) => candidate.dispose()));
      return {
        children: results.flatMap((result) => result.children),
        orphanedPending: results.reduce((sum, result) => sum + result.orphanedPending, 0),
      };
    },

    providerOptions(): ChatProviderOption[] {
      return [...byId.values()].map((binding) => ({
        id: binding.id,
        label: binding.label ?? binding.adapter.descriptor.label,
        synthetic: binding.adapter.descriptor.synthetic,
        ready: binding.adapter.isAvailable?.() ?? true,
        ...(binding.adapter.descriptor.compact === true ? { supportsCompact: true as const } : {}),
        ...(binding.adapter.descriptor.runtimeState ? { runtimeState: binding.adapter.descriptor.runtimeState } : {}),
        ...(binding.adapter.descriptor.unavailableReason ? { unavailableReason: binding.adapter.descriptor.unavailableReason } : {}),
        ...(binding.adapter.descriptor.runtimeInfo?.version && binding.adapter.descriptor.runtimeInfo.version !== "unknown"
          ? { version: binding.adapter.descriptor.runtimeInfo.version }
          : {}),
      }));
    },

    adapterForProvider(id: string): ProviderAdapter | undefined {
      return isProviderKind(id) ? byId.get(id)?.adapter : undefined;
    },
  };

  // Capabilities that are genuinely provider-wide in this Windows slice are
  // delegated to the Codex binding when present (the only production catalog
  // adapter today), otherwise to the launch default. Optional methods are
  // installed only when the delegate really implements them: capability
  // detection in Engine must never see a fabricated no-op method.
  const capabilityAdapter = byId.get("codex")?.adapter ?? defaultBinding.adapter;
  if (capabilityAdapter.modelCatalog)
    adapter.modelCatalog = capabilityAdapter.modelCatalog.bind(capabilityAdapter);
  if (capabilityAdapter.cachedModelCatalog)
    adapter.cachedModelCatalog = capabilityAdapter.cachedModelCatalog.bind(capabilityAdapter);
  if (capabilityAdapter.agentModelCatalog)
    adapter.agentModelCatalog = capabilityAdapter.agentModelCatalog.bind(capabilityAdapter);
  if (capabilityAdapter.commandCatalog)
    adapter.commandCatalog = capabilityAdapter.commandCatalog.bind(capabilityAdapter);
  if (capabilityAdapter.generateTitle)
    adapter.generateTitle = capabilityAdapter.generateTitle.bind(capabilityAdapter);
  if (capabilityAdapter.generateCommitMessage)
    adapter.generateCommitMessage = capabilityAdapter.generateCommitMessage.bind(capabilityAdapter);
  if (capabilityAdapter.generateNextPrompt)
    adapter.generateNextPrompt = capabilityAdapter.generateNextPrompt.bind(capabilityAdapter);
  if (capabilityAdapter.generateThreadCue)
    adapter.generateThreadCue = capabilityAdapter.generateThreadCue.bind(capabilityAdapter);
  if (capabilityAdapter.generateHydraReview)
    adapter.generateHydraReview = capabilityAdapter.generateHydraReview.bind(capabilityAdapter);

  if (uniqueAdapters().some((candidate) => candidate.compact)) {
    adapter.compact = async (localThreadId: string) => {
      const target = ownerFor(localThreadId).adapter;
      if (!target.compact) throw new Error("CODEX_NOT_RUNNING");
      await target.compact(localThreadId);
    };
  }
  if (uniqueAdapters().some((candidate) => candidate.rollback)) {
    adapter.rollback = async (localThreadId, targetTurnId, opts) => {
      const target = ownerFor(localThreadId).adapter;
      if (!target.rollback) throw new Error("provider does not support conversation rewind");
      return target.rollback(localThreadId, targetTurnId, opts);
    };
  }
  if (uniqueAdapters().some((candidate) => candidate.rollbackRemoving)) {
    adapter.rollbackRemoving = async (localThreadId, prompts, keptCount, beforeEntryId, opts) => {
      const target = ownerFor(localThreadId).adapter;
      if (!target.rollbackRemoving) throw new Error("provider does not support conversation rewind");
      return target.rollbackRemoving(localThreadId, prompts, keptCount, beforeEntryId, opts);
    };
  }

  return adapter;
}
