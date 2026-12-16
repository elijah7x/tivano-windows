// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Sandboxed bridge: the renderer sees only this typed API — no Node, no
// ipcRenderer, no filesystem handle, no shell. Unknown channels never leave
// the bridge; malformed payloads are rejected in main as well (defense in
// depth). webUtils only projects the path of an OS-dropped File so main can
// authorize that exact dropped folder.

import { contextBridge, ipcRenderer, webUtils } from "electron";
import { EVENT_CHANNEL, REQUEST_CHANNELS, type AppEvent, type RequestChannel } from "../shared/ipc";

const allowed = new Set<string>(REQUEST_CHANNELS);

const droppedFilePaths = new Set<string>();

function invoke(channel: RequestChannel, payload: unknown): Promise<unknown> {
  if (!allowed.has(channel)) return Promise.reject(new Error(`unknown channel: ${channel}`));
  // Directory-drop authorization is a capability, not merely a schema: main
  // may receive only strings this preload previously projected from real
  // OS-dropped File objects. A renderer cannot mint a fresh path payload.
  if (channel === "projects:open-dropped-directories") {
    const items = (payload as { items?: unknown } | null)?.items;
    if (
      !Array.isArray(items) ||
      items.some((item) => typeof item !== "string" || !droppedFilePaths.has(item))
    )
      return Promise.reject(new Error("dropped directory was not produced by an OS file drop"));
    // One-shot user gestures: a path minted by one OS drop cannot be replayed
    // later by renderer code. Dropping the same folder again projects it anew.
    for (const item of items) droppedFilePaths.delete(item as string);
  }
  return ipcRenderer.invoke(channel, payload ?? {});
}

function onEvent(listener: (event: AppEvent) => void): () => void {
  const wrapped = (_e: Electron.IpcRendererEvent, payload: AppEvent) => listener(payload);
  ipcRenderer.on(EVENT_CHANNEL, wrapped);
  return () => {
    ipcRenderer.removeListener(EVENT_CHANNEL, wrapped);
  };
}

// The host platform — needed so F27 chords map `mod` to the correct
// physical modifier (Cmd on macOS, Ctrl on Windows/Linux). A literal
// value, not a Node handle.
const initialSchemeArg = process.argv.find((arg) => arg.startsWith("--tivano-initial-scheme="));
const initialSchemeValue = initialSchemeArg?.slice("--tivano-initial-scheme=".length);
const initialScheme = initialSchemeValue === "light" || initialSchemeValue === "dark" ? initialSchemeValue : null;
function pathForFile(file: File): string {
  try {
    const path = webUtils.getPathForFile(file);
    if (path) droppedFilePaths.add(path);
    return path;
  } catch {
    return "";
  }
}

const api = { invoke, onEvent, pathForFile, platform: process.platform, initialScheme };
export type TivanoBridge = typeof api;

contextBridge.exposeInMainWorld("tivano", api);
