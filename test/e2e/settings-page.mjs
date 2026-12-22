import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { E2E_RELAY_REPO, E2E_RELAY_TOKEN } from "./fake-relay.mjs";

function browserTools() {
  const testsDir = process.env.E2E_BROWSER_DEPS;
  const require = createRequire(testsDir ? path.resolve(testsDir, "package.json") : import.meta.url);
  return require("@playwright/test");
}

function postResponse(page, endpoint) {
  return page.waitForResponse((response) =>
    new URL(response.url()).pathname === endpoint && response.request().method() === "POST");
}

async function assertSavedConfig(api, expected) {
  const result = await api("/api/config");
  assert.equal(result.status, 200);
  assert.equal(Object.hasOwn(result.json, "githubToken"), false, "config must keep the relay token masked");
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(result.json[field], value, `saved setting ${field}`);
  }
}

/** Exercise the actual plugin page in the same allow-scripts sandbox Magpie uses. */
export async function assertSettingsPage({ pagePort, api, device }) {
  const { chromium, expect } = browserTools();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1100, height: 900 } });
    const base = `http://127.0.0.1:${pagePort}`;
    const shell = `${base}/__e2e-settings-host`;
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url === shell) {
        return route.fulfill({
          contentType: "text/html",
          body: '<iframe title="Usage" sandbox="allow-scripts" src="/" style="border:0;width:100%;height:100vh"></iframe>',
        });
      }
      return new URL(url).origin === base ? route.continue() : route.abort();
    });
    const ui = page.frameLocator('iframe[title="Usage"]');
    const settingsPage = ui.locator("#settings-drawer");
    const settings = ui.locator("#settings-btn");
    const generalTab = settingsPage.getByRole("tab").first();
    const repoTab = settingsPage.getByRole("tab").last();
    const activePanel = settingsPage.getByRole("tabpanel");
    const feedback = settingsPage.locator("#drawer-feedback");

    await page.goto(shell);
    await settings.click();
    await expect(settingsPage).toHaveAccessibleName("Multi-Device Usage settings");
    await expect(generalTab).toHaveAccessibleName("General");
    await expect(repoTab).toHaveAccessibleName("Sync Repository");
    await expect(generalTab).toBeFocused();
    await expect(generalTab).toHaveAttribute("aria-selected", "true");
    await expect(activePanel).toHaveAccessibleName("General");
    // The test intentionally verifies the production Chinese labels after switching language.
    assert.ok(await settingsPage.getByRole("tablist").evaluate((tabs) =>
      tabs.getBoundingClientRect().bottom
        <= tabs.closest("form").querySelector('[role="tabpanel"]:not(.hidden)').getBoundingClientRect().top),
    "settings tabs must sit above the active panel");

    const id = settingsPage.getByRole("textbox", { name: "Persistent device ID" });
    await expect(id).toHaveValue(device.id);
    await expect(id).not.toBeEditable();
    const language = settingsPage.getByLabel("Language", { exact: true });
    const interval = settingsPage.getByRole("combobox", { name: /^(Automatic sync interval|自动同步间隔)$/ });
    await expect(interval).toHaveAccessibleName("Automatic sync interval");
    await expect(language).toHaveValue("auto");
    await expect(interval).toHaveValue("3");
    await expect(interval.locator("option")).toHaveText(["Manual", "3 minutes", "15 minutes", "30 minutes", "60 minutes"]);

    const renamedDevice = "Settings E2E viewer";
    await settingsPage.getByLabel("Device display name", { exact: true }).fill(renamedDevice);
    const forwarded = settingsPage.getByRole("checkbox", { name: "Exclude forwarded requests", exact: true });
    await expect(forwarded).toBeChecked();
    await forwarded.uncheck();
    await interval.selectOption("15");
    const languageUpdate = postResponse(page, "/api/config");
    await language.selectOption("zh");
    assert.equal((await languageUpdate).status(), 200);
    await expect(settingsPage).toHaveAccessibleName("多端用量设置");
    await expect(generalTab).toHaveAccessibleName("常规");
    await expect(repoTab).toHaveAccessibleName("同步仓库");
    await expect(interval).toHaveAccessibleName("自动同步间隔");
    await expect(interval.locator("option")).toHaveText(["手动", "3 分钟", "15 分钟", "30 分钟", "60 分钟"]);

    await generalTab.press("ArrowRight");
    await expect(repoTab).toBeFocused();
    await expect(activePanel).toHaveAccessibleName("同步仓库");
    const repo = settingsPage.getByLabel("专用私有 GitHub 仓库", { exact: true });
    const branch = settingsPage.getByLabel("分支（可选）", { exact: true });
    const prefix = settingsPage.getByLabel("目录前缀", { exact: true });
    const token = settingsPage.getByLabel("GitHub Fine-grained PAT", { exact: true });
    const testConnection = settingsPage.getByRole("button", { name: "测试连接", exact: true });
    await expect(repo).toHaveValue(E2E_RELAY_REPO);
    await expect(token).toHaveValue("");
    await expect(settingsPage.locator("#token-hint")).toHaveText(/^已配置：/);
    await expect(settingsPage.locator("#token-hint")).not.toContainText(E2E_RELAY_TOKEN);
    const cooldown = settingsPage.getByLabel("自动上报防抖间隔（秒）", { exact: true });
    await expect(cooldown).toBeHidden();
    await settingsPage.getByText("高级选项", { exact: true }).click();
    await expect(cooldown).toHaveValue("30");
    await cooldown.fill("90");
    const publish = settingsPage.getByRole("checkbox", { name: "上报本机用量", exact: true });
    await expect(publish).toBeChecked();
    await publish.uncheck();

    await branch.fill("missing-branch");
    let connection = postResponse(page, "/api/test-connection");
    await testConnection.click();
    assert.equal((await connection).status(), 400);
    await expect(feedback).toHaveClass(/err/);
    await branch.fill("main");
    await prefix.fill("/devices/");
    await token.fill(E2E_RELAY_TOKEN);
    connection = postResponse(page, "/api/test-connection");
    await testConnection.click();
    assert.equal((await connection).status(), 200);
    await expect(feedback).toContainText("读写权限");

    await repoTab.press("Home");
    await expect(generalTab).toBeFocused();
    await expect(interval).toHaveValue("15");
    await expect(settingsPage.getByLabel("本机名称", { exact: true })).toHaveValue(renamedDevice);
    await generalTab.press("End");
    await expect(repoTab).toBeFocused();
    assert.equal(await token.inputValue() === E2E_RELAY_TOKEN, true, "switching tabs must preserve the token draft");
    await expect(prefix).toHaveValue("/devices/");
    await expect(cooldown).toHaveValue("90");
    await repo.fill("invalid-repository");
    const invalidSave = postResponse(page, "/api/config");
    await settingsPage.getByRole("button", { name: "保存并同步", exact: true }).click();
    assert.equal((await invalidSave).status(), 400);
    await expect(feedback).toHaveClass(/err/);
    await expect(settingsPage).toBeVisible();
    await repo.fill(E2E_RELAY_REPO);

    const sync = postResponse(page, "/api/refresh");
    await branch.press("Enter");
    const result = await (await sync).json();
    assert.equal(result.push.reason, "push_disabled");
    assert.equal(result.pull.ok, true);
    await expect(settingsPage).toBeHidden();
    await expect(settings).toBeFocused();
    await assertSavedConfig(api, {
      repo: E2E_RELAY_REPO, branch: "main", prefix: "devices", deviceId: device.id,
      deviceName: renamedDevice, lang: "zh", filterForwarded: false,
      autoSyncIntervalMin: 15, pushEnabled: false, pushIntervalSec: 90, tokenSource: "file",
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(settings).toHaveAccessibleName("设置");
    await settings.click();
    await expect(interval).toHaveValue("15");
    assert.ok(await settingsPage.evaluate((node) => {
      const { left, right } = node.getBoundingClientRect();
      return left >= 0 && right <= window.innerWidth && node.scrollWidth <= node.clientWidth;
    }), "settings must fit within the 390px viewport");
    await interval.selectOption("0");
    await settingsPage.getByRole("button", { name: "保存并同步", exact: true }).click();
    await expect(settingsPage).toBeHidden();
    await assertSavedConfig(api, { autoSyncIntervalMin: 0 });
    const manual = postResponse(page, "/api/refresh");
    await ui.getByRole("button", { name: "立即同步", exact: true }).click();
    assert.equal((await (await manual).json()).pull.ok, true, "manual mode must still allow explicit sync");

    const configUrl = `${base}/api/config`;
    const allowConfig = Promise.withResolvers();
    const pendingConfig = page.waitForRequest((request) => request.url() === configUrl && request.method() === "GET");
    const holdConfig = async (route) => {
      if (route.request().method() === "GET") {
        await allowConfig.promise;
      }
      await route.fallback();
    };
    await page.route(configUrl, holdConfig);
    try {
      await settings.click();
      await pendingConfig;
      await expect(settingsPage.locator("#settings-form")).toHaveAttribute("inert", "");
    } finally {
      allowConfig.resolve();
      await page.unroute(configUrl, holdConfig);
    }
    await expect(settingsPage.locator("#settings-form")).not.toHaveAttribute("inert", "");
    await expect(interval).toHaveValue("0");
    const english = postResponse(page, "/api/config");
    await settingsPage.getByLabel("界面语言", { exact: true }).selectOption("en");
    assert.equal((await english).status(), 200);
    await repoTab.click();
    await expect(activePanel).toHaveAccessibleName("Sync Repository");
    await expect(settingsPage.getByLabel("Folder prefix", { exact: true })).toHaveValue("devices");
    await expect(token).toHaveValue("");
    await settingsPage.getByRole("button", { name: "Clear token", exact: true }).click();
    await settingsPage.getByRole("button", { name: "Save and sync", exact: true }).click();
    await expect(settingsPage).toBeHidden();
    await assertSavedConfig(api, { lang: "en", tokenConfigured: false, tokenSource: "none" });

    // Simulate an unavailable config read without changing persisted settings.
    const unavailableConfig = async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      await route.fulfill({ response, status: 503, json: { error: "Fixture config unavailable" } });
    };
    await page.route(configUrl, unavailableConfig);
    try {
      await settings.click();
      await expect(feedback).toHaveText("Fixture config unavailable");
      await expect(settingsPage.getByRole("button", { name: "Save and sync", exact: true })).toBeHidden();
      await expect(settings).toBeFocused();
      await ui.locator("#overview-btn").click();
      await expect(settingsPage).toBeHidden();
    } finally {
      await page.unroute(configUrl, unavailableConfig);
    }
    await settings.click();
    await expect(interval).toHaveValue("0");
    await assertSavedConfig(api, { lang: "en", deviceName: renamedDevice, autoSyncIntervalMin: 0 });
  } finally {
    await browser.close();
  }
}
