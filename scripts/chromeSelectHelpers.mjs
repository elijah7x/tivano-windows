// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-10.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Playwright helpers for the themed P0-04 ChromeSelect replacement.

/** Open a ChromeSelect trigger and choose one option by its underlying value.
 *  The control is intentionally not a native select, so selectOption() cannot
 *  drive it; this performs the same user-visible click path instead. */
export async function chooseChromeSelect(page, trigger, value, timeout = 8000) {
  const triggerLocator = typeof trigger === "string" ? page.locator(trigger) : trigger;
  await triggerLocator.click({ timeout });
  const popover = page.locator(".chrome-select-popover").last();
  await popover.waitFor({ state: "visible", timeout });
  const wanted = String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const option = popover.locator(`[data-select-value="${wanted}"]`).first();
  try {
    await option.waitFor({ state: "visible", timeout });
  } catch (error) {
    const values = await popover.evaluate((root) =>
      [...root.querySelectorAll("[data-select-value]")].map((el) => el.getAttribute("data-select-value")),
    );
    throw new Error(`ChromeSelect value not found: ${String(value)}; available: ${values.join(",")}`, { cause: error });
  }
  await option.click({ timeout });
  await popover.waitFor({ state: "detached", timeout }).catch(() => {});
}

async function openModelPickerList(page, timeout = 10000) {
  const popover = page.locator(".model-picker-pop").last();
  if (!(await popover.isVisible().catch(() => false))) {
    await page.locator(".model-effort-chip").first().click({ timeout });
    await popover.waitFor({ state: "visible", timeout });
  }
  const search = popover.locator(".model-pop-search");
  if (!(await search.isVisible().catch(() => false))) {
    await popover.locator(".effort-model-btn").click({ timeout });
    await search.waitFor({ state: "visible", timeout });
  }
  return popover;
}

/** Choose a model in the custom composer model popover. Uses the visible
 *  search field so grouped and ungrouped layouts expose the same path. The
 *  frozen picker keeps the popover open on the effort card after a pick. */
export async function chooseModelPickerModel(page, modelId, timeout = 10000) {
  const popover = await openModelPickerList(page, timeout);
  const key = modelId ? `model:${modelId}` : "model:__default__";
  if (!modelId) {
    const all = popover.locator('[data-pop-item="all"]');
    if ((await all.count()) > 0) await all.click();
  } else {
    await popover.locator(".model-pop-search").fill(String(modelId), { timeout });
    await page.waitForTimeout(80);
  }
  const row = popover.locator(`[data-pop-item="${key}"]`).first();
  await row.waitFor({ state: "visible", timeout });
  await row.click({ timeout });
  await popover.locator(".model-pop-search").waitFor({ state: "detached", timeout }).catch(() => {});
}

const effortRank = { low: 1, medium: 2, high: 3, xhigh: 4 };
const effortLabel = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High" };

/** Move the custom reasoning slider to an effort by using the keyboard path. */
export async function chooseModelPickerEffort(page, effort, timeout = 10000) {
  const popover = page.locator(".model-picker-pop").last();
  if (!(await popover.isVisible().catch(() => false))) {
    await page.locator(".model-effort-chip").first().click({ timeout });
    await popover.waitFor({ state: "visible", timeout });
  }
  const slider = popover.locator(".effort-slider");
  await slider.waitFor({ state: "visible", timeout });
  await slider.focus();
  const wanted = effortLabel[effort] ?? effort;
  for (let step = 0; step < 12; step += 1) {
    const text = (await popover.locator(".effort-level-label").innerText()).trim();
    if (text === wanted || text.startsWith(`${wanted} `)) break;
    const labelRank = Object.entries(effortLabel).find(([, label]) => text === label || text.startsWith(`${label} `))?.[0];
    const current = effortRank[labelRank] ?? effortRank.medium;
    const target = effortRank[effort] ?? effortRank.medium;
    if (current === target) break;
    await page.keyboard.press(target > current ? "ArrowRight" : "ArrowLeft");
    await page.waitForTimeout(80);
  }
  const finalText = (await popover.locator(".effort-level-label").innerText()).trim();
  if (finalText !== wanted && !finalText.startsWith(`${wanted} `)) {
    throw new Error(`Reasoning effort not selected: wanted ${wanted}, got ${finalText}`);
  }
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "detached", timeout }).catch(() => {});
}
