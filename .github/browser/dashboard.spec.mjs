import { test, expect } from "./fixture.mjs";
import { assertSettingsPage } from "../../test/e2e/settings-page.mjs";

test("settings save, validation, language, failure recovery and persistence", async ({ dashboard }) => {
  await assertSettingsPage(dashboard);
});

test("overview selection, chart keyboard controls and breakdown", async ({ ui }) => {
  await expect(ui.locator(".kpi")).toHaveCount(4);
  await expect(ui.locator(".kpi b").nth(1)).toHaveText("7");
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

test("Details compares the selected device and preserves the range across pages", async ({ ui }) => {
  const ranges = ui.locator("#range-group button");
  const device = ui.locator("#device-tabs").getByRole("tab", { name: "Studio" });
  await device.click();
  await ranges.nth(2).click();
  await expect(ui.locator(".bar")).toHaveCount(30);
  await ui.getByRole("button", { name: "Details", exact: true }).press("Enter");
  await expect(ui.locator("#overview-page")).toBeHidden();
  const rows = ui.locator(".comparison tbody tr");
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(1).locator("td")).toHaveText(["30", "30", "0%"]);
  await expect(rows.nth(2).locator(".kpi-change")).toHaveText(/ pp$/);
  await expect(ui.locator("#analysis-content p")).toContainText("2026-09-30");
  await ranges.first().click();
  await expect(ui.locator("#analysis-content p")).toContainText("00:00–15:00");
  await expect(rows.nth(1).locator("td")).toHaveText(["1", "1", "0%"]);
  await ranges.last().click();
  await expect(ui.locator(".comparison thead th")).toHaveCount(2);
  await expect(rows.nth(1).locator("td")).toHaveText(["64"]);
  await expect(ui.locator(".kpi-change")).toHaveCount(0);
  await ui.locator("#settings-btn").click();
  await expect(ui.locator("#settings-tab-general")).toBeFocused();
  await ui.locator("#settings-tab-general").press("Escape");
  await expect(ui.locator("#analysis-page")).toBeVisible();
  await ui.locator("#overview-btn").click();
  await expect(device).toHaveAttribute("aria-selected", "true");
  await expect(ranges.last()).toHaveAttribute("aria-pressed", "true");
  await expect(ui.locator(".kpi b").nth(1)).toHaveText("64");
});

test("Details keeps current totals when the previous period is unavailable", async ({ ui, page }) => {
  await expect(ui.locator(".bar")).toHaveCount(7);
  await page.route("**/api/summary?range=30d*", async route => {
    const response = await route.fetch();
    const summary = await response.json();
    summary.comparison = { ...summary.comparison, previous: undefined, current: undefined, unavailable: true };
    await route.fulfill({ response, json: summary });
  });
  await ui.locator("#analysis-btn").click();
  await ui.locator("#range-group button").nth(2).click();
  await expect(ui.locator("#analysis-content p")).toHaveText("Insufficient comparable data");
  await expect(ui.locator(".comparison tbody tr").nth(1).locator("td")).toHaveText(["30", "—", "—"]);
});

test("Details activity analysis switches between hourly and calendar views and metrics", async ({ ui }) => {
  await ui.locator("#analysis-btn").click();
  await expect(ui.locator("#activity-stats .activity-stat")).toHaveCount(4);
  const hourBars = ui.locator("#activity-grid-wrap button.activity-hour-bar-slot");
  await expect(hourBars).toHaveCount(24);
  await expect(ui.locator("#activity-grid-wrap button.heat-cell")).toHaveCount(168);
  await hourBars.first().focus();
  await hourBars.first().press("ArrowRight");
  await expect(hourBars.nth(1)).toBeFocused();
  await expect(ui.locator("#activity-readout")).toContainText("01:00–02:00");
  await ui.locator("#activity-metric button").nth(1).click();
  await expect(ui.locator("#activity-metric button").nth(1)).toHaveAttribute("aria-pressed", "true");
  await ui.locator("#activity-view button").nth(1).click();
  await expect(ui.locator("#activity-grid-wrap button.heat-cell")).toHaveCount(7);
});

for (const width of [390, 768, 1100]) {
  for (const colorScheme of ["light", "dark"]) {
    test.describe(width + "px " + colorScheme, () => {
      test.use({ viewport: { width, height: 900 }, colorScheme });
      test("all pages and both settings panels fit", async ({ ui, page }) => {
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
        const buttons = ui.locator("#page-nav button");
        await expect(buttons).toHaveText(["Overview", "Details", "Settings"]);
        const checkNavigation = async () => {
          // Measure the selected state without the translucent hover overlay.
          await page.mouse.move(width - 1, 0);
          for (const button of await buttons.all()) {
            await expect(button).toBeInViewport({ ratio: 1 });
            const reachable = await button.evaluate(el => {
              const { x, y, width, height } = el.getBoundingClientRect();
              return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
            });
            expect(reachable, "Navigation button must not be obscured").toBe(true);
          }
          // Check the active label against the actual rendered button surface.
          const { contrast, dark } = await current.evaluate(el => {
            const luminance = rgb => {
              const [r, g, b] = rgb.match(/[0-9.]+/g).map(channel => {
                const c = Number(channel) / 255;
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            const text = luminance(getComputedStyle(el.querySelector("span")).color);
            const surface = luminance(getComputedStyle(el).backgroundColor);
            return {
              contrast: (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05),
              dark: surface < text,
            };
          });
          expect(dark).toBe(colorScheme === "dark");
          expect(contrast).toBeGreaterThanOrEqual(4.5);
        };
        const current = ui.locator('#page-nav [aria-current="page"]');
        await expect(current).toHaveText("Overview");
        await expect(ui.locator("#overview-page .kpi-change")).toHaveCount(0);
        const nav = await ui.locator("#page-nav").boundingBox();
        const usage = await ui.locator("#range-group").boundingBox();
        if (width <= 760) expect(nav.y + nav.height).toBe(900);
        else {
          expect(nav.x + nav.width).toBeLessThanOrEqual(usage.x);
          const [overview, details, settingsButton] = await buttons.evaluateAll(nodes =>
            nodes.map(node => node.getBoundingClientRect().top));
          expect(details - overview).toBeGreaterThan(0);
          expect(settingsButton - details).toBeCloseTo(details - overview, 0);
        }
        await checkNavigation();
        await ui.locator("#analysis-btn").click();
        await expect(current).toHaveText("Details");
        await expect(ui.locator(".comparison tbody tr")).toHaveCount(8);
        await expect(ui.locator("#activity-stats .activity-stat")).toHaveCount(4);
        await fits(body);
        await fits(ui.locator(".comparison"));
        await fits(ui.locator("#activity-section"));
        await checkNavigation();
        await ui.locator("#settings-btn").click();
        await expect(ui.locator("#cfg-device-name")).toHaveValue("Studio");
        await expect(current).toHaveText("Settings");
        await expect(ui.locator("#usage-pages")).toBeHidden();
        const settings = await ui.locator("#settings-tabs").boundingBox();
        expect(settings.x).toBeCloseTo(usage.x, 0);
        for (const tab of ["general", "repo"]) {
          await ui.locator("#settings-tab-" + tab).click();
          await expect(ui.locator("#settings-panel-" + tab)).toBeVisible();
          await fits(ui.locator("#settings-drawer"));
          await fits(ui.locator("#settings-panel-" + tab));
          await expect(ui.locator("#save-cfg-btn")).toBeInViewport();
          await checkNavigation();
          await ui.locator("#save-cfg-btn").click({ trial: true });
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
    await ui.locator("#analysis-btn").click();
    await expect(ui.locator("#analysis-content")).toContainText("Loading usage");
  } finally {
    release.resolve();
  }
  await expect(ui.locator("#banners")).toContainText("Fixture unavailable");
  await expect(ui.locator("#analysis-content")).toContainText("Summary unavailable");
  await ui.locator("#overview-btn").click();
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
