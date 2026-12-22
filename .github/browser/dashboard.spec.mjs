import { test, expect } from "./fixture.mjs";
import { assertSettingsPage } from "../../test/e2e/settings-page.mjs";

test("settings save, validation, language, failure recovery and persistence", async ({ dashboard }) => {
  await assertSettingsPage(dashboard);
});

test("overview selection, chart keyboard controls and breakdown", async ({ ui }) => {
  await expect(ui.locator(".kpi")).toHaveCount(4);
  await expect(ui.locator(".kpi b").nth(1)).toHaveText("2.1K");
  await expect(ui.locator("#devices-list")).toContainText("Studio");
  const device = ui.locator("#device-tabs").getByRole("tab", { name: "Studio" });
  await device.click();
  await expect(device).toHaveAttribute("aria-selected", "true");
  for (const [index, count] of [[0, 24], [2, 30], [1, 7]]) {
    await ui.locator("#range-group button").nth(index).click();
    await expect(ui.locator(".bar")).toHaveCount(count);
  }
  const first = ui.locator(".bar").first();
  await first.press("ArrowRight");
  await expect(ui.locator(".bar").nth(1)).toBeFocused();
  await ui.locator("#trend-mode button").last().click();
  await expect(ui.locator('.model-trend-chart[data-mode="line"] svg')).toBeVisible();
  for (const label of ["Models", "Providers", "Agents"]) {
    const tab = ui.locator("#breakdown-tabs").getByRole("tab", { name: label });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(ui.locator("#breakdown-list .row").first()).toBeVisible();
  }
});

for (const width of [390, 768, 1100]) {
  for (const colorScheme of ["light", "dark"]) {
    test.describe(width + "px " + colorScheme, () => {
      test.use({ viewport: { width, height: 900 }, colorScheme });
      test("overview and both settings panels fit", async ({ ui, page }) => {
        await expect(ui.locator(".kpi")).toHaveCount(4);
        await expect(ui.locator(".bar")).toHaveCount(7);
        await expect(ui.locator("#refresh-btn")).toBeEnabled();
        const body = ui.locator("body");
        const fits = async locator => {
          expect(await locator.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth;
          })).toBe(true);
        };
        await fits(body);
        await fits(ui.locator("#kpi-strip"));
        const screenshot = async name => {
          // Keep the baselines small. The entire matrix still checks real geometry.
          if ((width === 1100 && colorScheme === "light") || (width === 390 && colorScheme === "dark")) {
            await page.mouse.move(0, 0);
            await expect(page).toHaveScreenshot(name + "-" + width + ".png", {
              animations: "disabled", maxDiffPixelRatio: 0.002,
              mask: [ui.locator("#sync-footer:visible"), ui.locator(".plugin-version:visible"),
                ui.locator("#token-status-row:visible")],
            });
          }
        };
        await screenshot("overview");
        await ui.locator("#settings-btn").click();
        await expect(ui.locator("#cfg-device-name")).toHaveValue("Studio");
        for (const tab of ["general", "repo"]) {
          await ui.locator("#settings-tab-" + tab).click();
          await expect(ui.locator("#settings-panel-" + tab)).toBeVisible();
          await fits(ui.locator("#settings-drawer"));
          await fits(ui.locator("#settings-panel-" + tab));
          await expect(ui.locator("#save-cfg-btn")).toBeInViewport();
          await screenshot(tab);
        }
      });
    });
  }
}

test("a new range drops stale values while loading and recovers after failure", async ({ ui, page }) => {
  await expect(ui.locator(".bar")).toHaveCount(7);
  const release = Promise.withResolvers();
  await page.route("**/api/summary?range=30d*", async route => {
    await release.promise;
    const response = await route.fetch();
    await route.fulfill({ response, status: 503, json: { error: "Fixture unavailable" } });
  });
  const ranges = ui.locator("#range-group button");
  await ranges.nth(2).click();
  try {
    await expect(ui.locator("#kpi-strip")).toContainText("Loading usage");
    await expect(ui.locator(".bar")).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(ui.locator("#banners")).toContainText("Fixture unavailable");
  await expect(ui.locator("#kpi-strip")).toContainText("Summary unavailable");
  await page.route("**/api/summary?range=today*", async route => {
    const response = await route.fetch();
    const summary = await response.json();
    summary.trend.points = [];
    summary.trend.dailyOnly = null;
    await route.fulfill({ response, json: summary });
  });
  await ranges.first().click();
  await expect(ui.locator("#trend-container")).toContainText("No usage recorded");
  await ranges.nth(1).click();
  await expect(ui.locator(".bar")).toHaveCount(7);
  await expect(ui.locator("#banners")).not.toContainText("Fixture unavailable");
});
