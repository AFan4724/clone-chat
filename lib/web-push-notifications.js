import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import webPush from "web-push";
import { getPersonaId } from "./persona-context.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_KEYS_FILE = path.join(ROOT, "data", "web-push-vapid.json");
let cachedConfig = null;

export function initializeWebPush() {
  if (cachedConfig) return cachedConfig;
  if (String(process.env.WEB_PUSH_ENABLED ?? "1") === "0") {
    cachedConfig = { enabled: false, publicKey: "", subject: "", source: "disabled" };
    return cachedConfig;
  }

  const subject = String(process.env.WEB_PUSH_VAPID_SUBJECT || "mailto:clone-chat@example.com").trim();
  const envPublicKey = String(process.env.WEB_PUSH_VAPID_PUBLIC_KEY || "").trim();
  const envPrivateKey = String(process.env.WEB_PUSH_VAPID_PRIVATE_KEY || "").trim();
  const keysFile = process.env.WEB_PUSH_VAPID_FILE
    ? path.resolve(ROOT, process.env.WEB_PUSH_VAPID_FILE)
    : DEFAULT_KEYS_FILE;
  let keys = null;
  let source = "environment";

  if (envPublicKey && envPrivateKey) {
    keys = { publicKey: envPublicKey, privateKey: envPrivateKey };
  } else {
    source = "private-data-file";
    keys = readVapidKeys(keysFile);
    if (!keys) {
      keys = webPush.generateVAPIDKeys();
      fs.mkdirSync(path.dirname(keysFile), { recursive: true });
      fs.writeFileSync(keysFile, JSON.stringify({
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        createdAt: new Date().toISOString(),
      }, null, 2), { encoding: "utf8", mode: 0o600 });
    }
  }

  webPush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  cachedConfig = {
    enabled: true,
    publicKey: keys.publicKey,
    subject,
    source,
  };
  return cachedConfig;
}

export function webPushPublicConfig() {
  const config = initializeWebPush();
  return {
    enabled: config.enabled,
    publicKey: config.publicKey,
  };
}

export function createPrivacyPushPayload(message = {}) {
  const messageId = String(message.id || "").trim();
  return {
    title: "新消息",
    body: "收到一条新消息",
    messageId,
    personaId: getPersonaId(),
    url: messageId ? `/#message=${encodeURIComponent(messageId)}` : "/",
    tag: messageId ? `message-${messageId}` : `message-${Date.now()}`,
  };
}

export function createTestPushPayload() {
  const messageId = `test_${Date.now()}`;
  return {
    title: "测试通知",
    body: "通知连接正常",
    messageId,
    personaId: getPersonaId(),
    url: "/chat-info.html",
    tag: messageId,
  };
}

export async function sendWebPush(subscription, payload, {
  proxy = "",
  ttl = 24 * 60 * 60,
} = {}) {
  const config = initializeWebPush();
  if (!config.enabled) return { skipped: "disabled" };
  const options = {
    TTL: Math.max(60, Math.min(7 * 24 * 60 * 60, Number(ttl) || 24 * 60 * 60)),
    urgency: "high",
    timeout: 20_000,
  };
  const proxyUrl = String(proxy || "").trim();
  if (proxyUrl) options.proxy = proxyUrl;
  return webPush.sendNotification(subscription, JSON.stringify(payload), options);
}

export function isExpiredPushSubscriptionError(error) {
  return [404, 410].includes(Number(error?.statusCode || error?.status || 0));
}

export function describeWebPushError(error) {
  const statusCode = Number(error?.statusCode || error?.status || 0);
  const bodyText = Buffer.isBuffer(error?.body)
    ? error.body.toString("utf8")
    : String(error?.body || "").trim();
  let reason = "";
  try {
    reason = String(JSON.parse(bodyText || "{}")?.reason || "");
  } catch {
    reason = bodyText.slice(0, 160);
  }
  const headers = error?.headers && typeof error.headers === "object" ? error.headers : {};
  return {
    statusCode,
    reason,
    apnsId: String(headers["apns-id"] || headers["Apns-Id"] || ""),
    message: String(error?.message || error || "Web Push 发送失败"),
  };
}

export function requiresPushResubscription(error) {
  const details = describeWebPushError(error);
  return [404, 410].includes(details.statusCode) || details.reason === "VapidPkHashMismatch";
}

function readVapidKeys(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const publicKey = String(parsed.publicKey || "").trim();
    const privateKey = String(parsed.privateKey || "").trim();
    return publicKey && privateKey ? { publicKey, privateKey } : null;
  } catch {
    return null;
  }
}
