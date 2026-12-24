// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// IME composition commit helpers translated from v3.5.1
// Tivano/App/Views/Composer/ComposerTextView.swift and
// Tivano/App/AppCommands.swift.

/** The text a send must use while an IME composition is still open: the
 *  field's live value wins over the store draft, which can lag the final
 *  committed words until compositionend. */
export function draftTextForSend(
  storedDraft: string,
  liveText: string | undefined,
  composing: boolean,
): string {
  return composing && liveText !== undefined ? liveText : storedDraft;
}

type ComposerDocument = {
  querySelector?: ((selector: string) => unknown) | undefined;
};

function selectorEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

/** AppCommands.commitPendingTextInActiveWindow's Windows counterpart: read
 *  the mounted composer field for the selected thread without making the
 *  app shell depend on Composer's React internals. */
export function liveComposerText(
  doc: ComposerDocument | undefined,
  threadId: string,
): string | undefined {
  const row = doc?.querySelector?.(`[data-composer-input="${selectorEscape(threadId)}"]`);
  return typeof (row as { value?: unknown } | null)?.value === "string"
    ? (row as { value: string }).value
    : undefined;
}
