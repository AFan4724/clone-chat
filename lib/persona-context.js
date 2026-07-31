import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function getPersonaId() {
  const configured = String(process.env.PERSONA_ID || "default").trim();
  return SAFE_ID.test(configured) ? configured : "default";
}

export function getPersonaNames() {
  const personaName = String(
    process.env.PERSONA_NAME ||
    process.env.PERSONA_DISPLAY_NAME ||
    process.env.HER_NAME ||
    "对方",
  ).trim() || "对方";
  const userName = String(
    process.env.USER_NAME ||
    process.env.USER_DISPLAY_NAME ||
    process.env.ME_NAME ||
    "我",
  ).trim() || "我";
  return {
    personaName,
    userName,
    personaDisplayName: String(
      process.env.PERSONA_DISPLAY_NAME ||
      process.env.HER_NAME ||
      personaName,
    ).trim() || personaName,
    userDisplayName: String(
      process.env.USER_DISPLAY_NAME ||
      process.env.ME_NAME ||
      userName,
    ).trim() || userName,
  };
}

export function personaKvKey(key, personaId = getPersonaId()) {
  return `persona:${personaId}:${String(key || "").trim()}`;
}

export function toCanonicalRole(sender) {
  const value = String(sender || "").trim().toLowerCase();
  if (["me", "user", "self"].includes(value)) return "user";
  if (["her", "persona", "assistant"].includes(value)) return "persona";
  return value || "unknown";
}

export function toLegacySender(role) {
  return toCanonicalRole(role) === "user" ? "me" : "her";
}

export function personaPrivatePath(filename) {
  const safeName = path.basename(String(filename || ""));
  return path.join(ROOT, "persona", safeName);
}

export function readPersonaPrivateText(filename) {
  const file = personaPrivatePath(filename);
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  } catch {
    return "";
  }
}

export function readVoiceImitationGuide() {
  const configured = String(process.env.PERSONA_VOICE_GUIDE_FILE || "").trim();
  const file = configured
    ? path.resolve(ROOT, configured)
    : personaPrivatePath("voice-imitation.md");
  try {
    if (!fs.existsSync(file)) return "";
    return sanitizePrivateGuide(fs.readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}

function sanitizePrivateGuide(value) {
  return String(value || "")
    .split(/\r?\n/)
    .filter((line) => !/(api[_ -]?key|authorization|bearer|secret|token)\s*[:=]/i.test(line))
    .join("\n")
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, "[已隐藏密钥]")
    .trim()
    .slice(0, 12_000);
}
