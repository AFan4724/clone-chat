import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { getPersonaId, personaKvKey, toCanonicalRole, toLegacySender } from "./persona-context.js";
import { personaMediaUrl } from "./persona-media.js";
import { attachRecordTimeContext, getAppTimeZone } from "./time-context.js";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const DEFAULT_DB_FILE = path.join(DATA_DIR, "chat-runtime.db");
const DB_FILE = process.env.RUNTIME_DB_FILE
  ? path.resolve(ROOT, process.env.RUNTIME_DB_FILE)
  : DEFAULT_DB_FILE;

let dbInstance = null;
let dbDriver = "";
let schemaReady = false;
let importsChecked = false;
let importing = false;
const caches = new Map();

export function runtimeDbPath() {
  return DB_FILE;
}

export function getDb() {
  const db = getRawDb();
  ensureRuntimeImports();
  return db;
}

export function getDbDriver() {
  getRawDb();
  return dbDriver;
}

function getRawDb() {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  dbInstance = openDatabase(DB_FILE);
  applyPragmas(dbInstance);
  ensureSchema(dbInstance);
  return dbInstance;
}

function openDatabase(file) {
  try {
    const BetterSqlite3 = require("better-sqlite3");
    dbDriver = "better-sqlite3";
    return new BetterSqlite3(file);
  } catch (betterErr) {
    suppressNodeSqliteExperimentalWarning();
    const sqlite = require("node:sqlite");
    dbDriver = "node:sqlite-fallback";
    const db = new sqlite.DatabaseSync(file);
    db.__betterSqlite3LoadError = String(betterErr?.message || betterErr);
    return db;
  }
}

function suppressNodeSqliteExperimentalWarning() {
  if (process.__cloneChatSqliteWarningPatched) return;
  const originalEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = (warning, ...args) => {
    const text = typeof warning === "string" ? warning : warning?.message || "";
    const type = typeof args[0] === "string" ? args[0] : "";
    if (type === "ExperimentalWarning" && /SQLite is an experimental feature/i.test(text)) return;
    return originalEmitWarning(warning, ...args);
  };
  process.__cloneChatSqliteWarningPatched = true;
}

function applyPragmas(db) {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

function bindParams(params = {}) {
  if (dbDriver !== "better-sqlite3") return params;
  const normalized = { ...params };
  for (const [key, value] of Object.entries(params)) {
    if (/^[$:@]/.test(key)) normalized[key.slice(1)] = value;
  }
  return normalized;
}

function ensureSchema(db) {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      valueJson TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      createdAt TEXT NOT NULL,
      time TEXT NOT NULL,
      sender TEXT NOT NULL,
      type TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      transcript TEXT NOT NULL DEFAULT '',
      mediaUrl TEXT NOT NULL DEFAULT '',
      mediaSrc TEXT NOT NULL DEFAULT '',
      duration REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'sent',
      source TEXT NOT NULL DEFAULT 'ai',
      metaJson TEXT NOT NULL DEFAULT '{}',
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_createdAt ON messages(createdAt);
    CREATE INDEX IF NOT EXISTS idx_messages_sender_createdAt ON messages(sender, createdAt);
    CREATE TABLE IF NOT EXISTS chat_records (
      id TEXT PRIMARY KEY,
      recordIndex INTEGER UNIQUE,
      t INTEGER,
      time TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL DEFAULT '',
      sender TEXT NOT NULL DEFAULT '',
      senderName TEXT NOT NULL DEFAULT '',
      avatarSrc TEXT NOT NULL DEFAULT '',
      avatarUrl TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'text',
      text TEXT NOT NULL DEFAULT '',
      transcript TEXT NOT NULL DEFAULT '',
      mediaSrc TEXT NOT NULL DEFAULT '',
      mediaUrl TEXT NOT NULL DEFAULT '',
      duration REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'archive',
      localTimeText TEXT NOT NULL DEFAULT '',
      hour INTEGER,
      weekday TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT '',
      metaJson TEXT NOT NULL DEFAULT '{}',
      rawJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_chat_records_recordIndex ON chat_records(recordIndex);
    CREATE INDEX IF NOT EXISTS idx_chat_records_sender_index ON chat_records(sender, recordIndex);
    CREATE INDEX IF NOT EXISTS idx_chat_records_type_index ON chat_records(type, recordIndex);
    CREATE INDEX IF NOT EXISTS idx_chat_records_time ON chat_records(time);
    CREATE TABLE IF NOT EXISTS memory_records (
      id TEXT PRIMARY KEY,
      recordIndex INTEGER UNIQUE,
      time TEXT NOT NULL DEFAULT '',
      sender TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'text',
      text TEXT NOT NULL DEFAULT '',
      localTimeText TEXT NOT NULL DEFAULT '',
      hour INTEGER,
      weekday TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT '',
      rawJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_memory_records_recordIndex ON memory_records(recordIndex);
    CREATE INDEX IF NOT EXISTS idx_memory_records_sender_index ON memory_records(sender, recordIndex);
    CREATE TABLE IF NOT EXISTS style_examples (
      id TEXT PRIMARY KEY,
      t TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      userText TEXT NOT NULL DEFAULT '',
      herJson TEXT NOT NULL DEFAULT '[]',
      typesJson TEXT NOT NULL DEFAULT '[]',
      searchText TEXT NOT NULL DEFAULT '',
      rawJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_style_examples_category ON style_examples(category);
    CREATE TABLE IF NOT EXISTS behavior_profiles (
      key TEXT PRIMARY KEY,
      generatedAt TEXT NOT NULL DEFAULT '',
      valueJson TEXT NOT NULL DEFAULT '{}',
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stickers (
      stickerId TEXT PRIMARY KEY,
      owner TEXT NOT NULL DEFAULT 'her',
      filename TEXT NOT NULL DEFAULT '',
      src TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      alt TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      token TEXT NOT NULL DEFAULT '',
      herCount INTEGER NOT NULL DEFAULT 0,
      meCount INTEGER NOT NULL DEFAULT 0,
      totalCount INTEGER NOT NULL DEFAULT 0,
      firstTime TEXT NOT NULL DEFAULT '',
      lastTime TEXT NOT NULL DEFAULT '',
      md5 TEXT NOT NULL DEFAULT '',
      contextsJson TEXT NOT NULL DEFAULT '[]',
      tagsJson TEXT NOT NULL DEFAULT '[]',
      labelsJson TEXT NOT NULL DEFAULT '[]',
      keywordsJson TEXT NOT NULL DEFAULT '[]',
      visualJson TEXT NOT NULL DEFAULT '{}',
      fingerprintJson TEXT NOT NULL DEFAULT '{}',
      searchText TEXT NOT NULL DEFAULT '',
      rawJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_stickers_owner_label ON stickers(owner, label);
    CREATE INDEX IF NOT EXISTS idx_stickers_herCount ON stickers(herCount);
    CREATE TABLE IF NOT EXISTS agent_traces (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      createdAt TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT '',
      inputType TEXT NOT NULL DEFAULT '',
      userText TEXT NOT NULL DEFAULT '',
      payloadJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_agent_traces_createdAt ON agent_traces(createdAt);
    CREATE TABLE IF NOT EXISTS feedback (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      createdAt TEXT NOT NULL,
      messageId TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      correctedText TEXT NOT NULL DEFAULT '',
      messageJson TEXT NOT NULL DEFAULT '{}',
      payloadJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_createdAt ON feedback(createdAt);
    CREATE INDEX IF NOT EXISTS idx_feedback_messageId ON feedback(messageId);
    CREATE TABLE IF NOT EXISTS reply_jobs (
      id TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      firstAt TEXT NOT NULL,
      dueAt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      messageIdsJson TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0,
      lockedAt TEXT NOT NULL DEFAULT '',
      traceId TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      resultJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_reply_jobs_status_dueAt ON reply_jobs(status, dueAt);
    CREATE TABLE IF NOT EXISTS delivery_outbox (
      id TEXT PRIMARY KEY,
      jobId TEXT NOT NULL DEFAULT '',
      seqInJob INTEGER NOT NULL DEFAULT 0,
      messageId TEXT NOT NULL UNIQUE,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      dueAt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      lockedAt TEXT NOT NULL DEFAULT '',
      deliveredAt TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      messageJson TEXT NOT NULL DEFAULT '{}',
      metaJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_outbox_status_dueAt ON delivery_outbox(status, dueAt);
    CREATE INDEX IF NOT EXISTS idx_delivery_outbox_jobId ON delivery_outbox(jobId);
    CREATE TABLE IF NOT EXISTS runtime_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      createdAt TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      traceId TEXT NOT NULL DEFAULT '',
      outboxId TEXT NOT NULL DEFAULT '',
      payloadJson TEXT NOT NULL DEFAULT '{}',
      personaId TEXT NOT NULL DEFAULT 'default'
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_events_scope_createdAt
      ON runtime_events(scope, createdAt);
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      deviceId TEXT NOT NULL DEFAULT '',
      userAgent TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      personaId TEXT NOT NULL DEFAULT 'default',
      UNIQUE(personaId, endpoint)
    );
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_persona_device
      ON push_subscriptions(personaId, deviceId);
  `);
  migratePersonaBoundary(db);
  ensureConversationEventSchema(db);
  setMetaInternal("schema_version", "4");
  schemaReady = true;
}

function migratePersonaBoundary(db) {
  const tables = [
    "messages",
    "chat_records",
    "memory_records",
    "style_examples",
    "behavior_profiles",
    "stickers",
    "agent_traces",
    "feedback",
    "reply_jobs",
    "delivery_outbox",
    "runtime_events",
    "push_subscriptions",
  ];
  for (const table of tables) ensureColumn(db, table, "personaId", "TEXT NOT NULL DEFAULT 'default'");
  const personaId = getPersonaId();
  for (const table of tables) {
    db.prepare(`UPDATE ${table} SET personaId = ? WHERE personaId = '' OR personaId IS NULL`).run(personaId);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_persona_seq ON messages(personaId, seq);
    CREATE INDEX IF NOT EXISTS idx_chat_records_persona_index ON chat_records(personaId, recordIndex);
    CREATE INDEX IF NOT EXISTS idx_memory_records_persona_index ON memory_records(personaId, recordIndex);
    CREATE INDEX IF NOT EXISTS idx_agent_traces_persona_createdAt ON agent_traces(personaId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_feedback_persona_createdAt ON feedback(personaId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_reply_jobs_persona_status_dueAt ON reply_jobs(personaId, status, dueAt);
    CREATE INDEX IF NOT EXISTS idx_delivery_outbox_persona_status_dueAt ON delivery_outbox(personaId, status, dueAt);
    CREATE INDEX IF NOT EXISTS idx_runtime_events_persona_scope_seq ON runtime_events(personaId, scope, seq);
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_persona_device ON push_subscriptions(personaId, deviceId);
  `);
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((item) => item.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function ensureConversationEventSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId TEXT NOT NULL UNIQUE,
      personaId TEXT NOT NULL,
      sourceKind TEXT NOT NULL,
      sourceId TEXT NOT NULL,
      recordIndex INTEGER,
      occurredAt TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      text TEXT NOT NULL DEFAULT '',
      contentHash TEXT NOT NULL DEFAULT '',
      metaJson TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_events_persona_time
      ON conversation_events(personaId, occurredAt, seq);
    CREATE INDEX IF NOT EXISTS idx_conversation_events_persona_source_time
      ON conversation_events(personaId, sourceKind, occurredAt, seq);
    CREATE INDEX IF NOT EXISTS idx_conversation_events_persona_role
      ON conversation_events(personaId, role, type);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_events_source
      ON conversation_events(personaId, sourceKind, sourceId);
  `);
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS conversation_events_fts USING fts5(text, tokenize='trigram')");
  } catch {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS conversation_events_fts USING fts5(text, tokenize='unicode61')");
  }
}

function syncConversationEvents() {
  const db = getRawDb();
  const personaId = getPersonaId();
  db.prepare(`
    INSERT INTO conversation_events(
      eventId, personaId, sourceKind, sourceId, recordIndex, occurredAt, role, type, text, contentHash, metaJson
    )
    SELECT
      'archive:' || id,
      personaId,
      'archive',
      id,
      recordIndex,
      COALESCE(NULLIF(createdAt, ''), time, ''),
      CASE WHEN lower(sender) IN ('me', 'user', 'self') THEN 'user' ELSE 'persona' END,
      type,
      CASE WHEN type = 'voice' AND transcript <> '' THEN transcript ELSE text END,
      printf('%d:%s', length(CASE WHEN type = 'voice' AND transcript <> '' THEN transcript ELSE text END),
        substr(CASE WHEN type = 'voice' AND transcript <> '' THEN transcript ELSE text END, 1, 256)),
      json_object('source', source, 'time', time, 'localTimeText', localTimeText)
    FROM chat_records
    WHERE personaId = ?
    ON CONFLICT(eventId) DO UPDATE SET
      recordIndex=excluded.recordIndex,
      occurredAt=excluded.occurredAt,
      role=excluded.role,
      type=excluded.type,
      text=excluded.text,
      contentHash=excluded.contentHash,
      metaJson=excluded.metaJson
  `).run(personaId);
  db.prepare(`
    INSERT INTO conversation_events(
      eventId, personaId, sourceKind, sourceId, recordIndex, occurredAt, role, type, text, contentHash, metaJson
    )
    SELECT
      'runtime:' || id,
      personaId,
      'runtime',
      id,
      seq,
      COALESCE(NULLIF(createdAt, ''), time, ''),
      CASE WHEN lower(sender) IN ('me', 'user', 'self') THEN 'user' ELSE 'persona' END,
      type,
      CASE WHEN type = 'voice' AND transcript <> '' THEN transcript ELSE text END,
      printf('%d:%s', length(CASE WHEN type = 'voice' AND transcript <> '' THEN transcript ELSE text END),
        substr(CASE WHEN type = 'voice' AND transcript <> '' THEN transcript ELSE text END, 1, 256)),
      json_object('source', source, 'status', status)
    FROM messages
    WHERE personaId = ? AND status = 'sent'
    ON CONFLICT(eventId) DO UPDATE SET
      recordIndex=excluded.recordIndex,
      occurredAt=excluded.occurredAt,
      role=excluded.role,
      type=excluded.type,
      text=excluded.text,
      contentHash=excluded.contentHash,
      metaJson=excluded.metaJson
  `).run(personaId);
  db.prepare(`
    INSERT INTO conversation_events_fts(rowid, text)
    SELECT seq, text
    FROM conversation_events
    WHERE personaId = ?
      AND trim(text) <> ''
      AND seq NOT IN (SELECT rowid FROM conversation_events_fts)
  `).run(personaId);
}

function upsertConversationEventForMessage(db, message = {}) {
  const m = normalizeMessageLike(message);
  if (m.status !== "sent") return;
  const eventId = `runtime:${m.id}`;
  const text = m.type === "voice" ? String(m.transcript || m.text || "") : String(m.text || "");
  const existing = db.prepare("SELECT seq, text FROM conversation_events WHERE eventId = ?").get(eventId);
  db.prepare(`
    INSERT INTO conversation_events(
      eventId, personaId, sourceKind, sourceId, recordIndex, occurredAt, role, type, text, contentHash, metaJson
    ) VALUES(
      $eventId, $personaId, 'runtime', $sourceId, NULL, $occurredAt, $role, $type, $text, $contentHash, $metaJson
    )
    ON CONFLICT(eventId) DO UPDATE SET
      occurredAt=excluded.occurredAt,
      role=excluded.role,
      type=excluded.type,
      text=excluded.text,
      contentHash=excluded.contentHash,
      metaJson=excluded.metaJson
  `).run(bindParams({
    $eventId: eventId,
    $personaId: getPersonaId(),
    $sourceId: String(m.id),
    $occurredAt: String(m.createdAt || m.time || ""),
    $role: toCanonicalRole(m.sender),
    $type: String(m.type || "text"),
    $text: text,
    $contentHash: sha1(text),
    $metaJson: stringifyJson({ source: m.source, status: m.status }),
  }));
  const row = db.prepare("SELECT seq FROM conversation_events WHERE eventId = ?").get(eventId);
  if (!row || !text.trim()) return;
  if (existing && existing.text !== text) {
    db.prepare("DELETE FROM conversation_events_fts WHERE rowid = ?").run(existing.seq);
  }
  db.prepare("INSERT OR IGNORE INTO conversation_events_fts(rowid, text) VALUES(?, ?)").run(row.seq, text);
}

function deleteConversationEvent(db, eventId) {
  const row = db.prepare("SELECT seq FROM conversation_events WHERE eventId = ?").get(String(eventId));
  if (!row) return;
  db.prepare("DELETE FROM conversation_events_fts WHERE rowid = ?").run(row.seq);
  db.prepare("DELETE FROM conversation_events WHERE seq = ?").run(row.seq);
}

export function ensureRuntimeImports() {
  if (importsChecked || importing) return;
  importing = true;
  try {
    importSourceFilesIfNeeded();
    importsChecked = true;
  } finally {
    importing = false;
  }
}

function importSourceFilesIfNeeded() {
  importMessagesIfNeeded();
  importChatRecordsIfNeeded();
  importMemoryRecordsIfNeeded();
  importStickersIfNeeded();
  importStickerIndexIfNeeded();
  importJsonToKvIfNeeded("sticker_vision_labels", path.join(DATA_DIR, "sticker-vision-labels.json"));
  importStyleExamplesIfNeeded();
  importJsonToKvIfNeeded("style_profile", path.join(DATA_DIR, "style-profile.json"));
  importJsonToBehaviorProfileIfNeeded("behavior_distill", path.join(DATA_DIR, "behavior-distill.json"));
  importJsonToBehaviorProfileIfNeeded("habits", path.join(DATA_DIR, "habits.json"));
  importJsonToKvIfNeeded("agent_notes", path.join(DATA_DIR, "agent-notes.json"));
  importJsonToKvIfNeeded("conversation_state", path.join(DATA_DIR, "conversation-state.json"));
  importAgentTracesIfNeeded();
  importFeedbackIfNeeded();
  syncConversationEvents();
}

function importMessagesIfNeeded() {
  const file = path.join(DATA_DIR, "ai-session.jsonl");
  if (!needsFileImport("ai_session", file)) return;
  const rows = readJsonl(file);
  const stmt = getRawDb().prepare(`
    INSERT INTO messages(id, createdAt, time, sender, type, text, transcript, mediaUrl, mediaSrc, duration, status, source, metaJson, updatedAt, personaId)
    VALUES($id, $createdAt, $time, $sender, $type, $text, $transcript, $mediaUrl, $mediaSrc, $duration, $status, $source, $metaJson, $updatedAt, $personaId)
    ON CONFLICT(id) DO UPDATE SET
      createdAt=excluded.createdAt, time=excluded.time, sender=excluded.sender, type=excluded.type,
      text=excluded.text, transcript=excluded.transcript, mediaUrl=excluded.mediaUrl, mediaSrc=excluded.mediaSrc,
      duration=excluded.duration, status=excluded.status, source=excluded.source, metaJson=excluded.metaJson,
      updatedAt=excluded.updatedAt
  `);
  runInTransaction(() => {
    for (const raw of rows) stmt.run(messageParams(normalizeMessageLike(raw)));
    markFileImported("ai_session", file, { rows: rows.length });
  });
}

function importChatRecordsIfNeeded() {
  const file = path.join(DATA_DIR, "history.rich.jsonl");
  if (!needsFileImport("history_rich", file)) return;
  const rows = readJsonl(file);
  const stmt = getRawDb().prepare(`
    INSERT OR REPLACE INTO chat_records(
      id, recordIndex, t, time, createdAt, sender, senderName, avatarSrc, avatarUrl, type, text, transcript,
      mediaSrc, mediaUrl, duration, source, localTimeText, hour, weekday, timezone, metaJson, rawJson, personaId
    ) VALUES(
      $id, $recordIndex, $t, $time, $createdAt, $sender, $senderName, $avatarSrc, $avatarUrl, $type, $text, $transcript,
      $mediaSrc, $mediaUrl, $duration, $source, $localTimeText, $hour, $weekday, $timezone, $metaJson, $rawJson, $personaId
    )
  `);
  runInTransaction(() => {
    getRawDb().prepare("DELETE FROM chat_records WHERE personaId = ?").run(getPersonaId());
    let i = 0;
    for (const raw of rows) {
      i++;
      const r = attachRecordTimeContext(raw || {});
      stmt.run(bindParams({
        $id: String(r.id || `archive_${r.index || i}`),
        $recordIndex: finiteInt(r.index, i),
        $t: finiteIntOrNull(r.t),
        $time: String(r.time || ""),
        $createdAt: String(r.createdAt || ""),
        $sender: String(r.sender || ""),
        $senderName: String(r.senderName || ""),
        $avatarSrc: String(r.avatarSrc || ""),
        $avatarUrl: String(r.avatarUrl || ""),
        $type: String(r.type || "text"),
        $text: displayRecordText(r),
        $transcript: String(r.transcript || ""),
        $mediaSrc: String(r.mediaSrc || ""),
        $mediaUrl: String(r.mediaUrl || ""),
        $duration: Number(r.duration || 0),
        $source: String(r.source || "archive"),
        $localTimeText: String(r.localTimeText || ""),
        $hour: finiteIntOrNull(r.hour),
        $weekday: String(r.weekday || ""),
        $timezone: String(r.timezone || getAppTimeZone()),
        $metaJson: stringifyJson(r.meta || {}),
        $rawJson: stringifyJson(raw || {}),
        $personaId: getPersonaId(),
      }));
    }
    markFileImported("history_rich", file, { rows: rows.length });
  });
  caches.delete(`chat_records:${getPersonaId()}`);
}

function importMemoryRecordsIfNeeded() {
  const file = path.join(DATA_DIR, "history.jsonl");
  if (!needsFileImport("history_slim", file)) return;
  const rows = readJsonl(file);
  const stmt = getRawDb().prepare(`
    INSERT OR REPLACE INTO memory_records(
      id, recordIndex, time, sender, type, text, localTimeText, hour, weekday, timezone, rawJson, personaId
    ) VALUES(
      $id, $recordIndex, $time, $sender, $type, $text, $localTimeText, $hour, $weekday, $timezone, $rawJson, $personaId
    )
  `);
  runInTransaction(() => {
    getRawDb().prepare("DELETE FROM memory_records WHERE personaId = ?").run(getPersonaId());
    let i = 0;
    for (const raw of rows) {
      i++;
      const r = attachRecordTimeContext(raw || {});
      stmt.run(bindParams({
        $id: `slim_${sha1(`history_slim|${i}|${r.time || ""}|${r.sender || ""}|${r.text || ""}`)}`,
        $recordIndex: i,
        $time: String(r.time || ""),
        $sender: String(r.sender || ""),
        $type: String(r.type || "text"),
        $text: String(r.text || r.transcript || ""),
        $localTimeText: String(r.localTimeText || ""),
        $hour: finiteIntOrNull(r.hour),
        $weekday: String(r.weekday || ""),
        $timezone: String(r.timezone || getAppTimeZone()),
        $rawJson: stringifyJson(raw || {}),
        $personaId: getPersonaId(),
      }));
    }
    markFileImported("history_slim", file, { rows: rows.length });
  });
  caches.delete(`memory_records:${getPersonaId()}`);
}

function importStickersIfNeeded() {
  const file = path.join(DATA_DIR, "stickers.json");
  if (!needsFileImport("stickers", file)) return;
  const rawData = readJson(file, []);
  const rows = Array.isArray(rawData) ? rawData : rawData.items || [];
  const index = readJson(path.join(DATA_DIR, "sticker-index.json"), null);
  const byId = new Map((index?.items || []).map((item) => [String(item.stickerId || item.id || ""), item]));
  const stmt = getRawDb().prepare(`
    INSERT OR REPLACE INTO stickers(
      stickerId, owner, filename, src, url, alt, label, token, herCount, meCount, totalCount, firstTime, lastTime, md5,
      contextsJson, tagsJson, labelsJson, keywordsJson, visualJson, fingerprintJson, searchText, rawJson, personaId
    ) VALUES(
      $stickerId, $owner, $filename, $src, $url, $alt, $label, $token, $herCount, $meCount, $totalCount, $firstTime, $lastTime, $md5,
      $contextsJson, $tagsJson, $labelsJson, $keywordsJson, $visualJson, $fingerprintJson, $searchText, $rawJson, $personaId
    )
  `);
  runInTransaction(() => {
    getRawDb().prepare("DELETE FROM stickers WHERE personaId = ?").run(getPersonaId());
    for (const raw of rows) {
      const stickerId = String(raw.id || raw.stickerId || path.basename(raw.src || raw.filename || "", path.extname(raw.src || raw.filename || ""))).trim();
      if (!stickerId) continue;
      const idx = byId.get(stickerId) || {};
      const fingerprint = idx.fingerprint || raw.fingerprint || {};
      const label = String(idx.label || raw.semantic || raw.label || "日常");
      const contexts = arrayValue(idx.contexts, raw.contexts);
      const labels = arrayValue(idx.labels, [label, ...(raw.tags || [])]);
      const keywords = arrayValue(idx.keywords, labels);
      const visual = idx.visual || raw.visual || {};
      const searchText = String(idx.searchText || `${label} ${labels.join(" ")} ${keywords.join(" ")} ${contexts.join(" ")}`).trim();
      stmt.run(bindParams({
        $stickerId: stickerId,
        $owner: String(idx.owner || (Number(raw.herCount || 0) > 0 ? "her" : "me")),
        $filename: String(idx.filename || raw.filename || path.basename(raw.src || "")),
        $src: String(idx.src || raw.src || ""),
        $url: String(idx.url || raw.url || personaMediaUrl(raw.src || "")),
        $alt: String(idx.alt || raw.alt || ""),
        $label: label,
        $token: String(idx.token || raw.token || `[表情:${label || "日常"}]`),
        $herCount: finiteInt(raw.herCount ?? idx.herCount ?? raw.count, 0),
        $meCount: finiteInt(raw.meCount, 0),
        $totalCount: finiteInt(raw.count ?? idx.herCount ?? raw.herCount, 0),
        $firstTime: String(raw.firstTime || idx.firstTime || ""),
        $lastTime: String(raw.lastTime || idx.lastTime || ""),
        $md5: String(fingerprint.md5 || raw.md5 || ""),
        $contextsJson: stringifyJson(contexts),
        $tagsJson: stringifyJson(arrayValue(raw.tags, [])),
        $labelsJson: stringifyJson(labels),
        $keywordsJson: stringifyJson(keywords),
        $visualJson: stringifyJson(visual),
        $fingerprintJson: stringifyJson(fingerprint),
        $searchText: searchText,
        $rawJson: stringifyJson({ ...raw, index: idx }),
        $personaId: getPersonaId(),
      }));
    }
    markFileImported("stickers", file, { rows: rows.length });
  });
  caches.delete(`stickers:${getPersonaId()}`);
}

function importStickerIndexIfNeeded() {
  const file = path.join(DATA_DIR, "sticker-index.json");
  if (!needsFileImport("sticker_index", file)) return;
  const data = readJson(file, null);
  const key = personaKvKey("sticker_index");
  if (data) setKvInternal(key, data);
  markFileImported("sticker_index", file, { rows: data?.items?.length || 0 });
  caches.delete(`sticker_index:${getPersonaId()}`);
}

function importStyleExamplesIfNeeded() {
  const file = path.join(DATA_DIR, "style-pairs.json");
  if (!needsFileImport("style_pairs", file)) return;
  const arr = readJson(file, []);
  const rows = Array.isArray(arr) ? arr : [];
  const stmt = getRawDb().prepare(`
    INSERT OR REPLACE INTO style_examples(id, t, category, userText, herJson, typesJson, searchText, rawJson, personaId)
    VALUES($id, $t, $category, $userText, $herJson, $typesJson, $searchText, $rawJson, $personaId)
  `);
  runInTransaction(() => {
    getRawDb().prepare("DELETE FROM style_examples WHERE personaId = ?").run(getPersonaId());
    let i = 0;
    for (const raw of rows) {
      i++;
      const user = String(raw.user || "");
      const her = Array.isArray(raw.her) ? raw.her : [];
      stmt.run(bindParams({
        $id: `style_${sha1(`style|${i}|${raw.t || ""}|${user}|${her.join("/")}`)}`,
        $t: String(raw.t || ""),
        $category: String(raw.category || ""),
        $userText: user,
        $herJson: stringifyJson(her),
        $typesJson: stringifyJson(Array.isArray(raw.types) ? raw.types : []),
        $searchText: `${user} ${her.join(" ")} ${raw.category || ""}`.replace(/\s+/g, " ").trim(),
        $rawJson: stringifyJson(raw),
        $personaId: getPersonaId(),
      }));
    }
    markFileImported("style_pairs", file, { rows: rows.length });
  });
  caches.delete(`style_examples:${getPersonaId()}`);
}

function importJsonToBehaviorProfileIfNeeded(key, file) {
  if (!needsFileImport(key, file)) return;
  const data = readJson(file, null);
  if (data != null) {
    const scopedKey = personaKvKey(key);
    getRawDb().prepare(`
      INSERT INTO behavior_profiles(key, generatedAt, valueJson, updatedAt, personaId)
      VALUES($key, $generatedAt, $valueJson, $updatedAt, $personaId)
      ON CONFLICT(key) DO UPDATE SET
        generatedAt=excluded.generatedAt, valueJson=excluded.valueJson,
        updatedAt=excluded.updatedAt, personaId=excluded.personaId
    `).run(bindParams({
      $key: scopedKey,
      $generatedAt: String(data.generatedAt || data.importedAt || ""),
      $valueJson: stringifyJson(data),
      $updatedAt: new Date().toISOString(),
      $personaId: getPersonaId(),
    }));
    setKvInternal(scopedKey, data);
  }
  markFileImported(key, file, { rows: data ? 1 : 0 });
  caches.delete(`behavior:${getPersonaId()}:${key}`);
  caches.delete(`kv:${personaKvKey(key)}`);
}

function importJsonToKvIfNeeded(key, file) {
  if (!needsFileImport(key, file)) return;
  const data = readJson(file, null);
  if (data != null) setKvInternal(key, data);
  markFileImported(key, file, { rows: data ? 1 : 0 });
  caches.delete(`kv:${key}`);
}

function importAgentTracesIfNeeded() {
  const file = path.join(DATA_DIR, "agent-trace.jsonl");
  if (!needsFileImport("agent_traces", file)) return;
  const rows = readJsonl(file);
  const stmt = getRawDb().prepare(`
    INSERT INTO agent_traces(id, createdAt, provider, model, mode, inputType, userText, payloadJson, personaId)
    VALUES($id, $createdAt, $provider, $model, $mode, $inputType, $userText, $payloadJson, $personaId)
    ON CONFLICT(id) DO UPDATE SET
      createdAt=excluded.createdAt, provider=excluded.provider, model=excluded.model, mode=excluded.mode,
      inputType=excluded.inputType, userText=excluded.userText,
      payloadJson=excluded.payloadJson, personaId=excluded.personaId
  `);
  runInTransaction(() => {
    for (const raw of rows) {
      const id = String(raw.id || `trace_${sha1(stringifyJson(raw)).slice(0, 24)}`);
      stmt.run(bindParams({
        $id: id,
        $createdAt: String(raw.createdAt || new Date().toISOString()),
        $provider: String(raw.provider || ""),
        $model: String(raw.model || ""),
        $mode: String(raw.mode || ""),
        $inputType: String(raw.inputType || ""),
        $userText: String(raw.userText || ""),
        $payloadJson: stringifyJson({ ...raw, id }),
        $personaId: getPersonaId(),
      }));
    }
    markFileImported("agent_traces", file, { rows: rows.length });
  });
}

function importFeedbackIfNeeded() {
  const file = path.join(DATA_DIR, "feedback.jsonl");
  if (!needsFileImport("feedback", file)) return;
  const rows = readJsonl(file);
  const stmt = feedbackInsertStatement();
  runInTransaction(() => {
    for (const raw of rows) insertFeedbackRow(stmt, raw);
    markFileImported("feedback", file, { rows: rows.length });
  });
}

export function loadSessionRows(limit = 300) {
  const db = getDb();
  const n = Number(limit || 0);
  const personaId = getPersonaId();
  const rows = n > 0
    ? db.prepare("SELECT * FROM messages WHERE personaId = ? ORDER BY seq DESC LIMIT ?").all(personaId, n).reverse()
    : db.prepare("SELECT * FROM messages WHERE personaId = ? ORDER BY seq ASC").all(personaId);
  return rows.map(rowToMessage);
}

export function findSessionRow(id) {
  const target = String(id || "").trim();
  if (!target) return null;
  const row = getDb().prepare("SELECT * FROM messages WHERE personaId = ? AND id = ?").get(getPersonaId(), target);
  return row ? rowToMessage(row) : null;
}

export function upsertSessionRows(messages = []) {
  const arr = Array.isArray(messages) ? messages : [messages];
  const stmt = getDb().prepare(`
    INSERT INTO messages(id, createdAt, time, sender, type, text, transcript, mediaUrl, mediaSrc, duration, status, source, metaJson, updatedAt, personaId)
    VALUES($id, $createdAt, $time, $sender, $type, $text, $transcript, $mediaUrl, $mediaSrc, $duration, $status, $source, $metaJson, $updatedAt, $personaId)
    ON CONFLICT(id) DO UPDATE SET
      createdAt=excluded.createdAt, time=excluded.time, sender=excluded.sender, type=excluded.type,
      text=excluded.text, transcript=excluded.transcript, mediaUrl=excluded.mediaUrl, mediaSrc=excluded.mediaSrc,
      duration=excluded.duration, status=excluded.status, source=excluded.source, metaJson=excluded.metaJson,
      updatedAt=excluded.updatedAt
  `);
  runInTransaction(() => {
    for (const m of arr) {
      stmt.run(messageParams(m));
      upsertConversationEventForMessage(getRawDb(), m);
    }
  });
  return arr;
}

export function clearSessionRows() {
  const db = getDb();
  const personaId = getPersonaId();
  runInTransaction(() => {
    const rows = db.prepare("SELECT id FROM messages WHERE personaId = ?").all(personaId);
    for (const row of rows) deleteConversationEvent(db, `runtime:${row.id}`);
    db.prepare("DELETE FROM messages WHERE personaId = ?").run(personaId);
  });
}

export function getKv(key, fallback = null) {
  const cacheKey = `kv:${key}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const row = getDb().prepare("SELECT valueJson FROM kv WHERE key = ?").get(String(key));
  const value = row ? parseJson(row.valueJson, fallback) : fallback;
  caches.set(cacheKey, value);
  return value;
}

export function setKv(key, value) {
  setKvInternal(key, value);
  caches.delete(`kv:${key}`);
  return value;
}

export function deleteKv(key) {
  getDb().prepare("DELETE FROM kv WHERE key = ?").run(String(key));
  caches.delete(`kv:${key}`);
}

export function loadBehaviorProfile(key, fallback = null) {
  const personaId = getPersonaId();
  const scopedKey = personaKvKey(key, personaId);
  const cacheKey = `behavior:${personaId}:${key}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const row = getDb().prepare(
    "SELECT valueJson FROM behavior_profiles WHERE personaId = ? AND key IN (?, ?) ORDER BY CASE key WHEN ? THEN 0 ELSE 1 END LIMIT 1",
  ).get(personaId, scopedKey, String(key), scopedKey);
  const value = row ? parseJson(row.valueJson, fallback) : getKv(scopedKey, getKv(key, fallback));
  caches.set(cacheKey, value);
  return value;
}

export function loadStyleExamplesFromDb() {
  const cacheKey = `style_examples:${getPersonaId()}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const rows = getDb().prepare("SELECT * FROM style_examples WHERE personaId = ? ORDER BY rowid ASC").all(getPersonaId());
  const out = rows.map((row) => ({
    t: row.t,
    category: row.category,
    user: row.userText,
    her: parseJson(row.herJson, []),
    types: parseJson(row.typesJson, []),
  }));
  caches.set(cacheKey, out);
  return out;
}

export function loadStickerBankFromDb() {
  const cacheKey = `stickers:${getPersonaId()}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const rows = getDb().prepare("SELECT * FROM stickers WHERE personaId = ? ORDER BY herCount DESC, stickerId ASC").all(getPersonaId());
  const out = rows.map(rowToSticker);
  caches.set(cacheKey, out);
  return out;
}

export function loadStickerIndexFromDb() {
  const cacheKey = `sticker_index:${getPersonaId()}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const value = getKv(personaKvKey("sticker_index"), getKv("sticker_index", null));
  caches.set(cacheKey, value);
  return value;
}

export function loadMemoryRecordsFromDb() {
  const cacheKey = `memory_records:${getPersonaId()}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const rows = getDb().prepare("SELECT * FROM memory_records WHERE personaId = ? ORDER BY recordIndex ASC").all(getPersonaId());
  const out = rows.map((row) => ({
    ...parseJson(row.rawJson, {}),
    time: row.time,
    sender: row.sender,
    type: row.type,
    text: row.text,
    localTimeText: row.localTimeText,
    hour: row.hour,
    weekday: row.weekday,
    timezone: row.timezone,
  }));
  caches.set(cacheKey, out);
  return out;
}

export function loadChatRecordsFromDb() {
  const cacheKey = `chat_records:${getPersonaId()}`;
  if (caches.has(cacheKey)) return caches.get(cacheKey);
  const rows = getDb().prepare("SELECT * FROM chat_records WHERE personaId = ? ORDER BY recordIndex ASC").all(getPersonaId());
  const out = rows.map(rowToChatRecord);
  caches.set(cacheKey, out);
  return out;
}

export function searchChatRecordsFromDb({ query = "", sender = "any", type = "any", limit = 20 } = {}) {
  const db = getDb();
  const personaId = getPersonaId();
  const q = String(query || "").trim();
  const n = Math.max(1, Math.min(40, Number(limit) || 12));
  const role = sender === "any" ? "" : toCanonicalRole(sender);
  const typeFilter = type === "any" ? "" : String(type || "");
  if (!q) return [];

  const where = ["e.personaId = @personaId"];
  const params = { personaId, limit: n };
  if (role) {
    where.push("e.role = @role");
    params.role = role;
  }
  if (typeFilter) {
    where.push("e.type = @type");
    params.type = typeFilter;
  }

  let rows = [];
  if ([...q.replace(/\s+/g, "")].length >= 3) {
    try {
      params.match = buildFtsMatchQuery(q);
      rows = db.prepare(`
        SELECT e.*, bm25(conversation_events_fts) AS lexicalScore
        FROM conversation_events_fts
        JOIN conversation_events e ON e.seq = conversation_events_fts.rowid
        WHERE conversation_events_fts MATCH @match
          AND ${where.join(" AND ")}
        ORDER BY lexicalScore ASC, e.occurredAt DESC
        LIMIT @limit
      `).all(params);
    } catch {
      rows = [];
    }
  }
  if (!rows.length) {
    params.like = `%${escapeLike(q)}%`;
    rows = db.prepare(`
      SELECT e.*, 0 AS lexicalScore
      FROM conversation_events e
      WHERE ${where.join(" AND ")}
        AND e.text LIKE @like ESCAPE '\\'
      ORDER BY e.occurredAt DESC, e.seq DESC
      LIMIT @limit
    `).all(params);
  }
  return rows.map(rowToConversationEvent);
}

export function getChatRecordWindowFromDb({ index, before = 6, after = 6 } = {}) {
  const all = loadChatRecordsFromDb();
  const idx = Number(index);
  if (!Number.isFinite(idx)) return [];
  const pos = all.findIndex((r) => Number(r.index) === idx || Number(r.recordIndex) === idx);
  if (pos < 0) return [];
  const lo = Math.max(0, pos - Math.max(0, Math.min(16, Number(before) || 5)));
  const hi = Math.min(all.length, pos + 1 + Math.max(0, Math.min(16, Number(after) || 5)));
  return all.slice(lo, hi);
}

export function getConversationEventWindowFromDb({ eventId = "", index, before = 6, after = 6 } = {}) {
  const db = getDb();
  const personaId = getPersonaId();
  const targetId = String(eventId || "").trim();
  let anchor = targetId
    ? db.prepare("SELECT * FROM conversation_events WHERE personaId = ? AND eventId = ?").get(personaId, targetId)
    : null;
  if (!anchor && Number.isFinite(Number(index))) {
    anchor = db.prepare(`
      SELECT * FROM conversation_events
      WHERE personaId = ? AND recordIndex = ?
      ORDER BY CASE sourceKind WHEN 'archive' THEN 0 ELSE 1 END
      LIMIT 1
    `).get(personaId, Number(index));
  }
  if (!anchor) return [];
  const all = db.prepare(`
    SELECT * FROM conversation_events
    WHERE personaId = ?
    ORDER BY occurredAt ASC, seq ASC
  `).all(personaId);
  const pos = all.findIndex((row) => row.seq === anchor.seq);
  const lo = Math.max(0, pos - Math.max(0, Math.min(16, Number(before) || 5)));
  const hi = Math.min(all.length, pos + 1 + Math.max(0, Math.min(16, Number(after) || 5)));
  return all.slice(lo, hi).map(rowToConversationEvent);
}

export function loadLatestSourceEvidence(limit = 24) {
  const n = Math.max(4, Math.min(80, Number(limit) || 24));
  const rows = getDb().prepare(`
    SELECT * FROM conversation_events
    WHERE personaId = ? AND sourceKind = 'archive'
    ORDER BY occurredAt DESC, seq DESC
    LIMIT ?
  `).all(getPersonaId(), n).reverse();
  return rows.map(rowToConversationEvent);
}

export function loadArchiveFromDb(limit = 80, beforeTime = "") {
  const db = getDb();
  const n = Math.max(1, Math.min(500, Number(limit) || 80));
  const before = String(beforeTime || "");
  const personaId = getPersonaId();
  const rows = before
    ? db.prepare("SELECT * FROM chat_records WHERE personaId = ? AND COALESCE(time, createdAt, '') < ? ORDER BY recordIndex DESC LIMIT ?").all(personaId, before, n)
    : db.prepare("SELECT * FROM chat_records WHERE personaId = ? ORDER BY recordIndex DESC LIMIT ?").all(personaId, n);
  return rows.reverse().map((row) => ({ ...rowToChatRecord(row), source: "archive" }));
}

export function appendAgentTraceRow(entry = {}) {
  const id = String(entry.id || `trace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`);
  const payload = { ...entry, id, createdAt: entry.createdAt || new Date().toISOString() };
  getDb().prepare(`
    INSERT INTO agent_traces(id, createdAt, provider, model, mode, inputType, userText, payloadJson, personaId)
    VALUES($id, $createdAt, $provider, $model, $mode, $inputType, $userText, $payloadJson, $personaId)
    ON CONFLICT(id) DO UPDATE SET payloadJson=excluded.payloadJson
  `).run(bindParams({
    $id: id,
    $createdAt: String(payload.createdAt || ""),
    $provider: String(payload.provider || ""),
    $model: String(payload.model || ""),
    $mode: String(payload.mode || ""),
    $inputType: String(payload.inputType || ""),
    $userText: String(payload.userText || ""),
    $payloadJson: stringifyJson(payload),
    $personaId: getPersonaId(),
  }));
  compactExpiredAgentTraces();
  return id;
}

export function loadAgentTraceRows(limit = 30) {
  const n = Math.max(1, Math.min(200, Number(limit) || 30));
  const rows = getDb().prepare("SELECT payloadJson FROM agent_traces WHERE personaId = ? ORDER BY seq DESC LIMIT ?").all(getPersonaId(), n).reverse();
  return rows.map((row) => parseJson(row.payloadJson, null)).filter(Boolean);
}

export function appendRuntimeEvent(entry = {}) {
  const id = String(entry.id || newRuntimeId("event"));
  const createdAt = entry.createdAt || new Date().toISOString();
  const scope = String(entry.scope || "runtime");
  const type = String(entry.type || "event");
  const level = String(entry.level || "info");
  const traceId = String(entry.traceId || "");
  const outboxId = String(entry.outboxId || "");
  const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : {};
  const personaId = getPersonaId();
  const db = getDb();
  db.prepare(`
    INSERT INTO runtime_events(
      id, createdAt, scope, type, level, traceId, outboxId, payloadJson, personaId
    ) VALUES(
      $id, $createdAt, $scope, $type, $level, $traceId, $outboxId, $payloadJson, $personaId
    )
  `).run(bindParams({
    $id: id,
    $createdAt: createdAt,
    $scope: scope,
    $type: type,
    $level: level,
    $traceId: traceId,
    $outboxId: outboxId,
    $payloadJson: stringifyJson(payload),
    $personaId: personaId,
  }));
  db.prepare(`
    DELETE FROM runtime_events
    WHERE personaId = ?
      AND seq NOT IN (
        SELECT seq FROM runtime_events
        WHERE personaId = ?
        ORDER BY seq DESC
        LIMIT 1000
      )
  `).run(personaId, personaId);
  return {
    id,
    createdAt,
    scope,
    type,
    level,
    traceId,
    outboxId,
    payload,
    personaId,
  };
}

export function loadRuntimeEvents({ scope = "", limit = 100 } = {}) {
  const targetScope = String(scope || "").trim();
  const n = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = targetScope
    ? getDb().prepare(`
      SELECT * FROM runtime_events
      WHERE personaId = ? AND scope = ?
      ORDER BY seq DESC
      LIMIT ?
    `).all(getPersonaId(), targetScope, n)
    : getDb().prepare(`
      SELECT * FROM runtime_events
      WHERE personaId = ?
      ORDER BY seq DESC
      LIMIT ?
    `).all(getPersonaId(), n);
  return rows.map(rowToRuntimeEvent);
}

export function appendFeedbackRow(entry = {}) {
  insertFeedbackRow(feedbackInsertStatement(), entry);
}

export function loadFeedbackRows(limit = 30) {
  const n = Math.max(1, Math.min(200, Number(limit) || 30));
  const rows = getDb().prepare("SELECT payloadJson FROM feedback WHERE personaId = ? ORDER BY seq DESC LIMIT ?").all(getPersonaId(), n).reverse();
  return rows.map((row) => parseJson(row.payloadJson, null)).filter(Boolean);
}

export function compactExpiredAgentTraces(retentionDays = 7) {
  const days = Math.max(1, Math.min(30, Number(retentionDays) || 7));
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const db = getDb();
  const rows = db.prepare(`
    SELECT seq, id, createdAt, provider, model, mode, inputType, payloadJson
    FROM agent_traces
    WHERE personaId = ?
      AND createdAt < ?
      AND COALESCE(json_extract(payloadJson, '$.compacted'), 0) <> 1
  `).all(getPersonaId(), cutoff);
  if (!rows.length) return 0;
  const update = db.prepare("UPDATE agent_traces SET userText = '', payloadJson = ? WHERE seq = ?");
  runInTransaction(() => {
    for (const row of rows) {
      const payload = parseJson(row.payloadJson, {});
      update.run(stringifyJson({
        id: row.id,
        createdAt: row.createdAt,
        provider: row.provider,
        model: row.model,
        mode: row.mode,
        inputType: row.inputType,
        durationMs: Number(payload?.durationMs || 0),
        success: !payload?.error,
        errorType: payload?.error ? "request_failed" : "",
        compacted: true,
      }), row.seq);
    }
  });
  return rows.length;
}

export function enqueueReplyJobMessage(messageId, { notBefore = "" } = {}) {
  const id = String(messageId || "").trim();
  if (!id) return null;
  const db = getDb();
  const personaId = getPersonaId();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let out = null;
  runInTransaction(() => {
    const existing = db.prepare(`
      SELECT * FROM reply_jobs
      WHERE personaId = ? AND status = 'queued'
      ORDER BY createdAt DESC
      LIMIT 1
    `).get(personaId);
    const job = existing ? rowToReplyJob(existing) : null;
    // 决策进行中又来了新消息:那次决策注定没看到这条,输出必然脱节
    // （例如前半串和后半串的上下文已经发生变化）。
    // 直接作废 running job,把它的消息并进本批,让下一次决策一次看完整个连发;
    // processReplyJob 跑完发现状态不是 running 会自己丢弃过时输出。
    const runningRow = db.prepare(`
      SELECT * FROM reply_jobs
      WHERE personaId = ? AND status = 'running'
      ORDER BY createdAt ASC
      LIMIT 1
    `).get(personaId);
    const runningJob = runningRow ? rowToReplyJob(runningRow) : null;
    if (runningJob) {
      db.prepare(`
        UPDATE reply_jobs
        SET status = 'superseded', updatedAt = ?, error = 'superseded_by_new_user_message'
        WHERE personaId = ? AND id = ? AND status = 'running'
      `).run(now, personaId, runningJob.id);
    }
    const firstAt = runningJob?.firstAt || job?.firstAt || now;
    const messageIds = [];
    for (const mid of [...(runningJob?.messageIds || []), ...(job?.messageIds || []), id]) {
      if (mid && !messageIds.includes(mid)) messageIds.push(mid);
    }
    const dueAt = computeReplyJobDueAt({
      nowMs,
      firstAt,
      messageCount: messageIds.length,
      notBefore,
      existingDueAt: job?.dueAt || "",
    });
    if (job) {
      db.prepare(`
        UPDATE reply_jobs
        SET updatedAt = ?, dueAt = ?, messageIdsJson = ?
        WHERE personaId = ? AND id = ? AND status = 'queued'
      `).run(now, dueAt, stringifyJson(messageIds), personaId, job.id);
      out = rowToReplyJob(db.prepare("SELECT * FROM reply_jobs WHERE personaId = ? AND id = ?").get(personaId, job.id));
    } else {
      const jobId = newRuntimeId("replyjob");
      db.prepare(`
        INSERT INTO reply_jobs(id, createdAt, updatedAt, firstAt, dueAt, status, messageIdsJson, personaId)
        VALUES(?, ?, ?, ?, ?, 'queued', ?, ?)
      `).run(jobId, now, now, firstAt, dueAt, stringifyJson(messageIds), personaId);
      out = rowToReplyJob(db.prepare("SELECT * FROM reply_jobs WHERE personaId = ? AND id = ?").get(personaId, jobId));
    }
  });
  return out;
}

export function loadReplyJob(id) {
  const target = String(id || "").trim();
  if (!target) return null;
  const row = getDb().prepare("SELECT * FROM reply_jobs WHERE personaId = ? AND id = ?").get(getPersonaId(), target);
  return row ? rowToReplyJob(row) : null;
}

export function loadNextQueuedReplyJob() {
  const row = getDb().prepare(`
    SELECT * FROM reply_jobs
    WHERE personaId = ? AND status = 'queued'
    ORDER BY dueAt ASC, createdAt ASC
    LIMIT 1
  `).get(getPersonaId());
  return row ? rowToReplyJob(row) : null;
}

export function markReplyJobRunning(id) {
  const target = String(id || "").trim();
  if (!target) return null;
  const now = new Date().toISOString();
  getDb().prepare(`
    UPDATE reply_jobs
    SET status = 'running', attempts = attempts + 1, lockedAt = ?, updatedAt = ?, error = ''
    WHERE personaId = ? AND id = ? AND status = 'queued'
  `).run(now, now, getPersonaId(), target);
  const row = getDb().prepare("SELECT * FROM reply_jobs WHERE personaId = ? AND id = ?").get(getPersonaId(), target);
  return row?.status === "running" ? rowToReplyJob(row) : null;
}

export function completeReplyJob(id, result = {}) {
  const target = String(id || "").trim();
  if (!target) return null;
  const now = new Date().toISOString();
  getDb().prepare(`
    UPDATE reply_jobs
    SET status = 'done', updatedAt = ?, traceId = ?, resultJson = ?, error = ''
    WHERE id = ? AND status = 'running'
  `).run(now, String(result.traceId || ""), stringifyJson(result), target);
  return loadReplyJob(target);
}

export function failReplyJob(id, error = "", result = {}) {
  const target = String(id || "").trim();
  if (!target) return null;
  const now = new Date().toISOString();
  getDb().prepare(`
    UPDATE reply_jobs
    SET status = 'failed', updatedAt = ?, error = ?, resultJson = ?
    WHERE id = ? AND status IN ('queued', 'running')
  `).run(now, String(error || ""), stringifyJson(result), target);
  return loadReplyJob(target);
}

export function retryReplyJobLater(id, error = "", delayMs = 5000, result = {}) {
  const target = String(id || "").trim();
  if (!target) return null;
  const safeDelayMs = Math.max(0, Math.min(24 * 60 * 60_000, Number(delayMs) || 0));
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const dueAt = new Date(nowMs + safeDelayMs).toISOString();
  getDb().prepare(`
    UPDATE reply_jobs
    SET status = 'queued', dueAt = ?, lockedAt = '', updatedAt = ?, error = ?, resultJson = ?
    WHERE id = ? AND status = 'running'
  `).run(dueAt, now, String(error || ""), stringifyJson({
    ...result,
    retry: true,
    retryDelayMs: safeDelayMs,
    retryDueAt: dueAt,
  }), target);
  return loadReplyJob(target);
}

export function deferReplyJobUntil(id, dueAt = "") {
  const target = String(id || "").trim();
  const dueMs = new Date(dueAt || "").getTime();
  if (!target || !Number.isFinite(dueMs)) return null;
  const now = new Date().toISOString();
  const safeDueAt = new Date(Math.max(Date.now(), dueMs)).toISOString();
  getDb().prepare(`
    UPDATE reply_jobs
    SET dueAt = ?, updatedAt = ?
    WHERE personaId = ? AND id = ? AND status = 'queued'
  `).run(safeDueAt, now, getPersonaId(), target);
  return loadReplyJob(target);
}

export function releaseQueuedReplyJobs(reason = "attention_repaired") {
  const now = new Date().toISOString();
  const db = getDb();
  const personaId = getPersonaId();
  const result = db.prepare(`
    UPDATE reply_jobs
    SET dueAt = ?, updatedAt = ?, error = ''
    WHERE personaId = ? AND status = 'queued' AND dueAt > ?
  `).run(now, now, personaId, now);
  return {
    released: Number(result.changes || 0),
    reason: String(reason || "attention_repaired"),
    dueAt: now,
  };
}

export function normalizePushSubscription(input = {}) {
  const endpoint = String(input.endpoint || "").trim();
  const p256dh = String(input.keys?.p256dh || input.p256dh || "").trim();
  const auth = String(input.keys?.auth || input.auth || "").trim();
  const deviceId = String(input.deviceId || "").trim().slice(0, 80);
  const userAgent = String(input.userAgent || "").trim().slice(0, 500);
  if (!/^https:\/\//i.test(endpoint)) throw new Error("Web Push endpoint 必须使用 HTTPS");
  if (!p256dh || !auth) throw new Error("Web Push 订阅缺少加密密钥");
  if (deviceId && !/^[a-zA-Z0-9_-]{3,80}$/.test(deviceId)) throw new Error("无效的推送设备 ID");
  return {
    endpoint,
    p256dh,
    auth,
    deviceId,
    userAgent,
  };
}

export function upsertPushSubscription(input = {}) {
  const subscription = normalizePushSubscription(input);
  const personaId = getPersonaId();
  const now = new Date().toISOString();
  const id = `push_${sha1(`${personaId}|${subscription.endpoint}`).slice(0, 24)}`;
  getDb().prepare(`
    INSERT INTO push_subscriptions(
      id, endpoint, p256dh, auth, deviceId, userAgent, createdAt, updatedAt, personaId
    ) VALUES(
      $id, $endpoint, $p256dh, $auth, $deviceId, $userAgent, $createdAt, $updatedAt, $personaId
    )
    ON CONFLICT(personaId, endpoint) DO UPDATE SET
      p256dh=excluded.p256dh,
      auth=excluded.auth,
      deviceId=excluded.deviceId,
      userAgent=excluded.userAgent,
      updatedAt=excluded.updatedAt
  `).run(bindParams({
    $id: id,
    $endpoint: subscription.endpoint,
    $p256dh: subscription.p256dh,
    $auth: subscription.auth,
    $deviceId: subscription.deviceId,
    $userAgent: subscription.userAgent,
    $createdAt: now,
    $updatedAt: now,
    $personaId: personaId,
  }));
  return loadPushSubscriptions({ deviceId: subscription.deviceId })
    .find((item) => item.endpoint === subscription.endpoint) || null;
}

export function loadPushSubscriptions({ deviceId = "" } = {}) {
  const targetDeviceId = String(deviceId || "").trim();
  const rows = targetDeviceId
    ? getDb().prepare(`
      SELECT * FROM push_subscriptions
      WHERE personaId = ? AND deviceId = ?
      ORDER BY updatedAt DESC
    `).all(getPersonaId(), targetDeviceId)
    : getDb().prepare(`
      SELECT * FROM push_subscriptions
      WHERE personaId = ?
      ORDER BY updatedAt DESC
    `).all(getPersonaId());
  return rows.map((row) => ({
    id: row.id,
    endpoint: row.endpoint,
    keys: {
      p256dh: row.p256dh,
      auth: row.auth,
    },
    deviceId: row.deviceId,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    personaId: row.personaId,
  }));
}

export function deletePushSubscription({ endpoint = "", deviceId = "" } = {}) {
  const targetEndpoint = String(endpoint || "").trim();
  const targetDeviceId = String(deviceId || "").trim();
  if (!targetEndpoint && !targetDeviceId) return 0;
  if (targetEndpoint) {
    return getDb().prepare(`
      DELETE FROM push_subscriptions WHERE personaId = ? AND endpoint = ?
    `).run(getPersonaId(), targetEndpoint).changes || 0;
  }
  return getDb().prepare(`
    DELETE FROM push_subscriptions WHERE personaId = ? AND deviceId = ?
  `).run(getPersonaId(), targetDeviceId).changes || 0;
}

export function enqueueDeliveryOutbox(messages = [], meta = {}) {
  const arr = Array.isArray(messages) ? messages : [messages];
  const valid = arr.filter(Boolean);
  if (!valid.length) return [];
  const db = getDb();
  const personaId = getPersonaId();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const jobId = String(meta.jobId || newRuntimeId("delivery")).trim();
  const traceId = String(meta.traceId || "").trim();
  const reason = String(meta.reason || "ai_reply").trim();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO delivery_outbox(
      id, jobId, seqInJob, messageId, createdAt, updatedAt, dueAt, status, messageJson, metaJson, personaId
    ) VALUES(
      $id, $jobId, $seqInJob, $messageId, $createdAt, $updatedAt, $dueAt, 'pending', $messageJson, $metaJson, $personaId
    )
  `);
  // 新一轮回复锚定在还没送达的旧消息之后,避免后计划的消息先冒出来造成乱序
  const lastUndeliveredMs = new Date(db.prepare(`
    SELECT MAX(dueAt) AS dueAt FROM delivery_outbox WHERE status IN ('pending', 'delivering')
      AND personaId = ?
  `).get(personaId)?.dueAt || 0).getTime();
  const baseMs = Number.isFinite(lastUndeliveredMs) && lastUndeliveredMs > nowMs ? lastUndeliveredMs + 300 : nowMs;
  let cumulativeMs = 0;
  runInTransaction(() => {
    valid.forEach((raw, index) => {
      const delayMs = Math.max(0, Math.min(10 * 60_000, Number(raw?.meta?.delayMs ?? raw?.delayMs ?? 1200) || 0));
      cumulativeMs += delayMs;
      const outboxId = `out_${sha1(`${jobId}|${index}`).slice(0, 24)}`;
      const messageId = `h_${sha1(`message|${jobId}|${index}`).slice(0, 24)}`;
      const message = {
        ...raw,
        id: messageId,
        meta: {
          ...(raw.meta || {}),
          outboxId,
          jobId,
          traceId: traceId || raw.meta?.traceId || "",
          deliveryReason: reason,
        },
      };
      const rowMeta = {
        ...meta,
        jobId,
        traceId,
        reason,
        delayMs,
        sourceMessageId: raw.id || "",
      };
      insert.run(bindParams({
        $id: outboxId,
        $jobId: jobId,
        $seqInJob: index,
        $messageId: messageId,
        $createdAt: now,
        $updatedAt: now,
        $dueAt: new Date(baseMs + cumulativeMs).toISOString(),
        $messageJson: stringifyJson(message),
        $metaJson: stringifyJson(rowMeta),
        $personaId: personaId,
      }));
      cumulativeMs += 300;
    });
  });
  return db.prepare(`
    SELECT * FROM delivery_outbox
    WHERE personaId = ? AND jobId = ?
    ORDER BY seqInJob ASC, createdAt ASC
  `).all(personaId, jobId).map(rowToDeliveryOutbox);
}

export function loadDeliveryOutboxRow(id) {
  const target = String(id || "").trim();
  if (!target) return null;
  const row = getDb().prepare("SELECT * FROM delivery_outbox WHERE personaId = ? AND id = ?").get(getPersonaId(), target);
  return row ? rowToDeliveryOutbox(row) : null;
}

export function loadNextPendingDeliveryOutbox() {
  const row = getDb().prepare(`
    SELECT * FROM delivery_outbox
    WHERE personaId = ? AND status = 'pending'
    ORDER BY dueAt ASC, createdAt ASC
    LIMIT 1
  `).get(getPersonaId());
  return row ? rowToDeliveryOutbox(row) : null;
}

export function loadUndeliveredDeliveryOutbox(limit = 12) {
  const n = Math.max(1, Math.min(50, Number(limit) || 12));
  const rows = getDb().prepare(`
    SELECT * FROM delivery_outbox
    WHERE personaId = ? AND status IN ('pending', 'delivering')
    ORDER BY dueAt ASC, createdAt ASC
    LIMIT ?
  `).all(getPersonaId(), n);
  return rows.map(rowToDeliveryOutbox);
}

// Agent 主动撤回还没送达的消息(区别于 cancelPendingRuntimeWork:只动 outbox,不碰 reply_jobs)。
// 返回被撤回的行，供 Agent 记录哪些消息未被对方看到。
export function cancelUndeliveredDeliveryOutbox(reason = "withdrawn_by_agent") {
  const db = getDb();
  const now = new Date().toISOString();
  let cancelled = [];
  runInTransaction(() => {
    cancelled = db.prepare(`
      SELECT * FROM delivery_outbox
      WHERE personaId = ? AND status IN ('pending', 'delivering')
      ORDER BY dueAt ASC, createdAt ASC
    `).all(getPersonaId()).map(rowToDeliveryOutbox);
    if (!cancelled.length) return;
    db.prepare(`
      UPDATE delivery_outbox
      SET status = 'canceled', error = ?, updatedAt = ?
      WHERE personaId = ? AND status IN ('pending', 'delivering')
    `).run(String(reason || "withdrawn_by_agent"), now, getPersonaId());
  });
  return cancelled;
}

export function cancelPendingProactiveDeliveries(reason = "new_user_message") {
  const db = getDb();
  const personaId = getPersonaId();
  const now = new Date().toISOString();
  const rows = db.prepare(`
    SELECT * FROM delivery_outbox
    WHERE personaId = ?
      AND status IN ('pending', 'delivering')
      AND json_extract(metaJson, '$.reason') = 'proactive'
    ORDER BY dueAt ASC
  `).all(personaId).map(rowToDeliveryOutbox);
  if (!rows.length) return [];
  db.prepare(`
    UPDATE delivery_outbox
    SET status = 'canceled', error = ?, updatedAt = ?
    WHERE personaId = ?
      AND status IN ('pending', 'delivering')
      AND json_extract(metaJson, '$.reason') = 'proactive'
  `).run(String(reason || "new_user_message"), now, personaId);
  return rows;
}

export function markDeliveryOutboxDelivering(id) {
  const target = String(id || "").trim();
  if (!target) return null;
  const now = new Date().toISOString();
  getDb().prepare(`
    UPDATE delivery_outbox
    SET status = 'delivering', attempts = attempts + 1, lockedAt = ?, updatedAt = ?, error = ''
    WHERE id = ? AND status = 'pending'
  `).run(now, now, target);
  const row = getDb().prepare("SELECT * FROM delivery_outbox WHERE id = ?").get(target);
  return row?.status === "delivering" ? rowToDeliveryOutbox(row) : null;
}

export function markDeliveryOutboxDelivered(id, deliveredAt = "") {
  const target = String(id || "").trim();
  if (!target) return null;
  const now = new Date().toISOString();
  const delivered = deliveredAt || now;
  getDb().prepare(`
    UPDATE delivery_outbox
    SET status = 'delivered', deliveredAt = ?, updatedAt = ?, error = ''
    WHERE id = ? AND status IN ('pending', 'delivering')
  `).run(delivered, now, target);
  return loadDeliveryOutboxRow(target);
}

export function failDeliveryOutbox(id, error = "") {
  const target = String(id || "").trim();
  if (!target) return null;
  const now = new Date().toISOString();
  getDb().prepare(`
    UPDATE delivery_outbox
    SET status = 'failed', error = ?, updatedAt = ?
    WHERE id = ? AND status IN ('pending', 'delivering')
  `).run(String(error || ""), now, target);
  return loadDeliveryOutboxRow(target);
}

export function cancelPendingRuntimeWork(reason = "cancelled") {
  const now = new Date().toISOString();
  const db = getDb();
  const personaId = getPersonaId();
  let replyChanges = 0;
  let deliveryChanges = 0;
  runInTransaction(() => {
    replyChanges = db.prepare(`
      UPDATE reply_jobs
      SET status = 'canceled', error = ?, updatedAt = ?
      WHERE personaId = ? AND status IN ('queued', 'running')
    `).run(String(reason || "cancelled"), now, personaId).changes || 0;
    deliveryChanges = db.prepare(`
      UPDATE delivery_outbox
      SET status = 'canceled', error = ?, updatedAt = ?
      WHERE personaId = ? AND status IN ('pending', 'delivering')
    `).run(String(reason || "cancelled"), now, personaId).changes || 0;
  });
  return { replyChanges, deliveryChanges };
}

export function recoverRuntimeWork() {
  const now = new Date().toISOString();
  const db = getDb();
  const personaId = getPersonaId();
  const stats = {
    replyJobsRecovered: 0,
    replyJobsCompletedFromOutbox: 0,
    deliveriesRecovered: 0,
  };
  runInTransaction(() => {
    stats.replyJobsCompletedFromOutbox = db.prepare(`
      UPDATE reply_jobs
      SET status = 'done', updatedAt = ?, error = ''
      WHERE personaId = ? AND status = 'running'
        AND EXISTS (
          SELECT 1 FROM delivery_outbox
          WHERE delivery_outbox.personaId = reply_jobs.personaId
            AND delivery_outbox.jobId = reply_jobs.id
        )
    `).run(now, personaId).changes || 0;
    stats.replyJobsRecovered = db.prepare(`
      UPDATE reply_jobs
      SET status = 'queued', lockedAt = '', updatedAt = ?
      WHERE personaId = ? AND status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM delivery_outbox
          WHERE delivery_outbox.personaId = reply_jobs.personaId
            AND delivery_outbox.jobId = reply_jobs.id
        )
    `).run(now, personaId).changes || 0;
    stats.deliveriesRecovered = db.prepare(`
      UPDATE delivery_outbox
      SET status = 'pending', lockedAt = '', updatedAt = ?
      WHERE personaId = ? AND status = 'delivering'
    `).run(now, personaId).changes || 0;
  });
  return stats;
}

export function pendingRuntimeWorkCounts() {
  const db = getDb();
  const personaId = getPersonaId();
  return {
    replyQueued: Number(db.prepare("SELECT COUNT(*) AS n FROM reply_jobs WHERE personaId = ? AND status = 'queued'").get(personaId)?.n || 0),
    replyRunning: Number(db.prepare("SELECT COUNT(*) AS n FROM reply_jobs WHERE personaId = ? AND status = 'running'").get(personaId)?.n || 0),
    deliveryPending: Number(db.prepare("SELECT COUNT(*) AS n FROM delivery_outbox WHERE personaId = ? AND status = 'pending'").get(personaId)?.n || 0),
    deliveryDelivering: Number(db.prepare("SELECT COUNT(*) AS n FROM delivery_outbox WHERE personaId = ? AND status = 'delivering'").get(personaId)?.n || 0),
  };
}

function feedbackInsertStatement() {
  return getRawDb().prepare(`
    INSERT INTO feedback(id, createdAt, messageId, kind, detail, correctedText, messageJson, payloadJson, personaId)
    VALUES($id, $createdAt, $messageId, $kind, $detail, $correctedText, $messageJson, $payloadJson, $personaId)
    ON CONFLICT(id) DO UPDATE SET
      createdAt=excluded.createdAt, messageId=excluded.messageId, kind=excluded.kind, detail=excluded.detail,
      correctedText=excluded.correctedText, messageJson=excluded.messageJson, payloadJson=excluded.payloadJson
  `);
}

function insertFeedbackRow(stmt, raw = {}) {
  const payload = { ...raw, createdAt: raw.createdAt || new Date().toISOString() };
  const id = String(raw.id || `feedback_${sha1(`${payload.createdAt}|${payload.messageId || ""}|${payload.kind || ""}|${payload.detail || ""}|${payload.correctedText || ""}`)}`);
  stmt.run(bindParams({
    $id: id,
    $createdAt: String(payload.createdAt || ""),
    $messageId: String(payload.messageId || ""),
    $kind: String(payload.kind || ""),
    $detail: String(payload.detail || ""),
    $correctedText: String(payload.correctedText || ""),
    $messageJson: stringifyJson(payload.message || {}),
    $payloadJson: stringifyJson({ ...payload, id }),
    $personaId: getPersonaId(),
  }));
}

function needsFileImport(key, file) {
  const sig = fileSignature(file);
  if (!sig) return false;
  return getMetaInternal(`import:${key}:signature`) !== sig;
}

function markFileImported(key, file, extra = {}) {
  setMetaInternal(`import:${key}:signature`, fileSignature(file));
  setMetaInternal(`import:${key}:info`, stringifyJson({ ...extra, importedAt: new Date().toISOString(), file }));
}

function fileSignature(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return "";
  }
}

function getMetaInternal(key) {
  const row = getRawDb().prepare("SELECT value FROM meta WHERE key = ?").get(String(key));
  return row?.value || "";
}

function setMetaInternal(key, value) {
  getRawDb().prepare(`
    INSERT INTO meta(key, value, updatedAt) VALUES($key, $value, $updatedAt)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt
  `).run(bindParams({ $key: String(key), $value: String(value ?? ""), $updatedAt: new Date().toISOString() }));
}

function setKvInternal(key, value) {
  getRawDb().prepare(`
    INSERT INTO kv(key, valueJson, updatedAt) VALUES($key, $valueJson, $updatedAt)
    ON CONFLICT(key) DO UPDATE SET valueJson=excluded.valueJson, updatedAt=excluded.updatedAt
  `).run(bindParams({ $key: String(key), $valueJson: stringifyJson(value), $updatedAt: new Date().toISOString() }));
}

function runInTransaction(fn) {
  const db = getRawDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

function readJson(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function readJsonl(file) {
  try {
    if (!fs.existsSync(file)) return [];
    const out = [];
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeMessageLike(message = {}) {
  const createdAt = message.createdAt || new Date().toISOString();
  return {
    id: message.id || `${message.sender === "her" ? "h" : "u"}_${sha1(`${createdAt}|${message.text || ""}`).slice(0, 16)}`,
    createdAt,
    time: message.time || createdAt,
    sender: message.sender || message.role || "her",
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

function messageParams(message = {}) {
  const m = normalizeMessageLike(message);
  return bindParams({
    $id: String(m.id),
    $createdAt: String(m.createdAt || new Date().toISOString()),
    $time: String(m.time || m.createdAt || ""),
    $sender: String(m.sender || "her"),
    $type: String(m.type || "text"),
    $text: String(m.text || ""),
    $transcript: String(m.transcript || ""),
    $mediaUrl: String(m.mediaUrl || ""),
    $mediaSrc: String(m.mediaSrc || ""),
    $duration: Number(m.duration || 0),
    $status: String(m.status || "sent"),
    $source: String(m.source || "ai"),
    $metaJson: stringifyJson(m.meta || {}),
    $updatedAt: new Date().toISOString(),
    $personaId: getPersonaId(),
  });
}

function rowToMessage(row = {}) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    time: row.time || row.createdAt,
    sender: row.sender,
    type: row.type,
    text: row.text || "",
    transcript: row.transcript || "",
    mediaUrl: row.mediaUrl || "",
    mediaSrc: row.mediaSrc || "",
    duration: Number(row.duration || 0),
    status: row.status || "sent",
    source: row.source || "ai",
    personaId: row.personaId || getPersonaId(),
    meta: parseJson(row.metaJson, {}),
  };
}

function rowToReplyJob(row = {}) {
  if (!row) return null;
  return {
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    firstAt: row.firstAt,
    dueAt: row.dueAt,
    status: row.status,
    messageIds: parseJson(row.messageIdsJson, []),
    attempts: Number(row.attempts || 0),
    lockedAt: row.lockedAt || "",
    traceId: row.traceId || "",
    error: row.error || "",
    result: parseJson(row.resultJson, {}),
  };
}

function rowToDeliveryOutbox(row = {}) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.jobId || "",
    seqInJob: Number(row.seqInJob || 0),
    messageId: row.messageId || "",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    dueAt: row.dueAt,
    status: row.status,
    attempts: Number(row.attempts || 0),
    lockedAt: row.lockedAt || "",
    deliveredAt: row.deliveredAt || "",
    error: row.error || "",
    message: parseJson(row.messageJson, {}),
    meta: parseJson(row.metaJson, {}),
  };
}

function rowToRuntimeEvent(row = {}) {
  if (!row) return null;
  return {
    seq: Number(row.seq || 0),
    id: row.id,
    createdAt: row.createdAt,
    scope: row.scope || "",
    type: row.type || "",
    level: row.level || "info",
    traceId: row.traceId || "",
    outboxId: row.outboxId || "",
    payload: parseJson(row.payloadJson, {}),
    personaId: row.personaId || "default",
  };
}

function rowToChatRecord(row = {}) {
  const raw = parseJson(row.rawJson, {});
  return {
    ...raw,
    id: raw.id || row.id,
    index: raw.index ?? row.recordIndex,
    recordIndex: row.recordIndex,
    t: raw.t ?? row.t,
    time: raw.time || row.time || "",
    createdAt: raw.createdAt || row.createdAt || "",
    sender: raw.sender || row.sender || "",
    senderName: raw.senderName || row.senderName || "",
    avatarSrc: row.avatarSrc || raw.avatarSrc || "",
    avatarUrl: row.avatarUrl || raw.avatarUrl || "",
    type: raw.type || row.type || "text",
    text: row.text || raw.text || "",
    transcript: raw.transcript || row.transcript || "",
    mediaSrc: row.mediaSrc || raw.mediaSrc || "",
    mediaUrl: row.mediaUrl || raw.mediaUrl || "",
    duration: Number(raw.duration ?? row.duration ?? 0),
    source: raw.source || row.source || "archive",
    meta: raw.meta || parseJson(row.metaJson, {}),
    localTimeText: row.localTimeText || raw.localTimeText || "",
    hour: row.hour ?? raw.hour ?? null,
    weekday: row.weekday || raw.weekday || "",
    timezone: row.timezone || raw.timezone || getAppTimeZone(),
  };
}

function rowToConversationEvent(row = {}) {
  return {
    eventId: row.eventId,
    id: row.sourceId,
    index: row.recordIndex,
    recordIndex: row.recordIndex,
    personaId: row.personaId,
    sourceKind: row.sourceKind,
    source: row.sourceKind === "archive" ? "archive" : "runtime",
    time: row.occurredAt || "",
    createdAt: row.occurredAt || "",
    sender: toLegacySender(row.role),
    role: row.role,
    type: row.type || "text",
    text: row.text || "",
    meta: parseJson(row.metaJson, {}),
    lexicalScore: Number(row.lexicalScore || 0),
  };
}

function rowToSticker(row = {}) {
  const raw = parseJson(row.rawJson, {});
  return {
    ...(raw && typeof raw === "object" ? raw : {}),
    id: row.stickerId,
    stickerId: row.stickerId,
    owner: row.owner,
    filename: row.filename,
    src: row.src,
    url: row.url,
    alt: row.alt,
    semantic: row.label,
    label: row.label,
    token: row.token,
    count: Number(row.totalCount || row.herCount || 0),
    herCount: Number(row.herCount || 0),
    meCount: Number(row.meCount || 0),
    firstTime: row.firstTime,
    lastTime: row.lastTime,
    contexts: parseJson(row.contextsJson, []),
    tags: parseJson(row.tagsJson, []),
    labels: parseJson(row.labelsJson, []),
    keywords: parseJson(row.keywordsJson, []),
    visual: parseJson(row.visualJson, {}),
    fingerprint: parseJson(row.fingerprintJson, {}),
    md5: row.md5 || "",
    searchText: row.searchText || "",
  };
}

function displayRecordText(r = {}) {
  if (r.type === "voice") return String(r.transcript || r.text || "[语音]").trim();
  if (r.type === "sticker") return String(r.meta?.stickerToken || r.text || "[动画表情]").trim();
  if (r.type === "image") return String(r.text || "[图片]").trim();
  if (r.type === "video") return String(r.text || "[视频]").trim();
  return String(r.text || "").trim();
}

function scoreRecord(query, r) {
  const q = String(query || "").replace(/\s+/g, "");
  const text = String(r.text || r.transcript || "").replace(/\s+/g, "");
  if (!q || !text) return 0;
  let score = 0;
  if (text.includes(q) || q.includes(text)) score += 12;
  for (let i = 0; i < q.length - 1; i++) if (text.includes(q.slice(i, i + 2))) score += 2;
  return score;
}

function buildFtsMatchQuery(query) {
  const parts = String(query || "")
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/["']/g, "").trim())
    .filter(Boolean);
  if (!parts.length) return "\"\"";
  return parts.map((part) => `"${part}"`).join(" OR ");
}

function escapeLike(value) {
  return String(value || "").replace(/[\\%_]/g, (char) => `\\${char}`);
}

function parseJson(value, fallback) {
  try {
    if (value == null || value === "") return fallback;
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function stringifyJson(value) {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return JSON.stringify(null);
  }
}

function sha1(value) {
  return crypto.createHash("sha1").update(String(value)).digest("hex");
}

function newRuntimeId(prefix = "job") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function computeReplyJobDueAt({
  nowMs = Date.now(),
  firstAt = "",
  messageCount = 1,
  notBefore = "",
  existingDueAt = "",
} = {}) {
  const firstMs = new Date(firstAt || nowMs).getTime();
  const waitedMs = Number.isFinite(firstMs) ? nowMs - firstMs : 0;
  const n = Math.max(1, Number(messageCount) || 1);
  const interruptChance = n >= 4 ? 0.35 : n === 3 ? 0.2 : n === 2 ? 0.08 : 0;
  const interrupt = waitedMs > 60_000 || Math.random() < interruptChance;
  const debounceMs = interrupt ? 400 : 10_000 + Math.random() * 10_000;
  const notBeforeMs = new Date(notBefore || "").getTime();
  const existingDueMs = new Date(existingDueAt || "").getTime();
  const earliestAttentionDueMs = Number.isFinite(notBeforeMs) && Number.isFinite(existingDueMs)
    ? Math.min(notBeforeMs, existingDueMs)
    : Number.isFinite(notBeforeMs)
      ? notBeforeMs
      : Number.isFinite(existingDueMs) ? existingDueMs : 0;
  const dueMs = Math.max(
    nowMs + debounceMs,
    earliestAttentionDueMs,
  );
  return new Date(dueMs).toISOString();
}

function finiteInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function finiteIntOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function arrayValue(value, fallback = []) {
  if (Array.isArray(value)) return value.filter((x) => x != null).map(String);
  if (Array.isArray(fallback)) return fallback.filter((x) => x != null).map(String);
  return [];
}
