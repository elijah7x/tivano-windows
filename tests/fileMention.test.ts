// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-14.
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
  encodeThreadMentionToken,
  fileMentionLabels,
  fileMentionLastPathComponent,
  fileMentionSuggestionPlacement,
  fileMentionTokens,
  inlineFileMentionTokens,
  mentionQueryAt,
  parentDirectory,
  removingFileMentionToken,
  scoreMentionIndex,
  scoreMentionPaths,
  threadMentionTokens,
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

describe("fileMentionTokens (v3.4.0 FileMentions.swift)", () => {
  const resolver = (known: readonly string[]) => {
    const set = new Set(known);
    return (candidate: string) => (set.has(candidate) ? false : null);
  };

  it("requires a whitespace or text-start boundary before @", () => {
    const tokens = fileMentionTokens("mail a@src/no.ts but @src/yes.ts", resolver(["src/no.ts", "src/yes.ts"]));
    expect(tokens).toEqual([{ path: "src/yes.ts", start: 21, end: 32 }]);
  });

  it("resolves names containing quotes and backslashes literally, with no regex escaping", () => {
    const quoted = 'src/quote"file.ts';
    const backslashed = "src/back\\slash.ts";
    const text = `use @${quoted} and @${backslashed} now`;
    const tokens = fileMentionTokens(text, resolver([quoted, backslashed]));
    expect(tokens.map((token) => token.path)).toEqual([quoted, backslashed]);
    expect(tokens.map((token) => text.slice(token.start, token.end))).toEqual([`@${quoted}`, `@${backslashed}`]);
  });

  it("prefers the longest known path across spaces", () => {
    const short = "docs/release";
    const long = "docs/release notes final.md";
    const text = `open @${long} please`;
    const tokens = fileMentionTokens(text, resolver([short, long]));
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.path).toBe(long);
    expect(text.slice(tokens[0]!.start, tokens[0]!.end)).toBe(`@${long}`);
  });

  it("extends over at most six single spaces exactly like the frozen scanner", () => {
    const six = "a b c d e f g";
    const seven = "a b c d e f g h";
    const sixTokens = fileMentionTokens(`@${six}`, resolver([six]));
    expect(sixTokens.map((token) => token.path)).toEqual([six]);
    const sevenTokens = fileMentionTokens(`@${seven}`, resolver([seven]));
    expect(sevenTokens).toEqual([]);
  });

  it("uses Unicode White_Space boundaries, including NEL but not FEFF", () => {
    const tokens = fileMentionTokens("x\u0085@src/a.ts y\ufeff@src/no.ts", resolver(["src/a.ts", "src/no.ts"]));
    expect(tokens.map((token) => token.path)).toEqual(["src/a.ts"]);
  });

  it("reports UTF-16 ranges across astral characters", () => {
    const text = "😀 @src/a.ts";
    const tokens = fileMentionTokens(text, resolver(["src/a.ts"]));
    expect(tokens).toEqual([{ path: "src/a.ts", start: 3, end: 12 }]);
    expect(text.slice(3, 12)).toBe("@src/a.ts");
  });

  it("thread mention links win overlapping inline ranges", () => {
    const thread = "12345678-1234-1234-1234-123456789abc";
    const raw = `@[Chat](tivano://thread/${thread})`;
    const tokens = inlineFileMentionTokens(`${raw} @src/a.ts`, (candidate) => (candidate === "src/a.ts" ? false : null));
    expect(tokens.map((entry) => entry.token)).toEqual([
      { kind: "thread", threadId: thread, title: "Chat" },
      { kind: "file", path: "src/a.ts" },
    ]);
  });

  it("removing a token consumes one following space and collapses double spaces", () => {
    expect(removingFileMentionToken("@src/a.ts", "open @src/a.ts now")).toBe("open now");
    expect(removingFileMentionToken("@src/a.ts", "x@src/a.ts")).toBe("x@src/a.ts");
    expect(removingFileMentionToken("@src/a.ts", "open  @src/a.ts  now")).toBe("open now");
  });
});

describe("file mention labels", () => {
  it("duplicate basenames gain the nearest unique parent suffix", () => {
    const labels = fileMentionLabels([
      "a/one/index.ts",
      "b/two/index.ts",
      "x/one/index.ts",
      "solo.ts",
    ]);
    expect(labels["a/one/index.ts"]).toEqual({ name: "index.ts", detail: "a/one" });
    expect(labels["b/two/index.ts"]).toEqual({ name: "index.ts", detail: "two" });
    expect(labels["x/one/index.ts"]).toEqual({ name: "index.ts", detail: "x/one" });
    expect(labels["solo.ts"]).toEqual({ name: "solo.ts", detail: null });
  });

  it("parentDirectory reports the nearest containing component", () => {
    expect(parentDirectory("deep/nested/file.ts")).toBe("deep/nested");
    expect(parentDirectory("file.ts")).toBe("");
    expect(parentDirectory("deep/nested/")).toBe("deep");
  });

  it("lastPathComponent treats quotes and backslashes as file-name text", () => {
    expect(fileMentionLastPathComponent("src/quo\"te.ts")).toBe("quo\"te.ts");
    expect(fileMentionLastPathComponent("src/back\\slash.ts")).toBe("back\\slash.ts");
    expect(parentDirectory("src/back\\slash.ts")).toBe("src");
    expect(parentDirectory("quo\"te.ts")).toBe("");
  });
});

describe("thread token scanner and suggestion placement fidelity", () => {
  it("encoding collapses a CRLF newline pair to one space and protects brackets", () => {
    const id = "12345678-1234-1234-1234-123456789abc";
    expect(encodeThreadMentionToken(id, "A [bracket]\r\nnext")).toBe(
      `@[A (bracket) next](tivano://thread/${id})`,
    );
  });

  it("malformed nested brackets resume at an inner valid token", () => {
    const id = "12345678-1234-1234-1234-123456789abc";
    const valid = `@[Good](tivano://thread/${id})`;
    const tokens = threadMentionTokens(`@[broken ${valid} tail`);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ threadId: id, title: "Good" });
  });

  it("accepts uppercase hex UUIDs as lowercase ids and rejects malformed shapes", () => {
    const upper = "12345678-1234-ABCD-1234-123456789ABC";
    const valid = `@[Good](tivano://thread/${upper})`;
    expect(threadMentionTokens(valid)).toMatchObject([
      { threadId: upper.toLowerCase(), title: "Good", start: 0, end: valid.length },
    ]);
    expect(threadMentionTokens("@[Bad](tivano://thread/not-a-uuid)")).toEqual([]);
  });

  it("width, height and side follow the frozen 450/300/148/70 constants", () => {
    expect(fileMentionSuggestionPlacement({
      desiredHeight: 300,
      containerWidth: 240,
      spaceAbove: 150,
      spaceBelow: 400,
    })).toEqual({ width: 300, height: 150, opensAbove: true });
    expect(fileMentionSuggestionPlacement({
      desiredHeight: 300,
      containerWidth: 500,
      spaceAbove: 100,
      spaceBelow: 120,
    })).toEqual({ width: 450, height: 120, opensAbove: false });
    expect(fileMentionSuggestionPlacement({
      desiredHeight: 300,
      containerWidth: 500,
    })).toEqual({ width: 450, height: 300, opensAbove: true });
  });
});
