// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89: main-owned Tivano Code endpoint and key persistence. Ported from
// Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/TivanoCode/BYOKCatalog.swift
//   Tivano/App/Views/Settings/TivanoCodeSettingsSection.swift
// macOS Keychain accounts are represented by Windows DPAPI encrypted blobs
// (Electron safeStorage) inside this app-private store. Keys are never written
// in plaintext, included in logs, or exposed through IPC.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  cloneTivanoCodeEndpoint,
  publicTivanoCodeEndpoint,
  type TivanoCodeEndpoint,
  type TivanoCodeEndpointPublic,
  type TivanoCodeState,
} from "../shared/tivanoCode";
import { defaultTivanoCodeEndpoints, normalizeTivanoCodeBaseURL, tivanoCodeEndpointTemplates } from "./tivanoCodeCatalog";

export interface TivanoCodeProtector {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface TivanoCodeDiskState {
  version: 1;
  endpoints: TivanoCodeEndpoint[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function validModel(raw: unknown): import("../shared/tivanoCode").TivanoCodeModelSpec | null {
  if (!isRecord(raw)) return null;
  const id = cleanText(raw.id, 200);
  if (!id) return null;
  const contextWindow = Number.isFinite(raw.contextWindow) ? Math.max(1, Math.min(4_000_000, Math.floor(raw.contextWindow as number))) : 128_000;
  const maxOutputTokens = Number.isFinite(raw.maxOutputTokens) ? Math.max(1, Math.min(1_000_000, Math.floor(raw.maxOutputTokens as number))) : 16_384;
  return {
    id,
    name: cleanText(raw.name, 200) || id,
    ...(typeof raw.detail === "string" && raw.detail.trim() ? { detail: raw.detail.slice(0, 500) } : {}),
    contextWindow,
    maxOutputTokens,
    ...(raw.supportsVision === true ? { supportsVision: true } : {}),
    ...(Array.isArray(raw.reasoningEfforts)
      ? { reasoningEfforts: raw.reasoningEfforts.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean).slice(0, 12) }
      : {}),
    ...(typeof raw.defaultEffort === "string" && raw.defaultEffort.trim() ? { defaultEffort: raw.defaultEffort.trim().slice(0, 40) } : {}),
    ...(raw.isDefault === true ? { isDefault: true } : {}),
    ...(raw.isCustom === true ? { isCustom: true } : {}),
  };
}

function validEndpoint(raw: unknown): TivanoCodeEndpoint | null {
  if (!isRecord(raw)) return null;
  const id = cleanText(raw.id, 120);
  if (!id || !/^[a-z0-9][a-z0-9._-]{0,119}$/iu.test(id)) return null;
  const protocol = raw.wireProtocol;
  if (protocol !== "openai-chat" && protocol !== "openai-responses" && protocol !== "anthropic-messages") return null;
  let baseURL = "";
  try {
    const rawBaseURL = typeof raw.baseURL === "string" ? raw.baseURL.trim() : "";
    // A disabled custom endpoint may be created before its URL is typed,
    // matching the frozen draft row. It cannot become ready until a valid
    // URL is saved because network construction rejects the empty value.
    baseURL = rawBaseURL ? normalizeTivanoCodeBaseURL(rawBaseURL) : "";
  } catch {
    return null;
  }
  const rawAuth = isRecord(raw.auth) ? raw.auth : {};
  const kind = rawAuth.kind === "env" || rawAuth.kind === "none" ? rawAuth.kind : "dpapi";
  const models = Array.isArray(raw.models) ? raw.models.map(validModel).filter((m): m is NonNullable<typeof m> => m !== null).slice(0, 128) : [];
  const extraHeaders: Record<string, string> = {};
  if (isRecord(raw.extraHeaders)) {
    for (const [key, value] of Object.entries(raw.extraHeaders)) {
      if (/^[A-Za-z0-9-]{1,80}$/.test(key) && typeof value === "string" && value.length <= 1000 && !/authorization|x-api-key/i.test(key))
        extraHeaders[key] = value;
    }
  }
  return {
    id,
    name: cleanText(raw.name, 120) || id,
    ...(typeof raw.presetKind === "string" && raw.presetKind.trim() ? { presetKind: raw.presetKind.trim().slice(0, 80) } : {}),
    baseURL,
    wireProtocol: protocol,
    auth: {
      kind,
      ...(kind === "env" && typeof rawAuth.variable === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,120}$/.test(rawAuth.variable)
        ? { variable: rawAuth.variable }
        : {}),
    },
    ...(typeof raw.encryptedKey === "string" && raw.encryptedKey.length <= 32_000 ? { encryptedKey: raw.encryptedKey } : {}),
    models,
    isEnabled: raw.isEnabled === true,
    autoDiscoverModels: raw.autoDiscoverModels !== false,
    ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
  };
}

/** Durable endpoint store. Reads tolerate malformed rows by dropping only
 *  those rows, then write back the sanitized complete state atomically. */
export class TivanoCodeStore {
  private endpoints: TivanoCodeEndpoint[] = [];
  private readonly file: string;

  constructor(
    dataRoot: string,
    private readonly protector: TivanoCodeProtector,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.file = join(dataRoot, "tivano-code", "endpoints.json");
    this.load();
  }

  private load(): void {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      parsed = null;
    }
    const rows = isRecord(parsed) && Array.isArray(parsed.endpoints) ? parsed.endpoints : [];
    const valid = rows.map(validEndpoint).filter((e): e is TivanoCodeEndpoint => e !== null);
    // First launch seeds the frozen built-in endpoints. Later launches never
    // resurrect a preset the user removed.
    this.endpoints = valid.length > 0 || isRecord(parsed) ? valid : defaultTivanoCodeEndpoints().map(cloneTivanoCodeEndpoint);
    if (!isRecord(parsed) || valid.length !== rows.length) this.persist();
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    const state: TivanoCodeDiskState = { version: 1, endpoints: this.endpoints };
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
  }

  list(): TivanoCodeEndpoint[] {
    return this.endpoints.map(cloneTivanoCodeEndpoint);
  }

  publicList(env: NodeJS.ProcessEnv = this.environment): TivanoCodeEndpointPublic[] {
    return this.endpoints.map((endpoint) => {
      const pub = publicTivanoCodeEndpoint(endpoint);
      if (endpoint.auth.kind === "env")
        pub.keyConfigured = !!endpoint.auth.variable && !!env[endpoint.auth.variable]?.trim();
      if (endpoint.auth.kind === "none") pub.keyConfigured = true;
      return pub;
    });
  }

  state(env: NodeJS.ProcessEnv = this.environment): TivanoCodeState {
    const endpoints = this.publicList(env);
    const enabled = endpoints.filter((endpoint) => endpoint.isEnabled);
    const ready = enabled.filter((endpoint) => endpoint.keyConfigured);
    return {
      endpoints,
      templates: tivanoCodeEndpointTemplates().map((template) => {
        const pub = publicTivanoCodeEndpoint(template);
        pub.keyConfigured = template.auth.kind === "none";
        return pub;
      }),
      readyEndpoints: ready.length,
      modelCount: enabled.reduce((count, endpoint) => count + endpoint.models.length, 0),
      encryptionAvailable: this.protector.isEncryptionAvailable(),
    };
  }

  get(id: string): TivanoCodeEndpoint | undefined {
    const found = this.endpoints.find((endpoint) => endpoint.id === id);
    return found ? cloneTivanoCodeEndpoint(found) : undefined;
  }

  upsert(endpoint: TivanoCodeEndpoint): TivanoCodeEndpoint {
    const valid = validEndpoint(endpoint);
    if (!valid) throw new Error("invalid Tivano Code endpoint");
    const index = this.endpoints.findIndex((row) => row.id === valid.id);
    if (index >= 0) {
      // IPC endpoint updates never carry encryptedKey; preserve the existing
      // secret unless the dedicated clear-key channel removed it.
      const existing = this.endpoints[index];
      if (!endpoint.encryptedKey && existing?.encryptedKey)
        valid.encryptedKey = existing.encryptedKey;
      this.endpoints[index] = valid;
    } else {
      this.endpoints.push(valid);
    }
    this.persist();
    return cloneTivanoCodeEndpoint(valid);
  }

  remove(id: string): boolean {
    const before = this.endpoints.length;
    this.endpoints = this.endpoints.filter((endpoint) => endpoint.id !== id);
    if (this.endpoints.length !== before) this.persist();
    return this.endpoints.length !== before;
  }

  setKey(id: string, key: string): void {
    const index = this.endpoints.findIndex((endpoint) => endpoint.id === id);
    if (index < 0) throw new Error("unknown Tivano Code endpoint");
    const trimmed = key.trim();
    if (!trimmed) throw new Error("API key is empty");
    if (trimmed.length > 4096 || /[\u0000-\u001f\u007f]/u.test(trimmed)) throw new Error("API key is invalid");
    if (!this.protector.isEncryptionAvailable()) throw new Error("Windows DPAPI encryption is unavailable");
    const row = this.endpoints[index];
    if (!row) throw new Error("unknown Tivano Code endpoint");
    row.encryptedKey = this.protector.encryptString(trimmed).toString("base64");
    this.persist();
  }

  clearKey(id: string): void {
    const index = this.endpoints.findIndex((endpoint) => endpoint.id === id);
    if (index < 0) return;
    const row = this.endpoints[index];
    if (!row) return;
    delete row.encryptedKey;
    this.persist();
  }

  /** Resolve a secret in main memory only. Environment variables are read by
   *  name; their values never enter renderer state or diagnostics. */
  resolveKey(endpoint: TivanoCodeEndpoint): string | null {
    if (endpoint.auth.kind === "none") return "";
    if (endpoint.auth.kind === "env")
      return endpoint.auth.variable ? this.environment[endpoint.auth.variable]?.trim() || null : null;
    if (!endpoint.encryptedKey) return null;
    try {
      return this.protector.decryptString(Buffer.from(endpoint.encryptedKey, "base64")).trim() || null;
    } catch {
      return null;
    }
  }

  endpointReady(endpoint: TivanoCodeEndpoint): boolean {
    if (!endpoint.isEnabled || !endpoint.baseURL) return false;
    if (endpoint.auth.kind === "none") return true;
    return this.resolveKey(endpoint) !== null;
  }
}