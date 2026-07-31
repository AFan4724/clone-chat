import {
  appendAgentTraceRow,
  getKv,
  loadAgentTraceRows,
  setKv,
} from "../runtime-db.js";
import { personaKvKey } from "../persona-context.js";

function stableId(prefix = "trace") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function defaultNotes() {
  return {
    updatedAt: null,
    stableFacts: [],
    corrections: [],
    recentIssues: [],
    guardStats: {
      genericBlocked: 0,
      voiceForced: 0,
      stickerBlocked: 0,
    },
  };
}

export function loadAgentNotes() {
  const key = personaKvKey("agent_notes");
  const notes = getKv(key, null) || getKv("agent_notes", null) || defaultNotes();
  if (!getKv(key, null)) setKv(key, notes);
  return {
    ...defaultNotes(),
    ...notes,
    guardStats: { ...defaultNotes().guardStats, ...(notes.guardStats || {}) },
  };
}

export function saveAgentNotes(notes) {
  const next = {
    ...defaultNotes(),
    ...(notes || {}),
    updatedAt: new Date().toISOString(),
  };
  setKv(personaKvKey("agent_notes"), next);
  return next;
}

export function mergeAgentNotes(patch = {}) {
  const notes = loadAgentNotes();
  const next = {
    ...notes,
    ...patch,
    guardStats: { ...(notes.guardStats || {}), ...(patch.guardStats || {}) },
  };
  return saveAgentNotes(next);
}

export function rememberAgentIssue(issue) {
  if (!issue) return loadAgentNotes();
  const notes = loadAgentNotes();
  const recentIssues = [
    ...(notes.recentIssues || []),
    { ...issue, createdAt: new Date().toISOString() },
  ].slice(-80);
  return saveAgentNotes({ ...notes, recentIssues });
}

export function rememberAgentCorrection(entry) {
  const detail = String(entry?.detail || "").trim();
  const correctedText = String(entry?.correctedText || "").trim();
  const kind = String(entry?.kind || "不像").trim();
  if (!detail && !correctedText && !kind) return loadAgentNotes();
  const notes = loadAgentNotes();
  const corrections = [
    ...(notes.corrections || []),
    {
      kind,
      detail,
      correctedText,
      createdAt: new Date().toISOString(),
    },
  ].filter((x) => x.detail || x.correctedText || x.kind).slice(-80);
  return saveAgentNotes({ ...notes, corrections });
}

export function bumpGuardStat(key, amount = 1) {
  const notes = loadAgentNotes();
  const guardStats = { ...(notes.guardStats || {}) };
  guardStats[key] = Number(guardStats[key] || 0) + amount;
  return saveAgentNotes({ ...notes, guardStats });
}

export function trimForTrace(value, depth = 0, keyName = "", parent = null) {
  if (value == null) return value;
  if (typeof value === "string") {
    if (keyName === "content" && parent?.type === "reasoning_item") return value;
    return value.length > 1600 ? value.slice(0, 1600) + "…" : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const items = keyName === "runtimeEvents" ? value.slice(-80) : value.slice(0, 30);
    return items.map((item) => trimForTrace(item, depth + 1, keyName, value));
  }
  if (typeof value === "object") {
    if (depth > 4) return "[Object]";
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (/api[_-]?key|token|secret|password/i.test(key)) continue;
      out[key] = trimForTrace(val, depth + 1, key, value);
    }
    return out;
  }
  return String(value);
}

export function appendAgentTrace(entry) {
  const id = entry?.id || stableId();
  const payload = trimForTrace({
    id,
    createdAt: new Date().toISOString(),
    ...entry,
  });
  return appendAgentTraceRow(payload);
}

export function loadAgentTraces(limit = 30) {
  return loadAgentTraceRows(limit);
}
