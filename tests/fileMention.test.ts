// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F05 @-mention + downloads: the frozen word-scan and FileIndex scoring
// port, the cached directory index (git → enumerate fallback, skip set,
// depth/cap bounds, 60s freshness and the refresh when it expires), and
// the downloads listing (15 newest, hidden/dir skipped, id→path
// resolution by generation).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compileMentionIndex,
  containsBytes,
  fileMentionDesiredHeight,
  fileMentionMenuPosition,
  fileMentionRowLayout,
  fileMentionSuggestionPlacement,
  mentionBaseName,
  mentionParentDirectory,
  mentionQueryAt,
  middleTruncateText,
  scoreMentionIndex,
  scoreMentionPaths,
} from "../src/shared/fileMention";
import { FileIndexService } from "../src/main/fileIndex";
import { DownloadsService } from "../src/main/downloadsService";

const dirs: string[] = [];
function root(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-fm-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const touch = (dir: string, rel: string, body = "x"): string => {
  const p = join(dir, ...rel.split("/"));
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  return p;
};

describe("mentionQueryAt (frozen word scan)", () => {
  it("the whitespace-bounded word under the caret opens with @", () => {
    expect(mentionQueryAt("hello @src/ma", 13)).toEqual({ start: 6, query: "src/ma" });
    expect(mentionQueryAt("@abc", 4)).toEqual({ start: 0, query: "abc" });
    expect(mentionQueryAt("a @b", 4)).toEqual({ start: 2, query: "b" });
  });
  it("no @, a bare caret edge, or a different word yields nothing", () => {
    expect(mentionQueryAt("hello", 5)).toBeNull();
    expect(mentionQueryAt("hello", 0)).toBeNull();
    // The word under the caret is "a@b": it doesn't start with '@'.
    expect(mentionQueryAt("a@b", 3)).toBeNull();
    expect(mentionQueryAt("x y@z", 5)).toBeNull();
    // caret inside the word still scans back to the @.
    expect(mentionQueryAt("@foo bar", 4)).toEqual({ start: 0, query: "foo" });
  });
  it("tab and LF bound the word exactly like space", () => {
    expect(mentionQueryAt("a\t@f", 4)).toEqual({ start: 2, query: "f" });
    expect(mentionQueryAt("a\n@f", 4)).toEqual({ start: 2, query: "f" });
  });
});

describe("scoreMentionPaths (frozen FileIndex.search)", () => {
  const paths = [
    "src/main/engine.ts",
    "src/main/store.ts",
    "src/renderer/app.tsx",
    "docs/engine-notes.md",
    "README.md",
    "x/engine.ts",
  ];

  it("an empty query returns the first `limit` paths verbatim", () => {
    expect(scoreMentionPaths(paths, "", 3)).toEqual(paths.slice(0, 3));
  });

  it("exact-name beats prefix beats contains beats path beats subsequence", () => {
    const r = scoreMentionPaths(paths, "engine");
    // "engine.ts" exact-name hits (1000): x/engine.ts and src/main/engine.ts
    // rank first; shorter path wins the length-penalty tie-break.
    expect(r[0]).toBe("x/engine.ts");
    expect(r[1]).toBe("src/main/engine.ts");
    // "engine-notes.md" is a name-prefix (800); README.md doesn't match.
    expect(r).toContain("docs/engine-notes.md");
    expect(r).not.toContain("README.md");
  });

  it("path-contains (400) still beats a subsequence-only match (100)", () => {
    const r = scoreMentionPaths(["z/aaa-srore", "src/main/store.ts"], "srore", 8);
    // "aaa-srore" contains needle → 600; store.ts matches only as
    // subsequence (s-t-o-r-e vs s-r-o-r-e? srore IS in "store" letters:
    // s,r,o,r,e — 's' ok, 'r' ok, 'o' ok, second 'r' ok, 'e' ok → 100).
    expect(r[0]).toBe("z/aaa-srore");
    expect(r).toContain("src/main/store.ts");
  });

  it("limit keeps the best-N insertion order, never more", () => {
    const many = Array.from({ length: 40 }, (_, i) => `d${i}/note.md`);
    expect(scoreMentionPaths(many, "note", 8)).toHaveLength(8);
  });

  it("compiled MentionIndex matches scoreMentionPaths across ASCII, non-ASCII, and 60k synthetic paths", () => {
    const mixed = [
      "src/Main/Engine.TS",
      "src/文档/笔记.md",
      "src/文档/设计-笔记.md",
      "src/main/store.ts",
      "README.md",
    ];
    for (const q of ["", "engine.ts", "srore", "笔记", "文记", "zz-missing"]) {
      const idx = compileMentionIndex(mixed);
      expect(scoreMentionIndex(idx, q, 8)).toEqual(
        scoreMentionPaths(mixed, q, 8),
      );
    }

    // 60k cap (frozen FileIndex GIT_CAP) synthetic replay
    const sixtyK = Array.from(
      { length: 60_000 },
      (_, i) => `packages/mod-${Math.floor(i / 100)}/src/file-${i}.ts`,
    );
    sixtyK[42_123] = "packages/core/src/targetNeedle.ts";
    const compiled = compileMentionIndex(sixtyK);
    expect(scoreMentionIndex(compiled, "targetneedle.ts", 8)[0]).toBe(
      "packages/core/src/targetNeedle.ts",
    );
    expect(scoreMentionIndex(compiled, "tndle", 8)).toContain(
      "packages/core/src/targetNeedle.ts",
    );
    expect(scoreMentionPaths(sixtyK, "targetneedle", 8)[0]).toBe(
      "packages/core/src/targetNeedle.ts",
    );
  });
});

describe("containsBytes (frozen String.containsBytes)", () => {
  it("matches ASCII and UTF-8 byte sequences accurately", () => {
    expect(containsBytes("src/main/engine.ts", "")).toBe(true);
    expect(containsBytes("src/main/engine.ts", "engine")).toBe(true);
    expect(containsBytes("src/main/engine.ts", "xyz")).toBe(false);
    expect(containsBytes("short", "much-longer-needle")).toBe(false);
    expect(containsBytes("src/文档/笔记.md", "笔记")).toBe(true);
    expect(containsBytes("src/文档/笔记.md", "不存在")).toBe(false);
  });
});

describe("FileIndexService (frozen listing + cache)", () => {
  it("a git repo uses the injected ls-files and skips enumerate", async () => {
    const dir = root();
    touch(dir, "notlisted.txt");
    const svc = new FileIndexService({
      isRepo: async () => true,
      gitFiles: async () => ["src/a.ts", "src/b.ts"],
    });
    expect(await svc.list(dir)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("a non-repo enumerates with the frozen skip set and hidden rule", async () => {
    const dir = root();
    touch(dir, "keep/a.ts");
    touch(dir, "keep/b.md");
    touch(dir, "node_modules/pkg/i.js");
    touch(dir, "dist/out.js");
    touch(dir, ".hidden/secret.ts");
    touch(dir, ".dotfile.ts");
    const svc = new FileIndexService({
      isRepo: async () => false,
      gitFiles: async () => [],
    });
    const got = await svc.list(dir);
    expect(got.sort()).toEqual(["keep/a.ts", "keep/b.md"]);
  });

  it("a repo with an empty listing falls back to enumerate", async () => {
    const dir = root();
    touch(dir, "only/file.txt");
    const svc = new FileIndexService({
      isRepo: async () => true,
      gitFiles: async () => [],
    });
    expect(await svc.list(dir)).toEqual(["only/file.txt"]);
  });

  it("git failure degrades to enumerate, never throws", async () => {
    const dir = root();
    touch(dir, "x.ts");
    const svc = new FileIndexService({
      isRepo: async () => {
        throw new Error("git gone");
      },
      gitFiles: async () => [],
    });
    expect(await svc.list(dir)).toEqual(["x.ts"]);
  });

  it("the cache serves a fresh listing for 60s then rebuilds", async () => {
    const dir = root();
    let now = 1_000_000;
    let calls = 0;
    const svc = new FileIndexService({
      isRepo: async () => true,
      gitFiles: async () => {
        calls += 1;
        return [`f${calls}.ts`];
      },
      now: () => now,
    });
    expect(await svc.list(dir)).toEqual(["f1.ts"]);
    expect(await svc.list(dir)).toEqual(["f1.ts"]); // cached
    now += 61_000;
    expect(await svc.list(dir)).toEqual(["f2.ts"]); // rebuilt
    expect(calls).toBe(2);
  });

  it("a file created after the first listing joins once the index is stale", async () => {
    const dir = root();
    touch(dir, "src/old.ts");
    let now = 1_000_000;
    const svc = new FileIndexService({
      isRepo: async () => true,
      // `ls-files --others` reports working-tree files; enumerate reads
      // the same shape, so this doubles as the real-filesystem path.
      gitFiles: async (d) => FileIndexService.enumerate(d),
      now: () => now,
    });
    expect(await svc.list(dir)).toEqual(["src/old.ts"]);
    touch(dir, "src/new-file.ts");
    // The frozen trigger is age, not the change itself: inside the 60s
    // window the first listing is still served.
    expect(await svc.list(dir)).toEqual(["src/old.ts"]);
    now += 61_000;
    expect((await svc.list(dir)).sort()).toEqual([
      "src/new-file.ts",
      "src/old.ts",
    ]);
  });

  it("a deleted file leaves the index on the same refresh", async () => {
    const dir = root();
    touch(dir, "keep/stay.ts");
    const gone = touch(dir, "keep/gone.ts");
    let now = 1_000_000;
    const svc = new FileIndexService({
      isRepo: async () => false,
      gitFiles: async () => [],
      now: () => now,
    });
    expect((await svc.list(dir)).sort()).toEqual(["keep/gone.ts", "keep/stay.ts"]);
    rmSync(gone);
    expect((await svc.list(dir)).sort()).toEqual(["keep/gone.ts", "keep/stay.ts"]);
    now += 61_000;
    expect(await svc.list(dir)).toEqual(["keep/stay.ts"]);
  });

  it("an injected freshness window shortens the same trigger", async () => {
    const dir = root();
    let now = 1_000_000;
    let calls = 0;
    const svc = new FileIndexService({
      isRepo: async () => true,
      gitFiles: async () => {
        calls += 1;
        return [`v${calls}.ts`];
      },
      now: () => now,
      freshMs: 200,
    });
    expect(await svc.list(dir)).toEqual(["v1.ts"]);
    now += 150;
    expect(await svc.list(dir)).toEqual(["v1.ts"]); // still inside the window
    now += 100; // 250 > 200: the same expiry check rebuilds
    expect(await svc.list(dir)).toEqual(["v2.ts"]);
    expect(calls).toBe(2);
  });

  it("the index keeps at most two directories (frozen RecentCache limit)", async () => {
    const calls2 = { n: 0 };
    const svc = new FileIndexService({
      isRepo: async () => true,
      gitFiles: async (d) => {
        calls2.n += 1;
        return [`${d}/v${calls2.n}`];
      },
      now: () => Date.now(),
    });
    const a = root(), b = root(), c = root();
    await svc.list(a); // v1
    await svc.list(b); // v2
    await svc.list(c); // v3 — a evicted
    // b and c are still cached → their original listings, no new calls.
    expect(await svc.list(b)).toEqual([`${b}/v2`]);
    expect(await svc.list(c)).toEqual([`${c}/v3`]);
    expect(calls2.n).toBe(3);
    // a was evicted → list() rebuilds it.
    expect(await svc.list(a)).toEqual([`${a}/v4`]);
    expect(calls2.n).toBe(4);
  });

  it("search() reuses the cached compiled index across queries and refreshes after expiry", async () => {
    const dir = root();
    let now = 1_000_000;
    let builds = 0;
    const svc = new FileIndexService({
      isRepo: async () => true,
      gitFiles: async () => {
        builds += 1;
        return builds === 1
          ? ["src/alpha.ts", "src/beta.ts"]
          : ["src/alpha.ts", "src/gamma.ts"];
      },
      now: () => now,
    });
    expect(await svc.search(dir, "alp")).toEqual(["src/alpha.ts"]);
    expect(await svc.search(dir, "bt")).toEqual(["src/beta.ts"]);
    expect(builds).toBe(1);
    now += 61_000;
    expect(await svc.search(dir, "gamma")).toEqual(["src/gamma.ts"]);
    expect(await svc.search(dir, "beta")).toEqual([]);
    expect(builds).toBe(2);
  });
});

describe("DownloadsService (frozen RecentDownloads)", () => {
  it("lists the 15 newest files, hidden and directories skipped", async () => {
    const dir = root();
    for (let i = 0; i < 20; i++) {
      const p = touch(dir, `f${String(i).padStart(2, "0")}.txt`);
      const t = new Date(2026, 0, 1, 0, 0, i);
      utimesSync(p, t, t);
    }
    touch(dir, ".hidden.txt");
    mkdirSync(join(dir, "subfolder"));
    const svc = new DownloadsService(dir);
    const items = await svc.list();
    expect(items).toHaveLength(15);
    expect(items[0]!.name).toBe("f19.txt"); // newest first
    expect(items[14]!.name).toBe("f05.txt");
    expect(items.every((i) => !i.name.startsWith("."))).toBe(true);
    expect(items[0]!.isImage).toBe(false);
  });

  it("image extensions flag isImage; sizes report real bytes", async () => {
    const dir = root();
    const p = touch(dir, "pic.png", "1234567890");
    utimesSync(p, new Date(), new Date());
    const svc = new DownloadsService(dir);
    const [item] = await svc.list();
    expect(item!.isImage).toBe(true);
    expect(item!.size).toBe(10);
  });

  it("resolve returns the listed path for a live id, null otherwise", async () => {
    const dir = root();
    touch(dir, "a.txt");
    const svc = new DownloadsService(dir);
    const items = await svc.list();
    expect(svc.resolve(items[0]!.id)).toBe(join(dir, "a.txt"));
    expect(svc.resolve("99:zz")).toBeNull();
    // A new listing replaces the generation: old ids no longer resolve.
    await svc.list();
    expect(svc.resolve(items[0]!.id)).toBeNull();
  });

  it("a missing directory lists nothing and resolves nothing", async () => {
    const svc = new DownloadsService(null);
    expect(await svc.list()).toEqual([]);
    expect(svc.dir()).toBeNull();
  });
});

describe("P2-66 mention popup readability and placement", () => {
  it("shows only the parent folder and basename from POSIX mention paths", () => {
    expect(mentionParentDirectory("src/main/store.ts")).toBe("src/main");
    expect(mentionParentDirectory("packages/core/deep/file name.tsx")).toBe(
      "packages/core/deep",
    );
    expect(mentionParentDirectory("README.md")).toBe("");
    expect(mentionParentDirectory("src/folder/")).toBe("src");
    expect(mentionBaseName("src/main/store.ts")).toBe("store.ts");
    expect(mentionBaseName("src/folder/")).toBe("folder");
  });

  it("uses the frozen 450/300 width rule and 148px above/below threshold", () => {
    expect(
      fileMentionSuggestionPlacement({
        desiredHeight: 100,
        containerWidth: 390,
        spaceAbove: 180,
        spaceBelow: 300,
      }),
    ).toEqual({ width: 390, height: 100, opensAbove: true });
    expect(
      fileMentionSuggestionPlacement({
        desiredHeight: 100,
        containerWidth: 500,
        spaceAbove: 100,
        spaceBelow: 200,
      }),
    ).toEqual({ width: 450, height: 100, opensAbove: false });
    expect(
      fileMentionSuggestionPlacement({
        desiredHeight: 100,
        containerWidth: 250,
        spaceAbove: 160,
        spaceBelow: 0,
      }).width,
    ).toBe(300);
    expect(
      fileMentionSuggestionPlacement({
        desiredHeight: 300,
        containerWidth: 500,
        spaceAbove: 148,
        spaceBelow: 400,
      }),
    ).toMatchObject({ height: 148, opensAbove: true });
  });

  it("narrows result height in place when the above/below side is locked", () => {
    const anchor = { left: 100, top: 300, bottom: 320 };
    const viewport = { width: 900, height: 600 };
    const wide = fileMentionMenuPosition({
      anchor,
      viewport,
      itemCount: 8,
      containerWidth: 620,
      lockedOpensAbove: null,
    });
    const narrow = fileMentionMenuPosition({
      anchor,
      viewport,
      itemCount: 1,
      containerWidth: 620,
      lockedOpensAbove: wide.opensAbove,
    });
    expect(wide.opensAbove).toBe(true);
    expect(narrow.opensAbove).toBe(true);
    expect(narrow.left).toBe(wide.left);
    expect(narrow.width).toBe(450);
    expect(fileMentionDesiredHeight(1)).toBe(70);
    expect(fileMentionDesiredHeight(1, 27)).toBe(71);
    expect(narrow.height).toBe(70);
    expect(narrow.top).toBe(anchor.top - 4 - 70);
  });

  it("flips and clamps inside a small top-constrained viewport", () => {
    const pos = fileMentionMenuPosition({
      anchor: { left: 390, top: 45, bottom: 65 },
      viewport: { width: 400, height: 160 },
      itemCount: 8,
      containerWidth: 500,
      lockedOpensAbove: null,
    });
    expect(pos.opensAbove).toBe(false);
    expect(pos.width).toBe(384);
    expect(pos.height).toBe(83);
    expect(pos.left).toBe(8);
    expect(pos.top).toBe(69);
    expect(pos.top + pos.height).toBeLessThanOrEqual(160 - 8);
  });

  it("clamps a sticky-side frame after scroll moves the anchor", () => {
    const pos = fileMentionMenuPosition({
      anchor: { left: 120, top: 10, bottom: 30 },
      viewport: { width: 700, height: 500 },
      itemCount: 8,
      containerWidth: 620,
      lockedOpensAbove: true,
    });
    expect(pos.top).toBeGreaterThanOrEqual(8);
    expect(pos.top + pos.height).toBeLessThanOrEqual(500 - 8);
    expect(pos.left).toBe(120);
  });

  it("allocates the compressed row with the frozen spacing and 36% detail rule", () => {
    expect(fileMentionRowLayout(200, 80, 400, 12)).toEqual({
      fits: true,
      titleMaxWidth: 200,
      detailMaxWidth: 80,
    });
    expect(fileMentionRowLayout(300, 100, 250, 12)).toEqual({
      fits: false,
      titleMaxWidth: 153,
      detailMaxWidth: 85,
    });
    expect(fileMentionRowLayout(300, 40, 250, 12)).toEqual({
      fits: false,
      titleMaxWidth: 198,
      detailMaxWidth: 40,
    });
  });

  it("middle-truncates long names without splitting Unicode code points", () => {
    const measure = (value: string) => Array.from(value).length * 6;
    expect(middleTruncateText("abcdefghijklmnopqrst", 60, measure)).toBe(
      "abcde…qrst",
    );
    const unicode = middleTruncateText("ab😀cdxyz-long-name", 48, measure);
    expect(Array.from(unicode).length * 6).toBeLessThanOrEqual(48);
    expect(unicode).toContain("…");
    expect(unicode.startsWith("ab")).toBe(true);
    expect(middleTruncateText("short", 100, measure)).toBe("short");
  });
});
