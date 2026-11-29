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
