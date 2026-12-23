// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89: Tivano Code endpoint/model contracts. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/TivanoCode/BYOKCatalog.swift
//   Tivano/Services/Providers/TivanoCode/WireTransport.swift
// These DTOs cross preload only in redacted form. `encryptedKey` is main-only
// state and is deliberately absent from the public endpoint shape.

export const TIVANO_CODE_PROTOCOLS = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
] as const;
export type TivanoCodeWireProtocol = (typeof TIVANO_CODE_PROTOCOLS)[number];

export type TivanoCodeAuthKind = "dpapi" | "env" | "none";

export interface TivanoCodeModelSpec {
  id: string;
  name: string;
  detail?: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision?: boolean;
  reasoningEfforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  isCustom?: boolean;
}

export interface TivanoCodeEndpoint {
  id: string;
  name: string;
  baseURL: string;
  wireProtocol: TivanoCodeWireProtocol;
  auth: { kind: TivanoCodeAuthKind; variable?: string };
  /** Main-owned DPAPI payload. Never serialized through IPC. */
  encryptedKey?: string;
  models: TivanoCodeModelSpec[];
  isEnabled: boolean;
  autoDiscoverModels: boolean;
  presetKind?: string;
  extraHeaders?: Record<string, string>;
}

export interface TivanoCodeEndpointPublic {
  id: string;
  name: string;
  baseURL: string;
  wireProtocol: TivanoCodeWireProtocol;
  auth: { kind: TivanoCodeAuthKind; variable?: string };
  keyConfigured: boolean;
  models: TivanoCodeModelSpec[];
  isEnabled: boolean;
  autoDiscoverModels: boolean;
  presetKind?: string;
  extraHeaders?: Record<string, string>;
}

export interface TivanoCodeState {
  endpoints: TivanoCodeEndpointPublic[];
  /** Redacted starter templates; users may add one even when its preset id
   *  already exists (the store assigns a unique durable endpoint id). */
  templates: TivanoCodeEndpointPublic[];
  readyEndpoints: number;
  modelCount: number;
  encryptionAvailable: boolean;
}

export function publicTivanoCodeEndpoint(endpoint: TivanoCodeEndpoint): TivanoCodeEndpointPublic {
  const { encryptedKey: _encryptedKey, ...rest } = endpoint;
  return {
    ...rest,
    keyConfigured:
      endpoint.auth.kind === "none" ||
      endpoint.auth.kind === "env" ||
      (typeof encryptedKeyPresent(endpoint) === "boolean" && encryptedKeyPresent(endpoint)),
  };
}

function encryptedKeyPresent(endpoint: TivanoCodeEndpoint): boolean {
  return typeof endpoint.encryptedKey === "string" && endpoint.encryptedKey.length > 0;
}

export function cloneTivanoCodeEndpoint(endpoint: TivanoCodeEndpoint): TivanoCodeEndpoint {
  return {
    ...endpoint,
    auth: { ...endpoint.auth },
    models: endpoint.models.map((model) => {
      const copy = { ...model };
      if (model.reasoningEfforts) copy.reasoningEfforts = [...model.reasoningEfforts];
      return copy;
    }),
    ...(endpoint.extraHeaders ? { extraHeaders: { ...endpoint.extraHeaders } } : {}),
  };
}

export function tivanoCodeFullModelId(endpointId: string, modelId: string): string {
  return `${endpointId}/${modelId}`;
}

export function splitTivanoCodeModelId(value: string): { endpointId: string; modelId: string } | null {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { endpointId: value.slice(0, slash), modelId: value.slice(slash + 1) };
}