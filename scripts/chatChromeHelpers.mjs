// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-17.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shared e2e helpers for the frozen chat chrome: workspace actions live in
// the floating Toolbox, not in a separate header overflow menu.

export async function waitForChatChrome(page, timeout = 10000) {
  await page.waitForSelector(".chat-head .chat-title-btn", { timeout });
}

export async function openToolbox(page, timeout = 5000) {
  await page.waitForSelector(".toolbox-btn", { timeout });
  if ((await page.locator('.toolbox-btn[aria-expanded="true"]').count()) === 0) {
    await page.locator(".toolbox-btn").click();
  }
  await page.waitForSelector(".toolbox-pop", { timeout });
}

export async function selectToolboxTab(page, tab, timeout = 5000) {
  await openToolbox(page, timeout);
  const sel = `.toolbox-tab[data-tab="${tab}"]`;
  if ((await page.locator(`${sel}[aria-selected="true"]`).count()) === 0) {
    await page.locator(sel).click();
  }
  await page.waitForSelector(`${sel}[aria-selected="true"]`, { timeout });
}

export async function openWorkspaceActions(page, timeout = 5000) {
  await openToolbox(page, timeout);
  if ((await page.locator(".toolbox-actions-menu").count()) === 0) {
    await page.locator(".toolbox-actions-btn").click();
  }
  await page.waitForSelector(".toolbox-actions-menu", { timeout });
}

export async function clickWorkspaceAction(page, text, timeout = 5000) {
  await openWorkspaceActions(page, timeout);
  await page.locator('.toolbox-actions-menu [role="menuitem"]', { hasText: text }).click();
}

/** Ctrl+J is the frozen terminal chord. It opens the terminal in its current
 *  placement preference (initially the bottom dock) without depending on a
 *  header capsule that P0-09 removed. */
export async function toggleTerminalDock(page) {
  await page.keyboard.press("Control+J");
}

/** Open the Toolbox's Changes · Git tab, the P0-09 home for checkpoint
 *  changes, branch controls, and inline Git actions. */
export async function openChangesGitTab(page, timeout = 5000) {
  await selectToolboxTab(page, "changes", timeout);
  await page.waitForSelector(".toolbox-pop .toolbox-changes-view", { timeout });
}

/** Open the branch menu hosted in the Toolbox Changes · Git tab. */
export async function openToolboxBranchMenu(page, timeout = 8000) {
  await openChangesGitTab(page, timeout);
  await page.waitForSelector(".toolbox-pop .branch-btn", { timeout });
  await page.locator(".toolbox-pop .branch-btn").click();
  await page.waitForSelector(".openin-menu", { timeout });
}