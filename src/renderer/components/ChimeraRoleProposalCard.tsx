// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-48 adaptive-role analysis proposal card. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Chat/ChimeraRoleProposalCard.swift
//   Tivano/App/Views/Common/ChimeraPickPicker.swift
// SwiftUI's model-choice popover is translated to the shared Windows themed
// select; applying still goes through main so the card can never write
// settings directly.

import { useEffect, useMemo, useState } from "react";
import {
  chimeraBuiltin,
  parseChimeraRoleProposal,
  type ChimeraPick,
  type ChimeraRoleProposalItem,
} from "../../shared/chimera";
import { callApi } from "../client";
import { useT } from "../locale";
import { ChromeButton, ChromeSelect, ChromeSwitch } from "./ChromeControls";
import type { AdaptiveCatalogProvider } from "./HydraAdaptiveRoles";
import { ChimeraMarkSvg } from "./HydraMark";

interface CatalogView {
  providers: AdaptiveCatalogProvider[];
}

function pickValue(pick: ChimeraPick | undefined): string {
  if (!pick?.provider) return "";
  return JSON.stringify({
    provider: pick.provider,
    ...(pick.model ? { model: pick.model } : {}),
    ...(pick.effort ? { effort: pick.effort } : {}),
  });
}

function parsePickValue(value: string): ChimeraPick | undefined {
  if (!value) return undefined;
  try {
    const decoded = JSON.parse(value) as ChimeraPick;
    return decoded.provider ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function modelLabel(provider: AdaptiveCatalogProvider, modelId: string | undefined): string {
  if (!modelId) return "Default model";
  return provider.models.find((m) => m.id === modelId)?.name ?? modelId;
}

function ProposalPickSelect(props: {
  providers: AdaptiveCatalogProvider[];
  pick: ChimeraPick | undefined;
  onChange: (pick: ChimeraPick | undefined) => void;
  label: string;
}): React.JSX.Element {
  const t = useT();
  const currentValue = pickValue(props.pick);
  const values = new Set<string>([""]);
  const options: React.JSX.Element[] = [
    <option key="follow" value="">{t("Follow the lead")}</option>,
  ];
  for (const provider of props.providers.filter((p) => p.ready)) {
    const providerOnly = pickValue({ provider: provider.id });
    values.add(providerOnly);
    options.push(
      <option key={provider.id} value={providerOnly}>
        {`${provider.label} · ${t("Default model")}`}
      </option>,
    );
    for (const model of provider.models) {
      const base = pickValue({ provider: provider.id, model: model.id });
      values.add(base);
      options.push(
        <option key={`${provider.id}:${model.id}`} value={base}>
          {`${provider.label} · ${model.name}`}
        </option>,
      );
      for (const effort of model.efforts) {
        const value = pickValue({ provider: provider.id, model: model.id, effort });
        values.add(value);
        options.push(
          <option key={`${provider.id}:${model.id}:${effort}`} value={value}>
            {`${provider.label} · ${model.name} · ${effort}`}
          </option>,
        );
      }
    }
  }
  if (props.pick?.provider && !values.has(currentValue)) {
    const provider = props.providers.find((p) => p.id === props.pick?.provider);
    const title = provider
      ? `${provider.label} · ${modelLabel(provider, props.pick.model)}`
      : props.pick.provider;
    options.push(
      <option key="saved" value={currentValue}>
        {t("%@ (unavailable)", props.pick.effort ? `${title} · ${props.pick.effort}` : title)}
      </option>,
    );
  }
  return (
    <ChromeSelect
      className="chimera-proposal-pick"
      aria-label={props.label}
      value={currentValue}
      onChange={(e) => props.onChange(parsePickValue(e.target.value))}
    >
      {options}
    </ChromeSelect>
  );
}

export function ChimeraRoleProposalCard(props: {
  json: string;
  isStreaming?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const parsed = useMemo(() => parseChimeraRoleProposal(props.json), [props.json]);
  const [items, setItems] = useState<ChimeraRoleProposalItem[]>([]);
  const [syncedJSON, setSyncedJSON] = useState("");
  const [providers, setProviders] = useState<AdaptiveCatalogProvider[]>([]);
  const [hasApplied, setHasApplied] = useState(false);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    let live = true;
    void callApi("hydra:catalog", {})
      .then((catalog) => {
        if (live) setProviders((catalog as CatalogView).providers ?? []);
      })
      .catch(() => {
        if (live) setProviders([]);
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (props.json === syncedJSON || !parsed) return;
    setItems(parsed.items);
    setSyncedJSON(props.json);
  }, [props.json, syncedJSON, parsed]);

  const displayItems = items.length > 0 ? items : (parsed?.items ?? []);
  const enabledCount = displayItems.filter((item) => item.enabled && item.isApplicable).length;
  const rejectedCount = parsed?.rejectedCount ?? 0;
  const updateItem = (id: string, patch: Partial<ChimeraRoleProposalItem>): void => {
    const base = items.length > 0 ? items : (parsed?.items ?? []);
    setSyncedJSON(props.json);
    setItems(base.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    setHasApplied(false);
  };

  if (props.isStreaming && displayItems.length === 0) {
    return (
      <div className="chimera-proposal-card chimera-proposal-preparing">
        <span className="chimera-mark" aria-hidden="true"><ChimeraMarkSvg /></span>
        <span>{t("Preparing role recommendations…")}</span>
      </div>
    );
  }
  if (!parsed || displayItems.length === 0) {
    return <pre className="chimera-proposal-raw">{props.json}</pre>;
  }

  const apply = (): void => {
    if (applying || enabledCount === 0) return;
    setApplying(true);
    void callApi("chimera:apply-role-proposal", { items: displayItems })
      .then((result) => {
        if ((result as { applied?: number }).applied !== 0) setHasApplied(true);
      })
      .catch(() => {})
      .finally(() => setApplying(false));
  };

  return (
    <div className="chimera-proposal-card" data-testid="chimera-role-proposal-card">
      <div className="chimera-proposal-head">
        <span className="chimera-mark" aria-hidden="true"><ChimeraMarkSvg /></span>
        <strong>{t("Recommended role setup")}</strong>
        <span className="hydra-flex-spacer" />
        <span className="chimera-proposal-count">{t("Selected %lld", String(enabledCount))}</span>
      </div>
      <div className="chimera-proposal-list">
        {displayItems.map((item) => {
          const builtin = item.builtin ? chimeraBuiltin(item.builtin) : undefined;
          const title = builtin ? t(builtin.title) : item.name;
          const origin = builtin ? (builtin.isDefaultCore ? t("Core") : t("Role library")) : t("Custom role");
          const promptPreview = !builtin ? item.prompt.replace(/\n+/g, " ").trim() : "";
          return (
            <div className={`chimera-proposal-row${item.enabled ? "" : " off"}`} key={item.id}>
              <div className="chimera-proposal-copy">
                <div className="chimera-proposal-title-line">
                  <strong>{title}</strong>
                  <span>{origin}</span>
                </div>
                {item.reason?.trim() && <p>{item.reason}</p>}
                {promptPreview && <small>{promptPreview}</small>}
              </div>
              <div className="chimera-proposal-controls">
                <ProposalPickSelect
                  providers={providers}
                  pick={item.pick}
                  label={`${title} — ${t("Model")}`}
                  onChange={(pick) => updateItem(item.id, { pick })}
                />
                <ChromeSwitch
                  aria-label={title}
                  checked={item.enabled}
                  onChange={(enabled) => updateItem(item.id, { enabled })}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="chimera-proposal-footer">
        <p>
          {hasApplied ? t("Updated your adaptive roles") : t("Adjust models or switches before applying")}
          {rejectedCount > 0 ? ` · ${t("%lld invalid role entry skipped", String(rejectedCount))}` : ""}
        </p>
        <span className="hydra-flex-spacer" />
        {hasApplied && props.onOpenSettings && (
          <ChromeButton size="compact" onClick={props.onOpenSettings}>{t("Open Settings")}</ChromeButton>
        )}
        <ChromeButton prominent size="compact" disabled={enabledCount === 0 || applying} onClick={apply}>
          {hasApplied ? `✓ ${t("Applied")}` : t("Apply role setup (%lld)", String(enabledCount))}
        </ChromeButton>
      </div>
    </div>
  );
}
