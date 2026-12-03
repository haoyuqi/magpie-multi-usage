import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { configNamesGateway } from "../.github/e2e/gateway-match.mjs";

/**
 * Unit coverage for the e2e driver's gateway URL matcher. The reviewer
 * fixtures pin the regressions this matcher exists to prevent: a wrong
 * loopback host passing on a port substring, and required loopback forms
 * (IPv6 brackets, normalized default ports) being rejected.
 */
describe("configNamesGateway", () => {
  const GATEWAY_PORT = 13425;

  it("accepts every loopback form with the exact port", () => {
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.1:13425/v1"', GATEWAY_PORT), true);
    assert.equal(configNamesGateway('"base_url":"http://localhost:13425"', GATEWAY_PORT), true);
    assert.equal(configNamesGateway('"base_url":"http://[::1]:13425"', GATEWAY_PORT), true);
  });

  it("rejects a wrong loopback host even with the exact port", () => {
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.2:13425"', GATEWAY_PORT), false);
    assert.equal(configNamesGateway('"base_url":"http://10.0.0.1:13425"', GATEWAY_PORT), false);
  });

  it("rejects the right host with the wrong port", () => {
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.1:13426"', GATEWAY_PORT), false);
    // A longer port sharing the expected port as a prefix must not match.
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.1:134250"', GATEWAY_PORT), false);
    // A portless URL normalizes to the HTTP default, not the gateway port.
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.1"', GATEWAY_PORT), false);
  });

  it("compares effective ports so a default-port override still matches", () => {
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.1:80"', 80), true);
    assert.equal(configNamesGateway('"base_url":"https://localhost:443"', 443), true);
    assert.equal(configNamesGateway('"base_url":"https://localhost"', 443), true);
    assert.equal(configNamesGateway('"base_url":"http://127.0.0.1:80"', 443), false);
  });

  it("scans past malformed tokens and finds a later valid wiring", () => {
    // `http://[broken` is genuinely unparseable (invalid IPv6 bracket), so the
    // loop must continue after a thrown URL parse, not just after a host miss.
    const config = 'note "http://[broken" end\nurl = "http://127.0.0.1:13425"';
    assert.equal(configNamesGateway(config, GATEWAY_PORT), true);
  });

  it("returns false when no URL token names the gateway", () => {
    assert.equal(configNamesGateway("no urls here", GATEWAY_PORT), false);
    assert.equal(configNamesGateway("", GATEWAY_PORT), false);
  });
});
