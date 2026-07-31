import { Database } from "bun:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;

function configuredPersonaId() {
  const value = String(process.env.PERSONA_ID || "default").trim();
  return SAFE_ID.test(value) ? value : "default";
}

function configuredDbFile() {
  const value = String(process.env.RUNTIME_DB_FILE || "data/chat-runtime.db").trim();
  return path.isAbsolute(value) ? value : path.resolve(ROOT, value);
}

function parseJson(value, fallback = null) {
  try {
    return JSON.parse(String(value || ""));
  } catch {
    return fallback;
  }
}

function shortError(error) {
  return String(error?.message || error || "未知错误").replace(/\s+/g, " ").slice(0, 160);
}

export function createMonitorStore({
  port,
  dbFile = configuredDbFile(),
  personaId = configuredPersonaId(),
}) {
  const store = {
    traces: [],
    session: [],
    inner: null,
    proactive: {
      schedule: null,
      events: [],
      deliveries: [],
      traces: [],
    },
    presence: { kind: "?", updatedAt: "" },
    sseStatus: "连接中…",
    lastEvent: "",
    lastDataAt: "",
    agentLog: [],
    agentLogSerial: 0,
    listeners: new Set(),
    fp: "",
    sseTimer: null,
    sseRequest: null,
    connected: false,
    db: null,
    queries: null,
  };

  function notify() {
    for (const fn of store.listeners) fn();
  }

  function subscribe(fn) {
    store.listeners.add(fn);
    return () => store.listeners.delete(fn);
  }

  function openDatabase() {
    if (store.db) return store.db;
    store.db = new Database(dbFile, {
      readonly: true,
      strict: true,
    });
    store.db.exec("PRAGMA busy_timeout = 5000");
    store.queries = {
      traces: store.db.query(`
        SELECT payloadJson
        FROM agent_traces
        WHERE personaId = ?
        ORDER BY seq DESC
        LIMIT ?
      `),
      proactiveTraces: store.db.query(`
        SELECT payloadJson
        FROM agent_traces
        WHERE personaId = ? AND mode = 'proactive'
        ORDER BY seq DESC
        LIMIT ?
      `),
      session: store.db.query(`
        SELECT id, createdAt, time, sender, type, text, transcript,
               mediaUrl, mediaSrc, duration, status, source, metaJson, updatedAt
        FROM messages
        WHERE personaId = ?
        ORDER BY seq DESC
        LIMIT ?
      `),
      inner: store.db.query(`
        SELECT valueJson
        FROM kv
        WHERE key = ? OR key = 'her_inner_state'
        ORDER BY CASE WHEN key = ? THEN 0 ELSE 1 END
        LIMIT 1
      `),
      proactiveSchedule: store.db.query(`
        SELECT valueJson
        FROM kv
        WHERE key = ?
        LIMIT 1
      `),
      proactiveDeliveries: store.db.query(`
        SELECT id, jobId, seqInJob, messageId, createdAt, updatedAt, dueAt,
               status, attempts, lockedAt, deliveredAt, error, messageJson, metaJson
        FROM delivery_outbox
        WHERE personaId = ?
          AND json_extract(metaJson, '$.reason') = 'proactive'
        ORDER BY createdAt DESC, seqInJob DESC
        LIMIT ?
      `),
      runtimeEvents: null,
    };
    ensureRuntimeEventQuery();
    return store.db;
  }

  function ensureRuntimeEventQuery() {
    if (!store.db || store.queries?.runtimeEvents) return;
    const exists = store.db.query(`
      SELECT 1 AS ok
      FROM sqlite_master
      WHERE type = 'table' AND name = 'runtime_events'
      LIMIT 1
    `).get();
    if (!exists) return;
    store.queries.runtimeEvents = store.db.query(`
      SELECT seq, id, createdAt, scope, type, level, traceId, outboxId, payloadJson
      FROM runtime_events
      WHERE personaId = ? AND scope IN ('proactive', 'attention')
      ORDER BY seq DESC
      LIMIT ?
    `);
  }

  function readSnapshot() {
    openDatabase();
    ensureRuntimeEventQuery();
    const recentTraces = store.queries.traces
      .all(personaId, 80)
      .map((row) => parseJson(row.payloadJson))
      .filter(Boolean);
    const proactiveTraces = store.queries.proactiveTraces
      .all(personaId, 40)
      .map((row) => parseJson(row.payloadJson))
      .filter(Boolean);
    const traceById = new Map();
    for (const trace of [...recentTraces, ...proactiveTraces]) {
      const id = trace.id || trace.runId || `${trace.createdAt}:${trace.mode}`;
      if (!traceById.has(id)) traceById.set(id, trace);
    }
    const traces = [...traceById.values()].sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime(),
    );
    const session = store.queries.session
      .all(personaId, 20)
      .reverse()
      .map((row) => ({
        ...row,
        meta: parseJson(row.metaJson, {}),
      }));
    const innerKey = `persona:${personaId}:inner_state`;
    const innerRow = store.queries.inner.get(innerKey, innerKey);
    const inner = innerRow ? parseJson(innerRow.valueJson) : null;
    const scheduleKey = `persona:${personaId}:proactive_schedule`;
    const scheduleRow = store.queries.proactiveSchedule.get(scheduleKey);
    const schedule = scheduleRow ? parseJson(scheduleRow.valueJson) : null;
    const events = store.queries.runtimeEvents
      ? store.queries.runtimeEvents.all(personaId, 160).map((row) => ({
        seq: Number(row.seq || 0),
        id: row.id,
        createdAt: row.createdAt,
        scope: row.scope,
        type: row.type,
        level: row.level,
        traceId: row.traceId,
        outboxId: row.outboxId,
        payload: parseJson(row.payloadJson, {}),
      }))
      : [];
    const deliveries = store.queries.proactiveDeliveries
      .all(personaId, 80)
      .map((row) => ({
        id: row.id,
        jobId: row.jobId,
        seqInJob: Number(row.seqInJob || 0),
        messageId: row.messageId,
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
      }));
    return {
      traces,
      session,
      inner,
      proactive: { schedule, events, deliveries, traces: proactiveTraces, life: inner },
    };
  }

  function snapshotFingerprint({ traces, session, inner, proactive }) {
    const firstTrace = traces[0];
    const lastMessage = session.at(-1);
    const newestEvent = proactive?.events?.[0];
    const newestDelivery = proactive?.deliveries?.[0];
    return [
      traces.length,
      firstTrace?.id || firstTrace?.runId || "",
      firstTrace?.createdAt || "",
      session.length,
      lastMessage?.id || "",
      lastMessage?.updatedAt || lastMessage?.createdAt || "",
      inner?.updatedAt || "",
      proactive?.schedule?.updatedAt || "",
      newestEvent?.seq || newestEvent?.id || "",
      newestDelivery?.updatedAt || "",
      newestDelivery?.status || "",
    ].join("|");
  }

  function refresh(force = false) {
    try {
      const snapshot = readSnapshot();
      const fp = snapshotFingerprint(snapshot);
      const changed = force || fp !== store.fp;
      store.fp = fp;
      store.lastDataAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });
      if (changed) {
        store.traces = snapshot.traces;
        store.session = snapshot.session;
        store.inner = snapshot.inner;
        store.proactive = snapshot.proactive;
        notify();
      }
      return snapshot;
    } catch (error) {
      const message = `数据库读取失败: ${shortError(error)}`;
      if (store.lastEvent !== message) {
        store.lastEvent = message;
        store.lastDataAt = "读取失败";
        notify();
      }
      return null;
    }
  }

  function pushAgentLog(data = {}) {
    store.agentLogSerial += 1;
    store.agentLog.push({ localSeq: store.agentLogSerial, ...data });
    if (store.agentLog.length > 500) {
      store.agentLog.splice(0, store.agentLog.length - 500);
    }
  }

  function clearAgentLog() {
    store.agentLog = [];
    store.agentLogSerial += 1;
    notify();
  }

  function handleSse(event, dataRaw) {
    if (event === "sync:ping") return;
    let data = {};
    try {
      data = JSON.parse(dataRaw);
    } catch {}
    if (event === "presence") {
      store.presence = data;
      store.lastEvent = `presence → ${data.kind}${data.reason ? ` (${data.reason})` : ""}`;
    } else if (event === "session:append") {
      const message = (data.messages || [])[0];
      if (message) {
        store.lastEvent = `${message.sender === "me" ? "我" : "对方"}: ${String(message.text || message.transcript || message.type).slice(0, 36)}`;
      }
    } else if (event === "session:clear") {
      store.lastEvent = data.reset ? "session reset" : "session clear";
    } else if (event === "sync:hello") {
      if (data.presence) store.presence = data.presence;
      store.lastEvent = "SSE hello";
    } else if (event === "agent:log") {
      pushAgentLog(data);
      store.lastEvent = `agent ${data.stage || "log"} → ${data.message || ""}`;
    } else if (event === "runtime:event") {
      store.lastEvent = `主动消息 ${data.type || "event"}`;
    } else {
      return;
    }
    notify();
    refresh(true);
  }

  function retrySse() {
    if (!store.connected || store.sseTimer) return;
    store.sseTimer = setTimeout(() => {
      store.sseTimer = null;
      connectSse();
    }, 3000);
  }

  function connectSse() {
    if (!store.connected || !port) return;
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: "/api/events",
        headers: { Accept: "text/event-stream" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          store.sseStatus = `HTTP ${res.statusCode}`;
          res.resume();
          notify();
          retrySse();
          return;
        }
        store.sseStatus = "已连接";
        notify();
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          let index;
          while ((index = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, index);
            buf = buf.slice(index + 2);
            handleSse(
              /^event: (.+)$/m.exec(frame)?.[1] || "",
              /^data: (.+)$/m.exec(frame)?.[1] || "",
            );
          }
        });
        const drop = () => {
          if (!store.connected) return;
          store.sseStatus = "断开,重连中…";
          notify();
          retrySse();
        };
        res.on("end", drop);
        res.on("error", drop);
      },
    );
    store.sseRequest = req;
    req.on("close", () => {
      if (store.sseRequest === req) store.sseRequest = null;
    });
    req.on("error", () => {
      if (!store.connected) return;
      store.sseStatus = "服务未启动?重连中…";
      notify();
      retrySse();
    });
  }

  function start() {
    if (store.connected) return;
    store.connected = true;
    refresh(true);
    connectSse();
  }

  function stop() {
    store.connected = false;
    if (store.sseTimer) clearTimeout(store.sseTimer);
    store.sseTimer = null;
    store.sseRequest?.destroy();
    store.sseRequest = null;
    store.queries = null;
    store.db?.close();
    store.db = null;
  }

  return {
    state: store,
    subscribe,
    refresh,
    start,
    stop,
    clearAgentLog,
  };
}
