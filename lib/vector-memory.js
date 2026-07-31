import * as sqliteVec from "sqlite-vec";
import { getPersonaId } from "./persona-context.js";
import { getDb } from "./runtime-db.js";
import { configureSystemHttpProxy } from "./system-http-proxy.js";

const MODEL_ID = process.env.LOCAL_EMBEDDING_MODEL || "onnx-community/bge-small-zh-v1.5-ONNX";
const DIMENSIONS = 512;
const QUERY_PREFIX = "为这个句子生成表示以用于检索相关文章：";
const PREFERRED_DEVICE = process.env.LOCAL_EMBEDDING_DEVICE || (process.platform === "win32" ? "dml" : "cpu");
const PREFERRED_DEVICE_ID = Number.parseInt(process.env.LOCAL_EMBEDDING_DEVICE_ID || "", 10);

let schemaReady = false;
let vectorEnabled = true;
let embedderPromise = null;
let embedderReady = false;
let activeDevice = PREFERRED_DEVICE;

export function vectorMemoryStatus() {
  try {
    const db = ensureVectorSchema();
    const personaId = getPersonaId();
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS n
      FROM conversation_events
      WHERE personaId = ? AND trim(text) <> ''
    `).get(personaId)?.n || 0);
    const indexed = Number(db.prepare(`
      SELECT COUNT(*) AS n
      FROM conversation_vector_meta
      WHERE personaId = ? AND status = 'indexed'
    `).get(personaId)?.n || 0);
    const skipped = Number(db.prepare(`
      SELECT COUNT(*) AS n
      FROM conversation_vector_meta
      WHERE personaId = ? AND status = 'skipped'
    `).get(personaId)?.n || 0);
    return { enabled: vectorEnabled, ready: embedderReady, model: MODEL_ID, device: activeDevice, dimensions: DIMENSIONS, total, indexed, skipped };
  } catch (error) {
    return { enabled: false, model: MODEL_ID, device: activeDevice, dimensions: DIMENSIONS, error: String(error?.message || error) };
  }
}

export async function indexPendingConversationEvents({ limit = 64 } = {}) {
  const db = ensureVectorSchema();
  if (!vectorEnabled) return { indexed: 0, skipped: 0, remaining: 0, enabled: false };
  const personaId = getPersonaId();
  const batchSize = Math.max(1, Math.min(128, Number(limit) || 64));
  const rows = db.prepare(`
    SELECT
      e.seq,
      e.eventId,
      e.text,
      e.contentHash,
      e.sourceKind,
      (
        SELECT p.text FROM conversation_events p
        WHERE p.personaId = e.personaId
          AND p.sourceKind = e.sourceKind
          AND (p.occurredAt, p.seq) < (e.occurredAt, e.seq)
        ORDER BY p.occurredAt DESC, p.seq DESC
        LIMIT 1
      ) AS previousText,
      (
        SELECT n.text FROM conversation_events n
        WHERE n.personaId = e.personaId
          AND n.sourceKind = e.sourceKind
          AND (n.occurredAt, n.seq) > (e.occurredAt, e.seq)
        ORDER BY n.occurredAt ASC, n.seq ASC
        LIMIT 1
      ) AS nextText
    FROM conversation_events e
    LEFT JOIN conversation_vector_meta m ON m.eventSeq = e.seq
    WHERE e.personaId = ?
      AND trim(e.text) <> ''
      AND (
        m.eventSeq IS NULL
        OR m.contentHash <> e.contentHash
        OR m.model <> ?
      )
    ORDER BY CASE e.sourceKind WHEN 'runtime' THEN 0 ELSE 1 END, e.occurredAt DESC, e.seq DESC
    LIMIT ?
  `).all(personaId, MODEL_ID, batchSize);
  if (!rows.length) return { indexed: 0, skipped: 0, remaining: 0, enabled: true };

  const candidates = [];
  const skippedRows = [];
  const vectorWriter = createConversationVectorWriter(db);
  for (const row of rows) {
    if (!isInformativeText(row.text)) {
      skippedRows.push(row);
      continue;
    }
    candidates.push({
      ...row,
      embeddingText: buildDialogueWindow(row.previousText, row.text, row.nextText),
    });
  }

  if (skippedRows.length) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of skippedRows) {
        vectorWriter.remove(row.seq);
        upsertVectorMeta(db, row, "skipped", 0);
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  if (candidates.length) {
    const embedder = await getEmbedder();
    const output = await embedder(candidates.map((row) => row.embeddingText), {
      pooling: "cls",
      normalize: true,
    });
    const vectors = output.tolist();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (let index = 0; index < candidates.length; index++) {
        const row = candidates[index];
        const vector = Float32Array.from(vectors[index] || []);
        if (vector.length !== DIMENSIONS) throw new Error(`本地向量维度异常: ${vector.length}`);
        vectorWriter.replace(row.seq, Buffer.from(vector.buffer));
        upsertVectorMeta(db, row, "indexed", vector.length);
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  const remaining = Number(db.prepare(`
    SELECT COUNT(*) AS n
    FROM conversation_events e
    LEFT JOIN conversation_vector_meta m ON m.eventSeq = e.seq
    WHERE e.personaId = ?
      AND trim(e.text) <> ''
      AND (m.eventSeq IS NULL OR m.contentHash <> e.contentHash OR m.model <> ?)
  `).get(personaId, MODEL_ID)?.n || 0);
  return { indexed: candidates.length, skipped: skippedRows.length, remaining, enabled: true };
}

export function createConversationVectorWriter(db) {
  const removeVector = db.prepare(`
    DELETE FROM conversation_event_vectors
    WHERE event_seq = ?
  `);
  const insertVector = db.prepare(`
    INSERT INTO conversation_event_vectors(event_seq, embedding)
    VALUES(?, ?)
  `);
  return {
    remove(eventSeq) {
      return removeVector.run(BigInt(eventSeq));
    },
    replace(eventSeq, embedding) {
      const key = BigInt(eventSeq);
      removeVector.run(key);
      return insertVector.run(key, embedding);
    },
  };
}

export async function searchConversationVectors(query, {
  sender = "any",
  type = "any",
  limit = 12,
  initialize = false,
} = {}) {
  const text = String(query || "").trim();
  if (!text) return [];
  const db = ensureVectorSchema();
  if (!vectorEnabled) return [];
  if (!embedderReady && !initialize) return [];
  const embedder = await getEmbedder();
  const output = await embedder(`${QUERY_PREFIX}${text}`, { pooling: "cls", normalize: true });
  const vector = Float32Array.from(output.tolist()[0] || []);
  if (vector.length !== DIMENSIONS) return [];
  const k = Math.max(8, Math.min(80, (Number(limit) || 12) * 5));
  const role = sender === "me" || sender === "user" ? "user" : sender === "her" || sender === "persona" ? "persona" : "";
  const messageType = type === "any" ? "" : String(type || "");
  const rows = db.prepare(`
    SELECT e.*, nearest.distance AS vectorDistance
    FROM (
      SELECT event_seq, distance
      FROM conversation_event_vectors
      WHERE embedding MATCH ? AND k = ?
      ORDER BY distance
    ) nearest
    JOIN conversation_events e ON e.seq = nearest.event_seq
    WHERE e.personaId = ?
      AND (? = '' OR e.role = ?)
      AND (? = '' OR e.type = ?)
    ORDER BY nearest.distance ASC
    LIMIT ?
  `).all(Buffer.from(vector.buffer), k, getPersonaId(), role, role, messageType, messageType, Math.max(1, Number(limit) || 12));
  return rows.map((row) => ({
    eventId: row.eventId,
    id: row.sourceId,
    index: row.recordIndex,
    recordIndex: row.recordIndex,
    personaId: row.personaId,
    sourceKind: row.sourceKind,
    source: row.sourceKind === "archive" ? "archive" : "runtime",
    time: row.occurredAt || "",
    createdAt: row.occurredAt || "",
    sender: row.role === "user" ? "me" : "her",
    role: row.role,
    type: row.type || "text",
    text: row.text || "",
    vectorDistance: Number(row.vectorDistance),
  }));
}

function ensureVectorSchema() {
  const db = getDb();
  if (schemaReady) return db;
  try {
    sqliteVec.load(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_vector_meta (
        eventSeq INTEGER PRIMARY KEY,
        personaId TEXT NOT NULL,
        eventId TEXT NOT NULL,
        contentHash TEXT NOT NULL,
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_vector_meta_persona_status
        ON conversation_vector_meta(personaId, status);
      CREATE VIRTUAL TABLE IF NOT EXISTS conversation_event_vectors
        USING vec0(event_seq INTEGER PRIMARY KEY, embedding FLOAT[512]);
    `);
  } catch (error) {
    vectorEnabled = false;
    throw error;
  }
  schemaReady = true;
  return db;
}

async function getEmbedder() {
  if (!embedderPromise) {
    configureSystemHttpProxy();
    embedderPromise = import("@huggingface/transformers")
      .then(async ({ pipeline }) => {
        try {
          const sessionOptions = PREFERRED_DEVICE === "dml" && Number.isInteger(PREFERRED_DEVICE_ID)
            ? { executionProviders: [{ name: "dml", deviceId: PREFERRED_DEVICE_ID }] }
            : undefined;
          return await pipeline("feature-extraction", MODEL_ID, {
            dtype: "q8",
            device: PREFERRED_DEVICE,
            session_options: sessionOptions,
          });
        } catch (error) {
          if (PREFERRED_DEVICE === "cpu") throw error;
          activeDevice = "cpu";
          return pipeline("feature-extraction", MODEL_ID, { dtype: "q8", device: "cpu" });
        }
      })
      .then((embedder) => {
        embedderReady = true;
        return embedder;
      })
      .catch((error) => {
        embedderPromise = null;
        embedderReady = false;
        throw error;
      });
  }
  return embedderPromise;
}

function upsertVectorMeta(db, row, status, dimensions) {
  db.prepare(`
    INSERT INTO conversation_vector_meta(
      eventSeq, personaId, eventId, contentHash, model, dimensions, status, updatedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(eventSeq) DO UPDATE SET
      contentHash=excluded.contentHash,
      model=excluded.model,
      dimensions=excluded.dimensions,
      status=excluded.status,
      updatedAt=excluded.updatedAt
  `).run(
    row.seq,
    getPersonaId(),
    row.eventId,
    row.contentHash || "",
    MODEL_ID,
    dimensions,
    status,
    new Date().toISOString(),
  );
}

function buildDialogueWindow(previousText, text, nextText) {
  return [previousText, text, nextText]
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 1000);
}

function isInformativeText(value) {
  const text = String(value || "").replace(/\s+/g, "").trim();
  if ([...text].length < 2) return false;
  return !/^(嗯+|哦+|啊+|哈+|好+|行|可以|知道了|收到|晚安|早安|[?？!！。.，,]+)$/.test(text);
}
