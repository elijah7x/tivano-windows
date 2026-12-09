// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-08.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// E2E helper for the terminal/Git dock capsule. On a narrow conversation
// pane the capsule is intentionally hidden because Toolbox keeps the same
// features available; collapse the sidebar first so the capsule is a real
// visible click target instead of bypassing hit testing.

/**
 * Click one dock capsule button through Playwright's real hit-testing path.
 * The Terminal half carries a stable test attribute; Git is the only other
 * button inside the same two-button capsule, so neither selector depends on
 * localized visible text.
 */
export async function clickDockToggle(page, title) {
  if (title !== "Terminal" && title !== "Git") throw new Error(`unknown dock toggle: ${title}`);
  const toggle = title === "Terminal"
    ? page.locator('.terminal-dock-capsule .term-toggle[data-terminal-toggle="true"]')
    : page.locator('.terminal-dock-capsule .term-toggle:not([data-terminal-toggle])');
  await toggle.waitFor({ state: "attached", timeout: 10000 });
  if (!(await toggle.isVisible()) && (await page.locator(".sidebar").count()) > 0) {
    await page.keyboard.press(process.platform === "darwin" ? "Meta+B" : "Control+B");
    await page.waitForSelector(".sidebar", { state: "detached", timeout: 8000 });
  }
  await toggle.waitFor({ state: "visible", timeout: 10000 });
  await toggle.click();
}
