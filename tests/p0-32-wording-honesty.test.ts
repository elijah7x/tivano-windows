// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-32 public wording honesty: copy ported from the frozen baseline must not
// promise Windows behavior that is not wired, and it must name the control
// path the Windows build actually implements.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TRANSLATED_LANGUAGES, translate } from "../src/renderer/i18n";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = (path: string): string => readFileSync(join(root, path), "utf8");

const rightClickSwitch =
  "Right-click the sub-agent button to switch sub-agents off or on per chat.";
const liveStepsUnwired =
  "Live steps are not wired in this build yet. The choice is saved, but floating panels keep their current layout.";
const autoMergeHonest =
  "Commits and pushes the team's changes, opens a pull/merge request, and attempts to merge it. Requires a configured remote and access. Not wired in this build yet.";

describe("P0-32 public wording honesty", () => {
  it("names the implemented per-chat sub-agent switch path", () => {
    const mark = src("src/renderer/components/HydraMark.tsx");
    const info = src("src/renderer/components/HydraInfo.tsx");

    expect(mark).toContain(`t("${rightClickSwitch}")`);
    expect(info).toContain(`"${rightClickSwitch}",`);
    expect(mark).not.toContain("Open the model picker in a chat to switch sub-agents off or on per chat.");
    expect(info).not.toContain("Open the model picker in a chat to switch sub-agents off or on for that chat.");
  });

  it("keeps unwired floating-panel and auto-merge modes explicit", () => {
    const section = src("src/renderer/components/HydraSection.tsx");

    expect(section).toContain(`t("${liveStepsUnwired}")`);
    expect(section).not.toContain("scrollable live timeline of tool calls");
    expect(section).toContain(`detail="${autoMergeHonest}"`);
    expect(section).not.toContain(
      'detail="Off: the team\'s changes stay in your working copy for you to handle. On: Tivano commits them, pushes to the remote, opens a pull or merge request and tries to merge it; needs a configured remote and access."',
    );
  });

  it("localizes the honest copy in every shipped translation", () => {
    for (const key of [rightClickSwitch, liveStepsUnwired, autoMergeHonest]) {
      for (const lang of TRANSLATED_LANGUAGES) {
        expect(translate(lang, key), `${lang}: ${key}`).not.toBe(key);
      }
    }
  });
});
