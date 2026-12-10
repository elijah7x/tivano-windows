// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F15 "Open in" menu items (frozen): the file manager, every editor
// actually installed, then Copy path. The items ask main for real data — a
// missing directory disables actions and a failed open surfaces the engine's
// error in place, like the frozen alert.

import { useEffect, useState } from "react";
import { api, callApi } from "../client";
import { useT } from "../locale";
import { translateError } from "../i18n";
import { PopoverDivider, PopoverItem, PopoverNote, PopoverSectionHeader } from "./ChromeControls";

interface EditorEntry {
  id: string;
  name: string;
}

/** Shared "Open in" menu items (file manager, discovered editors, Copy path)
 *  with in-place translated error surfacing. Reused inside ChatView's More
 *  controls overflow menu. */
export function OpenInItems(props: {
  threadId: string;
  hasDirectory: boolean;
  open: boolean;
  onClose: () => void;
  itemProps?: Record<string, string>;
}): React.JSX.Element {
  const t = useT();
  const [editors, setEditors] = useState<EditorEntry[]>([]);
  const [note, setNote] = useState<string | null>(null);

  // Editor discovery is cached per app launch (frozen); ask again on each
  // menu open so a fresh install mid-session still appears.
  useEffect(() => {
    if (!props.open) {
      setNote(null);
      return;
    }
    callApi("openin:editors", {})
      .then((r) => setEditors((r as { editors: EditorEntry[] }).editors))
      .catch(() => setEditors([]));
  }, [props.open]);

  const fileManager =
    api().platform === "win32" ? t("File Explorer") : t("Finder");

  const act = (fn: () => Promise<unknown>): void => {
    setNote(null);
    fn()
      .then(() => props.onClose())
      .catch((e) => setNote(translateError(t, e instanceof Error ? e.message : String(e))));
  };

  return (
    <>
      <PopoverSectionHeader className="openin-section" title={t("Open in")} />
      <PopoverItem
        role="menuitem"
        {...props.itemProps}
        disabled={!props.hasDirectory}
        title={fileManager}
        onClick={() => act(() => callApi("folder:reveal", { threadId: props.threadId }))}
      />
      {editors.map((ed) => (
        <PopoverItem
          key={ed.id}
          role="menuitem"
          {...props.itemProps}
          disabled={!props.hasDirectory}
          data-editor={ed.id}
          title={t(ed.name)}
          onClick={() =>
            act(() => callApi("openin:open", { threadId: props.threadId, editorId: ed.id }))
          }
        />
      ))}
      <PopoverDivider />
      <PopoverItem
        role="menuitem"
        {...props.itemProps}
        disabled={!props.hasDirectory}
        title={t("Copy path")}
        onClick={() => act(() => callApi("folder:copy", { threadId: props.threadId }))}
      />
      {note && <PopoverNote className="openin-note">{note}</PopoverNote>}
    </>
  );
}

