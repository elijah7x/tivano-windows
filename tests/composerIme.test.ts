// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-101 v3.5.1 IME composition commit tests
// (ComposerTextView.commitPendingText + AppCommands.commitPendingTextInActiveWindow).

import { describe, expect, it } from "vitest";
import { draftTextForSend, liveComposerText } from "../src/renderer/composerIme";

describe("P2-101 IME composition commits", () => {
  it("uses the field's live text while composition is open, even when the draft lags", () => {
    expect(draftTextForSend("hello", "hello world", true)).toBe("hello world");
    expect(draftTextForSend("hello", undefined, true)).toBe("hello");
  });

  it("keeps the store draft once composition has ended", () => {
    expect(draftTextForSend("hello", "hello world", false)).toBe("hello");
  });

  it("reads the mounted composer field for the Queue message shortcut", () => {
    const doc = {
      querySelector(selector: string) {
        expect(selector).toBe('[data-composer-input="thread-1"]');
        return { value: "queued words" };
      },
    };
    expect(liveComposerText(doc, "thread-1")).toBe("queued words");
    expect(liveComposerText({ querySelector: () => null }, "thread-1")).toBeUndefined();
  });

  it("escapes quotes and backslashes in the composer selector", () => {
    let seen = "";
    liveComposerText({
      querySelector(selector: string) {
        seen = selector;
        return null;
      },
    }, 'a"b\\c');
    expect(seen).toBe('[data-composer-input="a\\"b\\\\c"]');
  });
});
