import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

const uiDir = path.resolve(import.meta.dirname, "..", "src", "ui");

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1].replace(/\s+/g, " ").trim() : "";
}

describe("UI asset styling", () => {
  it("switches the 12 even-hour axis labels to compact text on narrow screens", async () => {
    const css = await fs.readFile(path.join(uiDir, "app.css"), "utf8");
    const compact = ruleBody(css, ".chart .labels .axis-compact");
    assert.match(compact, /display:\s*none/);

    const mediaIndex = css.indexOf("@media (max-width: 560px)");
    assert.notEqual(mediaIndex, -1, "expected a narrow-width label breakpoint");
    const media = css.slice(mediaIndex);
    assert.match(media, /\.chart \.labels \.axis-full\s*\{[^}]*display:\s*none/);
    assert.match(media, /\.chart \.labels \.axis-compact\s*\{[^}]*display:\s*inline/);
  });

  it("keeps line chart buckets transparent on hover and focus", async () => {
    const css = await fs.readFile(path.join(uiDir, "app.css"), "utf8");
    const lineBucket = ruleBody(css, '.model-trend-chart[data-mode="line"] .bar:is(:hover, :focus)');
    assert.match(lineBucket, /background:\s*transparent/);
    const readout = ruleBody(css, ".model-trend-readout");
    assert.match(readout, /overflow-wrap:\s*anywhere/);
    const readoutModels = ruleBody(css, ".model-trend-readout-models");
    assert.match(readoutModels, /flex-wrap:\s*wrap/);
    const readoutItem = ruleBody(css, ".model-trend-readout-item");
    assert.match(readoutItem, /display:\s*inline-flex/);
    assert.match(readoutItem, /max-width:\s*100%/);
  });

  it("keeps the primary pill button accent-colored on hover and skips disabled buttons", async () => {
    const css = await fs.readFile(path.join(uiDir, "app.css"), "utf8");

    // A bare `.pill-btn:hover` outranks `.pill-btn-primary` and would repaint the
    // primary action with the neutral pill color, hiding its white label.
    assert.equal(/\.pill-btn:hover\s*\{/.test(css), false, "hover must exclude disabled buttons");
    assert.equal(/\.pill-btn-primary:hover\s*\{/.test(css), false, "primary hover must exclude disabled buttons");

    const secondaryHover = ruleBody(css, ".pill-btn:hover:not(:disabled)");
    assert.match(secondaryHover, /background:\s*var\(--pill-hover\)/);

    const primaryHover = ruleBody(css, ".pill-btn-primary:hover:not(:disabled)");
    assert.match(primaryHover, /background:\s*var\(--accent\)/);
    assert.match(primaryHover, /filter:\s*brightness\(1\.06\)/);
  });
});
