import path from "node:path";

export default {
  testDir: ".",
  outputDir: path.join(process.env.E2E_BROWSER_DEPS, "results"),
  workers: 1,
  updateSnapshots: "none",
  reporter: "list",
  snapshotPathTemplate: "{testDir}/screenshots/{arg}{ext}",
  use: { locale: "en-US", timezoneId: "UTC", viewport: { width: 1100, height: 900 } },
};
