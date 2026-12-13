// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import { displayThreadTitle, UNTITLED_THREAD_TITLE } from "../src/renderer/threadTitle";
import { translate } from "../src/renderer/i18n";

describe("displayThreadTitle", () => {
  it("localizes only the stored untitled sentinel", () => {
    const zh = (key: string) => translate("zh-Hans", key);
    expect(displayThreadTitle(UNTITLED_THREAD_TITLE, zh)).toBe("新对话");
    expect(displayThreadTitle("New thread in my project", zh)).toBe("New thread in my project");
    expect(displayThreadTitle("Fix the Windows installer", zh)).toBe("Fix the Windows installer");
  });

  it("keeps the sentinel itself stable for storage and compatibility", () => {
    expect(UNTITLED_THREAD_TITLE).toBe("New thread");
  });
});
