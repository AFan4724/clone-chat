import {
  clearSessionRows,
  findSessionRow,
  loadSessionRows,
  upsertSessionRows,
} from "./runtime-db.js";
import { getPersonaId, toCanonicalRole, toLegacySender } from "./persona-context.js";

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix = "m") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeMessage(message) {
  const createdAt = message.createdAt || nowIso();
  const role = toCanonicalRole(message.role || message.sender || "persona");
  return {
    id: message.id || newId(role === "persona" ? "h" : "u"),
    personaId: message.personaId || getPersonaId(),
    createdAt,
    time: message.time || createdAt,
    role,
    sender: toLegacySender(role),
    type: message.type || "text",
    text: message.text || "",
    transcript: message.transcript || "",
    mediaUrl: message.mediaUrl || "",
    mediaSrc: message.mediaSrc || "",
    duration: Number(message.duration || 0),
    status: message.status || "sent",
    source: message.source || "ai",
    meta: message.meta || {},
  };
}

export function loadSession(limit = 300) {
  return loadSessionRows(limit).map(normalizeMessage);
}

export function findSessionMessage(id) {
  const target = String(id || "").trim();
  if (!target) return null;
  const row = findSessionRow(target);
  return row ? normalizeMessage(row) : null;
}

export function appendSession(messages) {
  const arr = (Array.isArray(messages) ? messages : [messages]).map(normalizeMessage);
  upsertSessionRows(arr);
  return arr;
}

export function updateSessionMessage(id, patch = {}) {
  const target = String(id || "").trim();
  if (!target) return null;
  const current = findSessionMessage(target);
  const updated = normalizeMessage({
    ...(current || {}),
    ...patch,
    id: target,
    meta: { ...(current?.meta || {}), ...(patch.meta || {}) },
  });
  upsertSessionRows([updated]);
  return updated;
}

export function clearSession() {
  clearSessionRows();
}

export function messageToModelText(message) {
  const m = normalizeMessage(message);
  if (m.type === "voice") return `[语音消息] ${m.transcript || m.text}`.trim();
  if (m.type === "sticker") return m.text || "[动画表情]";
  if (m.type === "image") return m.text ? `[图片] ${m.text}` : "[图片消息]";
  if (m.type === "video") return m.text ? `[视频] ${m.text}` : "[视频]";
  return m.text || "";
}

export function sessionToModelHistory(limit = 80) {
  return loadSession(limit)
    .filter((m) => m.sender === "me" || m.sender === "her")
    .map((m) => ({
      role: m.sender === "me" ? "user" : "assistant",
      content: messageToModelText(m),
    }))
    .filter((m) => m.content);
}
