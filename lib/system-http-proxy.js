import { execFileSync } from "node:child_process";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

let configured = null;

export function configureSystemHttpProxy() {
  if (configured) return configured;
  const explicit = String(process.env.SYSTEM_HTTP_PROXY || "").trim();
  if (/^(off|false|0)$/i.test(explicit)) {
    configured = { enabled: false, source: "disabled" };
    return configured;
  }

  const envHttp = String(process.env.HTTP_PROXY || process.env.http_proxy || "").trim();
  const envHttps = String(process.env.HTTPS_PROXY || process.env.https_proxy || "").trim();
  const detected = explicit && !/^auto$/i.test(explicit)
    ? { httpProxy: normalizeProxyUrl(explicit), httpsProxy: normalizeProxyUrl(explicit), source: "SYSTEM_HTTP_PROXY" }
    : envHttp || envHttps
      ? {
        httpProxy: normalizeProxyUrl(envHttp || envHttps),
        httpsProxy: normalizeProxyUrl(envHttps || envHttp),
        source: "environment",
      }
      : detectWindowsProxy();

  if (!detected?.httpProxy && !detected?.httpsProxy) {
    configured = { enabled: false, source: "none" };
    return configured;
  }
  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || "127.0.0.1,localhost,::1");
  setGlobalDispatcher(new EnvHttpProxyAgent({
    httpProxy: detected.httpProxy || detected.httpsProxy,
    httpsProxy: detected.httpsProxy || detected.httpProxy,
    noProxy,
  }));
  configured = {
    enabled: true,
    source: detected.source,
    httpProxy: redactProxy(detected.httpProxy || detected.httpsProxy),
    httpsProxy: redactProxy(detected.httpsProxy || detected.httpProxy),
    noProxy,
  };
  return configured;
}

function detectWindowsProxy() {
  if (process.platform !== "win32") return null;
  try {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const enabledOutput = execFileSync("reg.exe", ["query", key, "/v", "ProxyEnable"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enabledOutput)) return null;
    const serverOutput = execFileSync("reg.exe", ["query", key, "/v", "ProxyServer"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const raw = /ProxyServer\s+REG_SZ\s+(.+)$/im.exec(serverOutput)?.[1]?.trim() || "";
    if (!raw) return null;
    const entries = Object.fromEntries(raw.split(";").map((item) => {
      const [protocol, value] = item.includes("=") ? item.split("=", 2) : ["all", item];
      return [protocol.trim().toLowerCase(), normalizeProxyUrl(value)];
    }));
    const fallback = entries.all || entries.http || entries.https || "";
    return {
      httpProxy: entries.http || fallback,
      httpsProxy: entries.https || fallback,
      source: "windows-system",
    };
  } catch {
    return null;
  }
}

function normalizeProxyUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return /^[a-z]+:\/\//i.test(text) ? text : `http://${text}`;
}

function redactProxy(value) {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return "";
  }
}
