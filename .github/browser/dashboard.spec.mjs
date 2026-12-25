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
  const readout = ui.locator("#trend-container .model-trend-readout");
  await expect(ui.locator(".trend-jump")).toHaveCount(0);
  await first.press("ArrowRight");
  await expect(ui.locator(".bar").nth(1)).toBeFocused();
  const secondReadout = await readout.textContent();
  await ui.locator(".bar").nth(1).press("End");
  await expect(ui.locator(".bar").last()).toBeFocused();
  const endReadout = await readout.textContent();
  expect(endReadout).not.toBe(secondReadout);
  await ui.locator(".bar").last().press("Home");
  await expect(first).toBeFocused();
  const homeReadout = await readout.textContent();
  expect(homeReadout).not.toBe(endReadout);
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
  await expect(ui.locator(".mix-row")).toHaveCount(2);
  await expect(ui.locator(".mix-part")).toHaveCount(8);
  await expect(ui.locator(".mix-item")).toHaveCount(4);
  await expect(rows.nth(1).locator("td")).toHaveText(["30", "30", "0%"]);
  await expect(rows.nth(2).locator(".kpi-change")).toHaveText(/ pp$/);
  await expect(ui.locator("#analysis-content p")).toContainText("2026-09-30");
  await ranges.first().click();
  await expect(ui.locator("#analysis-content p")).toContainText("00:00–15:00");
  await expect(rows.nth(1).locator("td")).toHaveText(["1", "1", "0%"]);
  await ranges.last().click();
  await expect(ui.locator(".comparison thead th")).toHaveCount(2);
  await expect(rows.nth(1).locator("td")).toHaveText(["64"]);
  await expect(ui.locator(".mix-row")).toHaveCount(1);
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

test("Details omits token composition when current usage is empty", async ({ ui, page }) => {
  await expect(ui.locator(".bar")).toHaveCount(7);
  await page.route("**/api/summary?range=today*", async route => {
    const response = await route.fetch();
    const summary = await response.json();
    const empty = {
      calls: 0, errors: 0, excludedForwarded: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      totalTokens: 0, cacheHitRatio: 0, cost: 0,
    };
    summary.totals = empty;
    summary.comparison = { ...summary.comparison, current: empty };
    await route.fulfill({ response, json: summary });
  });
  await ui.locator("#analysis-btn").click();
  await ui.locator("#range-group button").first().click();
  await expect(ui.locator(".comparison tbody tr")).toHaveCount(8);
  await expect(ui.locator(".token-mix")).toHaveCount(0);
});

for (const width of [390, 768, 1100, 1280]) {
  for (const colorScheme of ["light", "dark"]) {
    test.describe(width + "px " + colorScheme, () => {
      test.use({ viewport: { width, height: 900 }, colorScheme });
      test("all pages and both settings panels fit", async ({ ui, page }) => {
        await expect(ui.locator(".kpi-label svg")).toHaveCount(4);
        await expect(ui.locator(".settings-group h3")).toHaveCount(0);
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
        const sections = ".usage-head, .stats, .kpi, .chart, .list, .token-mix, .comparison";
        const surfaces = ui.locator(width > 760 ? sections + ", #page-nav" : sections);
        expect(await surfaces.evaluateAll(nodes => nodes.every(node => {
          const style = getComputedStyle(node);
          return style.backgroundColor === "rgba(0, 0, 0, 0)" && style.borderRadius === "0px";
        }))).toBe(true);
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
        await expect(ui.locator(".mix-row")).toHaveCount(2);
        const mixLabelsSingleLine = await ui.locator(".mix-row > span:first-child").evaluateAll(nodes =>
          nodes.every(node => {
            const lineHeight = parseFloat(getComputedStyle(node).lineHeight) || 20;
            return node.getBoundingClientRect().height <= lineHeight * 1.3 && node.scrollWidth <= node.clientWidth + 1;
          }));
        expect(mixLabelsSingleLine, ".mix-row period label must stay on one line").toBe(true);
        await fits(body);
        await fits(ui.locator(".comparison"));
        await fits(ui.locator("#activity-section"));
        await checkNavigation();
        await ui.locator("#settings-btn").click();
        await expect(ui.locator("#cfg-device-name")).toHaveValue("Studio");
        await expect(current).toHaveText("Settings");
        await expect(ui.locator("#usage-pages")).toBeHidden();
        const settingsGroupsTransparent = await ui.locator(".settings-group").evaluateAll(nodes =>
          nodes.every(node => {
            const style = getComputedStyle(node);
            return style.backgroundColor === "rgba(0, 0, 0, 0)" && style.borderRadius === "0px";
          }));
        expect(settingsGroupsTransparent, ".settings-group must stay transparent").toBe(true);
        const settings = await ui.locator("#settings-tabs").boundingBox();
        expect(settings.x).toBeCloseTo(usage.x, 0);
        for (const tab of ["general", "repo"]) {
          await ui.locator("#settings-tab-" + tab).click();
          await expect(ui.locator("#settings-panel-" + tab)).toBeVisible();
          if (tab === "general") {
            await ui.locator("#settings-logging summary").click();
            await expect(ui.locator("#settings-logging")).toHaveAttribute("open", "");
          }
          await fits(ui.locator("#settings-drawer"));
          await fits(ui.locator("#settings-panel-" + tab));
          if (tab === "general") {
            await ui.locator("#save-cfg-btn").scrollIntoViewIfNeeded();
          }
          await expect(ui.locator("#save-cfg-btn")).toBeInViewport();
          await checkNavigation();
          await ui.locator("#save-cfg-btn").click({ trial: true });
        }
      });
    });
  }
}

test("responsive layout switches at exact handoff breakpoints", async ({ ui, page }) => {
  await expect(ui.locator(".bar")).toHaveCount(7);

  // 760px vs 761px: bottom bar vs left rail
  await page.setViewportSize({ width: 760, height: 900 });
  const nav760 = await ui.locator("#page-nav").boundingBox();
  expect(nav760.y + nav760.height).toBe(900);
  await page.setViewportSize({ width: 761, height: 900 });
  const nav761 = await ui.locator("#page-nav").boundingBox();
  const range761 = await ui.locator("#range-group").boundingBox();
  expect(nav761.x + nav761.width).toBeLessThanOrEqual(range761.x);

  // 820px vs 821px: 2x2 KPI grid vs 4-across KPI row
  await page.setViewportSize({ width: 820, height: 900 });
  const kpis820 = await ui.locator("#kpi-strip .kpi").evaluateAll(nodes =>
    nodes.map(node => {
      const r = node.getBoundingClientRect();
      return { x: r.x, y: r.y, borderLeftWidth: getComputedStyle(node).borderLeftWidth };
    }));
  expect(Math.abs(kpis820[2].x - kpis820[0].x)).toBeLessThanOrEqual(1);
  expect(kpis820[2].y).toBeGreaterThan(kpis820[0].y);
  expect(kpis820[2].borderLeftWidth).toBe("0px");

  await page.setViewportSize({ width: 821, height: 900 });
  const kpis821 = await ui.locator("#kpi-strip .kpi").evaluateAll(nodes =>
    nodes.map(node => {
      const r = node.getBoundingClientRect();
      return { y: r.y, borderLeftWidth: getComputedStyle(node).borderLeftWidth };
    }));
  for (const tile of kpis821) {
    expect(Math.abs(tile.y - kpis821[0].y)).toBeLessThanOrEqual(1);
  }
  expect(kpis821.slice(1).map(tile => tile.borderLeftWidth)).toEqual(["1px", "1px", "1px"]);

  // 1079px vs 1080px: stacked lists vs paired side-by-side lists
  await page.setViewportSize({ width: 1079, height: 900 });
  const lists1079 = await ui.locator(".overview-lists > div").evaluateAll(nodes =>
    nodes.map(node => {
      const r = node.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    }));
  expect(lists1079[1].top).toBeGreaterThanOrEqual(lists1079[0].bottom - 1);

  await page.setViewportSize({ width: 1080, height: 900 });
  const lists1080 = await ui.locator(".overview-lists > div").evaluateAll(nodes =>
    nodes.map(node => {
      const r = node.getBoundingClientRect();
      return { top: r.top, left: r.left, right: r.right };
    }));
  expect(Math.abs(lists1080[1].top - lists1080[0].top)).toBeLessThanOrEqual(1);
  expect(lists1080[1].left).toBeGreaterThanOrEqual(lists1080[0].right + 28);
});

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

test.describe("forced colors", () => {
  test.use({ forcedColors: "active" });
  test("restores native select chrome in forced-colors mode", async ({ ui }) => {
    await ui.locator("#settings-btn").click();
    const lang = ui.locator("#cfg-lang");
    await expect(lang).toBeVisible();
    const styles = await lang.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        appearance: style.appearance,
        backgroundImage: style.backgroundImage,
        paddingRight: style.paddingRight,
      };
    });
    expect(styles.appearance).not.toBe("none");
    expect(styles.backgroundImage).toBe("none");
    expect(styles.paddingRight).toBe("10px");
  });
});
