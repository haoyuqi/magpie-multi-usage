/*
 * Sandboxed Magpie page launcher for magpie-multi-usage.
 *
 * Runs inside sandbox="allow-scripts" and connect-src 'none':
 * performs zero network requests and zero storage/cookie access, redirecting
 * directly via location.replace() to magpie.service or 127.0.0.1:<port>.
 */
(async () => {
  const DEFAULT_PORT = 18792;
  let port = DEFAULT_PORT;
  let theme = "";
  let lang = "";
  let tokens = null;
  let serviceUrl = "";

  try {
    const ready = await window.magpie?.ready;
    if (ready) {
      if (typeof ready.dark === "boolean") {
        theme = ready.dark ? "dark" : "light";
      }
      if (typeof ready.lang === "string" && ready.lang.trim()) {
        lang = ready.lang.trim();
      }
      if (ready.tokens && typeof ready.tokens === "object") {
        tokens = ready.tokens;
      }
    }
  } catch {
    // Fall back to default theme when bridge metadata is unavailable.
  }

  try {
    const candidate = window.magpie?.service;
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) {
      serviceUrl = candidate;
    }
  } catch {
    // Older hosts may not expose magpie.service.
  }

  const params = new URLSearchParams();
  if (theme) {
    params.set("theme", theme);
  }
  if (lang) {
    params.set("lang", lang);
  }

  const cleanTokens = {};
  for (const [key, value] of Object.entries(tokens || {})) {
    const str = String(value ?? "").trim();
    if (str) {
      cleanTokens[key] = str;
    }
  }
  if (Object.keys(cleanTokens).length > 0) {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(cleanTokens));
      let binary = "";
      for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
      }
      params.set("tokens", btoa(binary));
    } catch {
      // Proceed without custom CSS tokens if encoding fails.
    }
  }

  function armFallbackNotice(loopbackHost) {
    setTimeout(() => {
      const status = document.getElementById("status");
      if (!status) {
        return;
      }
      status.textContent = loopbackHost
        ? `Local Multi-Device Usage service is not responding on ${loopbackHost}.`
        : "The Multi-Device Usage service is not responding.";
      if (document.getElementById("retry-btn")) {
        return;
      }
      const btn = document.createElement("button");
      btn.id = "retry-btn";
      btn.type = "button";
      btn.textContent = "Retry";
      btn.addEventListener("click", () => {
        location.reload();
      });
      status.parentNode.appendChild(btn);
    }, 5000);
  }

  const query = params.toString();
  if (serviceUrl) {
    let loopbackHost;
    try {
      const target = new URL(serviceUrl, location.href);
      if (isLoopbackHostname(target.hostname) && target.hostname) {
        loopbackHost = target.host;
      }
    } catch {
      // A malformed bridge URL still gets the generic retry notice.
    }
    const fragmentIndex = serviceUrl.indexOf("#");
    const base = fragmentIndex === -1 ? serviceUrl : serviceUrl.slice(0, fragmentIndex);
    const fragment = fragmentIndex === -1 ? "" : serviceUrl.slice(fragmentIndex);
    const sep = base.includes("?") ? "&" : "?";
    armFallbackNotice(loopbackHost);
    location.replace(query ? `${base}${sep}${query}${fragment}` : serviceUrl);
    return;
  }

  try {
    const opts = await window.magpie?.options?.get?.();
    const configuredPort = Number(opts?.port);
    if (Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535) {
      port = configuredPort;
    }
  } catch {
    // Keep DEFAULT_PORT.
  }

  const directTarget = query
    ? `http://127.0.0.1:${port}/?${query}`
    : `http://127.0.0.1:${port}/`;

  if (!isLoopbackHostname(location.hostname)) {
    renderPortForwardHelp(port, directTarget);
    return;
  }

  armFallbackNotice(`127.0.0.1:${port}`);
  location.replace(directTarget);
})();

function isLoopbackHostname(host) {
  const clean = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return (
    clean === "" ||
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean === "::1" ||
    /^127\./.test(clean)
  );
}

function renderPortForwardHelp(port, target) {
  const status = document.getElementById("status");
  if (!status) {
    return;
  }
  const host = String(location.hostname || "").replace(/^\[|\]$/g, "") || "magpie-host";
  status.textContent = "";

  const addParagraph = (text) => {
    const p = document.createElement("p");
    p.textContent = text;
    status.appendChild(p);
    return p;
  };

  addParagraph(`This service listens strictly on 127.0.0.1:${port} on the Magpie host.`);
  addParagraph("Forward the local port over SSH, then click Continue:");
  const cmd = addParagraph(`ssh -N -L ${port}:127.0.0.1:${port} <user>@${host}`);
  cmd.style.fontFamily = "ui-monospace, Menlo, Consolas, monospace";
  cmd.style.userSelect = "all";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Continue";
  btn.addEventListener("click", () => {
    location.replace(target);
  });
  status.appendChild(btn);
}
