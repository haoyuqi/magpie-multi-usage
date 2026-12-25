import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

const uiDir = path.resolve(import.meta.dirname, "..", "src", "ui");

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\r?\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1].replace(/\s+/g, " ").trim() : "";
}

function matchStandaloneRule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|\\r?\\n)\\r?\\n${escaped}\\s*\\{([^}]*)\\}`));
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

  it("keeps single-canvas layout rules, responsive breakpoints, and aligned log help margin", async () => {
    const css = await fs.readFile(path.join(uiDir, "app.css"), "utf8");

    assert.match(ruleBody(css, ":root"), /--bg:\s*var\(--magpie-bg,\s*#fafafc\)/);
    assert.match(ruleBody(css, ".kpi + .kpi"), /border-inline-start:\s*1px solid var\(--line\)/);
    assert.match(ruleBody(css, "#lbl-log-retention-help"), /margin:\s*0 4px 12px/);
    assert.match(css, /\.settings-group \+ \.settings-group,\s*\.settings-advanced\s*\{[^}]*border-top:\s*1px solid var\(--line\)/);
    assert.equal(css.includes(".settings-group > h3"), false, "redundant settings group heading styles must be removed");

    assert.match(ruleBody(css, ":root"), /--select-chevron:\s*url\("data:image\/svg\+xml,/);
    assert.match(ruleBody(css, ':root[data-theme="dark"]'), /--select-chevron:\s*url\("data:image\/svg\+xml,/);
    const forced = css.indexOf("@media (forced-colors: active)");
    assert.notEqual(forced, -1, "expected forced-colors media block");
    const selectMatch = matchStandaloneRule(css, ".field select");
    assert.ok(selectMatch, "expected standalone .field select rule");
    const crlfCss = css.replace(/\r?\n/g, "\r\n");
    const crlfSelectMatch = matchStandaloneRule(crlfCss, ".field select");
    assert.ok(crlfSelectMatch, "expected standalone .field select rule with CRLF line endings");
    assert.ok(
      crlfCss.indexOf("@media (forced-colors: active)") > crlfSelectMatch.index,
      "forced-colors fallback must follow .field select with CRLF line endings",
    );
    assert.ok(forced > selectMatch.index, "forced-colors fallback must follow .field select in cascade order");
    assert.match(
      css.slice(forced),
      /\.field select\s*\{[^}]*appearance:\s*auto[^}]*background-image:\s*none[^}]*padding-right:\s*10px/,
    );
    const selectRule = selectMatch[1].replace(/\s+/g, " ").trim();
    assert.match(selectRule, /appearance:\s*none/);
    assert.match(selectRule, /padding:\s*6px 30px 6px 10px/);
    assert.match(selectRule, /background-image:\s*var\(--select-chevron\)/);
    assert.match(selectRule, /background-position:\s*right 10px center/);

    const w1080 = css.indexOf("@media (min-width: 1080px)");
    assert.notEqual(w1080, -1, "expected 1080px paired-list breakpoint");
    assert.match(css.slice(w1080), /\.overview-lists\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);

    const w820 = css.indexOf("@media (max-width: 820px)");
    assert.notEqual(w820, -1, "expected 820px KPI breakpoint");
    assert.match(css.slice(w820), /\.kpi:nth-child\(odd\)\s*\{[^}]*border-inline-start:\s*0/);

    const w760 = css.indexOf("@media (max-width: 760px)");
    assert.notEqual(w760, -1, "expected 760px mobile navigation breakpoint");
    assert.match(css.slice(w760), /\.page-nav\s*\{[^}]*background:\s*var\(--bg\)/);

    const w560 = css.indexOf("@media (max-width: 560px)");
    assert.notEqual(w560, -1, "expected 560px legend breakpoint");
    assert.match(css.slice(w560), /\.mix-legend\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*1fr\)/);
  });
});
