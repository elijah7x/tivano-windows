// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-26.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F13 commit-flow e2e (bounded): REAL synthetic repos bound as user
// grants → the Git panel's actions menu → CommitDialog → real
// `add -A`/`commit -F` → optional `push -u origin HEAD` against a LOCAL
// bare remote (no network, no credentials). Generation is proven through
// both the Codex fixture (Automatic) and the mock adapter; setting
// textGeneration to "off" honestly disables generation.
// Pull-request actions are gated honestly until the branch is pushed.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GIT = process.platform === "win32" ? "git" : "/usr/bin/git";
function git(cwd, args) {
  return execFileSync(GIT, args, {
    cwd,
    env: {
      ...(process.platform === "win32" ? process.env : { PATH: "/usr/bin:/bin" }),
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    encoding: "utf8",
  });
}

function mkRepo(tag, withRemote) {
  const dir = mkdtempSync(join(tmpdir(), `tivano-e2e-commit-${tag}-`));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "e2e@example.com"]);
  git(dir, ["config", "user.name", "e2e"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "init"]);
  let remote = null;
  if (withRemote) {
    remote = mkdtempSync(join(tmpdir(), "tivano-e2e-remote-"));
    git(remote, ["init", "--bare", "-b", "main"]);
    git(dir, ["remote", "add", "origin", remote]);
  }
  return { dir, remote };
}

export async function runGitCommitChecks({
  launch,
  instances,
  dataRoot,
  workspaceRoot,
  codexFixture,
  outDir,
  check,
  boundedClose,
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };

  const seedProject = (name, dir) => {
    const projId = randomUUID();
    const doc = JSON.parse(readFileSync(join(dataRoot, "store.json"), "utf8"));
    doc.projects.push({
      id: projId,
      name,
      createdAt: Date.now(),
      expanded: true,
      directory: realpathSync(dir),
    });
    writeFileSync(join(dataRoot, "store.json"), JSON.stringify(doc));
    const gdoc = JSON.parse(
      readFileSync(join(dataRoot, "workspace-grants.json"), "utf8"),
    );
    gdoc.userGrants[projId] = realpathSync(dir);
    writeFileSync(join(dataRoot, "workspace-grants.json"), JSON.stringify(gdoc));
    return projId;
  };

  const refreshGit = async (page, projId) => page.evaluate(
    (pid) => window.tivano.invoke("git:refresh", { projectId: pid }),
    projId,
  );

  const openGitPanel = async (page, projId) => {
    const threadId = await page.evaluate(
      (pid) => window.tivano.invoke("threads:create", { projectId: pid }),
      projId,
    );
    await page.evaluate(
      (tid) => window.tivano.invoke("threads:select", { id: tid }),
      threadId.id,
    );
    if ((await page.locator(".toolbox-pop .toolbox-changes-view").count()) === 0)
      await page.keyboard.press("Control+D");
    await page.locator(".toolbox-pop .toolbox-git").waitFor({ timeout: 10000 });
    const deadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < deadline) {
      const snap = await page.evaluate(
        (pid) => window.tivano.invoke("git:overview", { projectId: pid }),
        projId,
      );
      if (snap.kind === "ready" && snap.entries.length > 0) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    verify("Toolbox Git surface opened with a ready dirty snapshot", ready);
    return threadId;
  };

  // ---------- sA: Codex fixture — manual message + push-after -------------
  const { dir: repoA, remote: remoteA } = mkRepo("a", true);
  writeFileSync(join(repoA, "a.txt"), "one\nchanged\n");
  writeFileSync(join(repoA, "new.txt"), "fresh\n");
  const projA = seedProject("commit-a", repoA);

  const sA = await launch(
    {
      TIVANO_PROVIDER: "codex",
      TIVANO_CODEX_FIXTURE: codexFixture,
      TIVANO_CODEX_NODE: process.execPath,
      TIVANO_WORKSPACE_ROOT: workspaceRoot,
    },
    "s-cm-a",
  );
  instances.push(sA);
  const { app, proc, ledger } = sA;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await openGitPanel(page, projA);

  // Toolbox action buttons reflect live snapshot truth.
  verify(
    "Toolbox Git actions are visible",
    (await page.locator(".toolbox-git-btn[data-action]").count()) >= 3,
  );
  verify(
    "Commit… enabled with changes present",
    await page.locator('.toolbox-git-btn[data-action="commit"]').isEnabled(),
  );
  verify(
    "Push enabled on a named unpushed branch",
    await page.locator('.toolbox-git-btn[data-action="push"]').isEnabled(),
  );
  const prButton = page.locator('.toolbox-git-btn[data-action="pullRequest"]');
  verify("Create PR is disabled until the branch is pushed", await prButton.isDisabled());
  verify(
    "Create PR disabled state says why",
    (await prButton.getAttribute("title")) === "Push this branch first",
  );
  verify(
    "Open repository hidden for a non-URL (file-path) remote",
    (await page.locator(".toolbox-git-repo").count()) === 0,
  );

  // Commit… opens the sheet; with textGeneration=automatic (default), the
  // Codex fixture drafts a commit message through the real one-shot path.
  await page.locator('.toolbox-git-btn[data-action="commit"]').click();
  await page.locator(".toolbox-commit-box").waitFor({ timeout: 10000 });
  await page.waitForFunction(
    () => (document.querySelector(".commit-summary")?.textContent ?? "").includes("a.txt"),
    null,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => (document.querySelector(".commit-message")?.value ?? "").length > 0,
    null,
    { timeout: 15000 },
  );
  const codexDraft = await page.locator(".commit-message").inputValue();
  verify(
    "Codex fixture drafted a commit message in Automatic mode",
    codexDraft.includes("[m=fixture-model e=low]") &&
      codexDraft.includes("sb=readOnly"),
    codexDraft,
  );
  // Empty message keeps Commit disabled (frozen rule).
  await page.locator(".commit-message").fill("");
  verify(
    "Commit disabled while the message is empty",
    await page.locator(".toolbox-commit-box .primary").isDisabled(),
  );
  await page.locator(".toolbox-commit-box button", { hasText: "Cancel" }).click();
  await page.waitForFunction(
    () => document.querySelector(".toolbox-commit-box") === null,
    null,
    { timeout: 10000 },
  );

  // With textGeneration=off, the generate control disables honestly with the
  // hint pointing at Settings and leaves the message box empty.
  await page.evaluate(() => window.tivano.invoke("settings:set", { textGeneration: "off" }));
  await page.locator('.toolbox-git-btn[data-action="commit"]').click();
  await page.locator(".toolbox-commit-box").waitFor({ timeout: 10000 });
  await page.waitForFunction(
    () => (document.querySelector(".commit-summary")?.textContent ?? "").includes("a.txt"),
    null,
    { timeout: 15000 },
  );
  // The button is ALSO disabled while a generation request is in flight —
  // wait for the settled "off" state, told apart by its hint title.
  await page.waitForFunction(
    () =>
      document.querySelector(".commit-generate")?.disabled === true &&
      /text generation/i.test(
        document.querySelector(".commit-generate")?.getAttribute("title") ?? "",
      ),
    null,
    { timeout: 15000 },
  );
  verify(
    "generation unavailable when textGeneration is off — disabled honestly",
    await page.locator(".commit-generate").isDisabled(),
  );
  const genTitle = await page.locator(".commit-generate").getAttribute("title");
  verify(
    "unavailable state points at the text-generation setting",
    typeof genTitle === "string" && /text generation/i.test(genTitle),
    genTitle,
  );

  // Empty message keeps Commit disabled (frozen rule).
  verify(
    "Commit disabled while the message is still empty",
    await page.locator(".toolbox-commit-box .primary").isDisabled(),
  );
  await page.locator(".commit-message").fill("e2e: first commit");
  verify(
    "Commit enabled once a message exists",
    await page.locator(".toolbox-commit-box .primary").isEnabled(),
  );
  await page.locator(".commit-push input").check();
  await page.locator(".toolbox-commit-box .primary").click();
  await page.waitForFunction(
    () => document.querySelector(".toolbox-commit-box") === null,
    null,
    { timeout: 20000 },
  );

  const headA = git(repoA, ["rev-parse", "HEAD"]).trim();
  verify(
    "commit landed with the exact message",
    git(repoA, ["log", "-1", "--format=%s"]).trim() === "e2e: first commit",
  );
  verify(
    "push-after-committing reached the local bare remote",
    git(remoteA, ["rev-parse", "main"]).trim() === headA,
    headA,
  );
  verify(
    "working tree clean after add -A commit",
    git(repoA, ["status", "--short"]).trim() === "",
  );

  // Standalone Push: an up-to-date branch is explicitly disabled with its
  // reason; once a host-side commit makes the branch ahead, the same button
  // performs a real push to the local bare remote.
  const upToDatePush = page.locator('.toolbox-git-btn[data-action="push"]');
  await page.waitForFunction(
    () => document.querySelector('.toolbox-git-btn[data-action="push"]')?.disabled === true,
    null,
    { timeout: 10000 },
  ).catch(() => {});
  verify("up-to-date push is disabled honestly", await upToDatePush.isDisabled());
  verify(
    "up-to-date push disabled state says why",
    (await upToDatePush.getAttribute("title")) === "Nothing to push",
  );
  writeFileSync(join(repoA, "second.txt"), "second\n");
  git(repoA, ["add", "-A"]);
  git(repoA, ["commit", "-m", "second"]);
  await refreshGit(page, projA);
  await page.waitForFunction(
    () => document.querySelector('.toolbox-git-btn[data-action="push"]')?.disabled === false,
    null,
    { timeout: 10000 },
  );
  await page.locator('.toolbox-git-btn[data-action="push"]').click();
  await page.waitForFunction(
    () => document.querySelector(".toolbox-git-note.ok") !== null,
    null,
    { timeout: 20000 },
  );
  verify(
    "standalone push reports success and reaches the bare remote",
    git(remoteA, ["rev-parse", "main"]).trim() === git(repoA, ["rev-parse", "HEAD"]).trim(),
  );

  // Now break the remote: an unreachable https URL makes Open repository
  // appear (real URL) and, with another commit ahead, Push reports stderr.
  git(repoA, ["remote", "set-url", "origin", "https://127.0.0.1:1/unreachable.git"]);
  writeFileSync(join(repoA, "third.txt"), "third\n");
  git(repoA, ["add", "-A"]);
  git(repoA, ["commit", "-m", "third"]);
  await refreshGit(page, projA);
  {
    const deadline = Date.now() + 15000;
    let remoteUrl = null;
    while (Date.now() < deadline) {
      const snap = await page.evaluate(
        (pid) => window.tivano.invoke("git:overview", { projectId: pid }),
        projA,
      );
      if (snap.remoteUrl === "https://127.0.0.1:1/unreachable.git") {
        remoteUrl = snap.remoteUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    verify(
      "snapshot carries the new remote URL after refresh",
      remoteUrl === "https://127.0.0.1:1/unreachable.git",
      remoteUrl,
    );
  }
  verify(
    "Open repository appears for an http(s) remote",
    (await page.locator(".toolbox-git-repo").count()) === 1,
  );
  await page.locator('.toolbox-git-btn[data-action="push"]').click();
  await page.waitForFunction(
    () => document.querySelector(".toolbox-git-note.err") !== null,
    null,
    { timeout: 30000 },
  );
  const pushErr = await page.locator(".toolbox-git-note.err").innerText();
  verify(
    "unreachable remote reports the push failure verbatim",
    /Push failed/.test(pushErr),
    pushErr,
  );
  await page.screenshot({ path: join(outDir, "97-commit-flow-en.png") });
  await page.evaluate(() => window.tivano.invoke("settings:set", { textGeneration: "automatic" }));

  const aClose = await boundedClose(app, proc);
  ledger.exited = aClose.exited;
  ledger.outcome = aClose.outcome;
  verify(
    "commit instance A closed cleanly",
    aClose.outcome === "resolved" && aClose.exited && aClose.exitCode === 0,
    aClose,
  );

  // ---------- sB: mock provider — auto-drafted message --------------------
  const { dir: repoB } = mkRepo("b", false);
  writeFileSync(join(repoB, "a.txt"), "one\nchanged\n");
  const projB = seedProject("commit-b", repoB);
  const sB = await launch({ TIVANO_WORKSPACE_ROOT: workspaceRoot }, "s-cm-b");
  instances.push(sB);
  const pageB = await sB.app.firstWindow();
  await pageB.waitForSelector(".sidebar-head", { timeout: 15000 });
  await pageB.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await openGitPanel(pageB, projB);

  await pageB.locator('.toolbox-git-btn[data-action="commit"]').click();
  await pageB.locator(".toolbox-commit-box").waitFor({ timeout: 10000 });
  // Frozen .task auto-drafts when the box is empty — the mock adapter
  // produces its deterministic synthetic message.
  await pageB.waitForFunction(
    () => (document.querySelector(".commit-message")?.value ?? "").length > 0,
    null,
    { timeout: 15000 },
  );
  const drafted = await pageB.locator(".commit-message").inputValue();
  verify(
    "mock adapter drafted the deterministic synthetic message",
    drafted === "Update a.txt",
    drafted,
  );
  await pageB.locator(".commit-message").fill("");
  verify(
    "Commit disabled again once the draft is cleared",
    await pageB.locator(".toolbox-commit-box .primary").isDisabled(),
  );
  await pageB.locator(".commit-message").fill("e2e: mock commit");
  await pageB.locator(".toolbox-commit-box .primary").click();
  await pageB.waitForFunction(
    () => document.querySelector(".toolbox-commit-box") === null,
    null,
    { timeout: 20000 },
  );
  verify(
    "mock-instance commit landed",
    git(repoB, ["log", "-1", "--format=%s"]).trim() === "e2e: mock commit",
  );

  const bClose = await boundedClose(sB.app, sB.proc);
  sB.ledger.exited = bClose.exited;
  sB.ledger.outcome = bClose.outcome;
  verify(
    "commit instance B closed cleanly",
    bClose.outcome === "resolved" && bClose.exited && bClose.exitCode === 0,
    bClose,
  );
}
