// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import type { Engine } from "./engine";
import type { TextGenerationChoice } from "../shared/types";

export type TextGenerationSettingsPatch = {
  textGeneration?: TextGenerationChoice | undefined;
  textGenerationModelID?: string | null | undefined;
  textGenerationEffort?: string | null | undefined;
};

/**
 * Keep the persisted Specific-model effort inside the provider-owned catalog.
 * The picker only offers efforts listed by the selected model; IPC and local-control
 * writes use the same invariant so a stale or renderer-supplied effort can never persist
 * and later disagree with the wire. Runtime resolution still applies the
 * low/default-effort fallback when the stored effort is absent.
 */
export async function sanitizeTextGenerationSettingsPatch<
  P extends TextGenerationSettingsPatch,
>(engine: Engine, patch: P): Promise<P> {
  const touchesTextGeneration =
    patch.textGeneration !== undefined ||
    patch.textGenerationModelID !== undefined ||
    patch.textGenerationEffort !== undefined;
  if (!touchesTextGeneration) return patch;
  const writesSpecificChoice =
    patch.textGenerationModelID !== undefined || patch.textGenerationEffort !== undefined;
  const enablesSpecificChoice = patch.textGeneration === "codex";
  if (!writesSpecificChoice && !enablesSpecificChoice) return patch;

  const current = engine.snapshot().settings;
  const nextModelID =
    patch.textGenerationModelID !== undefined
      ? patch.textGenerationModelID
      : current.textGenerationModelID;
  const nextEffort =
    patch.textGenerationEffort !== undefined
      ? patch.textGenerationEffort
      : current.textGenerationEffort;
  if (!nextEffort) return patch;
  if (!nextModelID) return { ...patch, textGenerationEffort: null } as P;

  const catalog = await engine.codexModels();
  if (catalog.state !== "ready") {
    return { ...patch, textGenerationEffort: null } as P;
  }
  const option = catalog.models.find((m) => m.id === nextModelID);
  if (!option || !option.efforts.includes(nextEffort)) {
    return { ...patch, textGenerationEffort: null } as P;
  }
  return patch;
}

type SettingsPatch = Parameters<Engine["setSettings"]>[0];

const textGenerationWriteChains = new WeakMap<Engine, Promise<void>>();

function needsTextGenerationValidation(patch: SettingsPatch): boolean {
  return (
    patch.textGeneration !== undefined ||
    patch.textGenerationModelID !== undefined ||
    patch.textGenerationEffort !== undefined
  );
}

/**
 * Apply a settings patch after validating its effective text-generation
 * model/effort pair. Text-generation writes are serialized per engine so two
 * concurrent IPC/local-control patches cannot validate against different
 * intermediate states and persist a pair the picker would not offer.
 */
export function setSettingsWithValidatedTextGeneration(
  engine: Engine,
  patch: SettingsPatch,
): Promise<void> {
  if (!needsTextGenerationValidation(patch)) {
    engine.setSettings(patch);
    return Promise.resolve();
  }
  const prior = textGenerationWriteChains.get(engine) ?? Promise.resolve();
  const write = prior.then(async () => {
    engine.setSettings(await sanitizeTextGenerationSettingsPatch(engine, patch));
  });
  textGenerationWriteChains.set(
    engine,
    write.then(
      () => undefined,
      () => undefined,
    ),
  );
  return write;
}
