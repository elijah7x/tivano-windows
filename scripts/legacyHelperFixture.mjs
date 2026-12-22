// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Test fixture for pre-removal helper records. Production no longer creates
// plain helper threads, but stores written before P2-86 can still contain
// them; e2e checks seed that legacy shape directly while the app is closed.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function injectLegacyHelper(dataRoot, { parentId, title = "Helper", isInPanel = false }) {
  const storePath = join(dataRoot, "store.json");
  const doc = JSON.parse(readFileSync(storePath, "utf8"));
  const parent = doc.threads.find((t) => t.id === parentId);
  if (!parent) throw new Error(`legacy helper fixture parent missing: ${parentId}`);
  const now = Date.now();
  const helper = {
    id: randomUUID(),
    projectId: parent.projectId ?? null,
    title,
    createdAt: now,
    updatedAt: now,
    activityAt: now,
    messages: [],
    turn: null,
    sessionGrants: [],
    hasStartedTurn: false,
    runtimeMode: "fullAccess",
    hydraEnabled: true,
    parentThreadId: parentId,
    isInPanel,
  };
  doc.threads.push(helper);
  writeFileSync(storePath, JSON.stringify(doc, null, 2));
  return helper;
}
