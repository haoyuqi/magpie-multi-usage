/**
 * Gateway URL matching for the platform e2e driver.
 *
 * A substring port match would accept a wrong host (e.g. 127.0.0.2), so every
 * URL-shaped token in an agent config is parsed and both hostname and the
 * effective port are checked. IPv6 loopback hosts keep their brackets in
 * URL.hostname, and default ports normalize away in URL.port; both forms are
 * handled so `E2E_GATEWAY_PORT=80` and `[::1]` wirings verify correctly.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function configNamesGateway(configText, gatewayPort) {
  const expectedPort = String(gatewayPort);
  for (const match of configText.matchAll(/https?:\/\/[^\s"'`]+/g)) {
    let parsed;
    try {
      parsed = new URL(match[0].replace(/[",']+$/, ""));
    } catch {
      // Not a parseable URL token; keep scanning.
      continue;
    }
    const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    if (LOOPBACK_HOSTS.has(host) && port === expectedPort) {
      return true;
    }
  }
  return false;
}
