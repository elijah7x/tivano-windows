// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-42: new chats (Settings › Conversation default) and Quick chat can
// start from a sub-agent preset (frozen NewThreadDefault.pair). An
// unset default is "Last selection"; a preset that is gone, needs Hydra
// while it is off, or leads on a provider this build is not running
// falls back to Last selection until it is usable again.

import type { HydraPair } from "./hydra";
import { pickerPairTitle } from "./modelList";

export interface NewChatPresetContext {
  /** The app-wide Hydra switch (frozen settings.hydraEnabled). */
  hydraOn: boolean;
  /** The provider new chats run on. */
  providerId: string;
}

/** The preset a new chat starts from, or undefined for Last selection. */
export function resolveNewChatPreset(
  pairId: string | undefined,
  pairs: readonly HydraPair[],
  ctx: NewChatPresetContext,
): HydraPair | undefined {
  if (!pairId || !ctx.hydraOn) return undefined;
  return pairs.find((p) => p.id === pairId && p.provider === ctx.providerId);
}

/** "last" = no preset chosen; "unavailable" = chosen but new chats use
 *  Last selection for now. */
export function newChatPresetStatus(
  pairId: string | undefined,
  pairs: readonly HydraPair[],
  ctx: NewChatPresetContext,
): "last" | "active" | "unavailable" {
  if (!pairId) return "last";
  return resolveNewChatPreset(pairId, pairs, ctx) ? "active" : "unavailable";
}

/** The presets a picker offers for new chats: only those usable now. */
export function newChatPresetChoices(
  pairs: readonly HydraPair[],
  ctx: NewChatPresetContext,
): HydraPair[] {
  return ctx.hydraOn ? pairs.filter((p) => p.provider === ctx.providerId) : [];
}

/** The saved default after the preset list changes — a deleted preset
 *  clears it back to Last selection (frozen removeHydraPair). */
export function prunedNewChatDefault(
  pairId: string | undefined,
  pairs: readonly HydraPair[],
): string | undefined {
  if (!pairId) return undefined;
  return pairs.some((p) => p.id === pairId) ? pairId : undefined;
}

/** A preset's label where no model catalog is at hand (Settings, Quick
 *  chat): its name, else its lead/sub-agent model ids. */
export function newChatPresetTitle(
  pair: HydraPair,
  formatAnyModel: (providerName: string) => string,
  formatWithItself: (leadName: string) => string,
): string {
  return pickerPairTitle(
    pair,
    (_provider, id) => id,
    (provider) => (provider === "codex" ? "Codex" : provider),
    formatAnyModel,
    formatWithItself,
  );
}
