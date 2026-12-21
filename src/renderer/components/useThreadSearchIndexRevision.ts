// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Search-index freshness notifications. Ported from Tivano v3.4.0 (tag v3.4.0):
//   Tivano/Services/Store/ThreadSearchIndex.swift
// The frozen views observe ThreadSearchIndex.didUpdateNotification; these
// components observe the main-process event carrying the same monotonic revision.

import { useEffect, useState } from "react";
import { api } from "../client";

export function useThreadSearchIndexRevision(): number {
  const [revision, setRevision] = useState(0);
  useEffect(
    () =>
      api().onEvent((event) => {
        if (event.type !== "thread-search-indexed") return;
        setRevision((current) => Math.max(current + 1, event.revision));
      }),
    [],
  );
  return revision;
}
