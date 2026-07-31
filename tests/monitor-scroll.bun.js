import { afterEach, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { createMonitorUi } from "../scripts/monitor/app.js";
import { createMonitorStore } from "../scripts/monitor/store.js";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let activeApp = null;

afterEach(() => {
  activeApp?.destroy();
  activeApp = null;
});

function createStore() {
  const trace = {
    id: "trace-scroll-test",
    runId: "run-scroll-test",
    createdAt: new Date().toISOString(),
    mode: "reply",
    provider: "test",
    model: "test",
    userText: "测试连续滚轮",
    durationMs: 120,
    attempts: [],
    finalMessages: [{ type: "text", text: "收到" }],
  };
  for (let index = 0; index < 220; index += 1) {
    trace[`field_${index}`] = `value ${index}`;
  }

  const state = {
    traces: [trace],
    session: [],
    inner: null,
    proactive: {
      schedule: null,
      events: [],
      deliveries: [],
      traces: [],
    },
    presence: { kind: "idle", updatedAt: "" },
    sseStatus: "测试",
    lastEvent: "",
    lastDataAt: "",
    agentLog: [],
  };
  return {
    state,
    subscribe: () => () => {},
    refresh: () => {},
    start: () => {},
    stop: () => {},
    clearAgentLog: () => {},
  };
}

test("原文面板连续滚轮事件逐个生效，默认每格滚动 3 行", async () => {
  const setup = await createTestRenderer({
    width: 120,
    height: 32,
    useMouse: true,
  });
  activeApp = createMonitorUi({
    renderer: setup.renderer,
    monitorStore: createStore(),
    port: 3012,
  });

  setup.mockInput.pressKey("5");
  await setup.flush();
  const raw = activeApp.panes.raw.pane;
  const structuredFrame = setup.captureCharFrame();
  expect(structuredFrame).toContain("决策监控");
  expect(structuredFrame).toContain("Trace Inspector");
  expect(structuredFrame).toContain("结构化视图");
  expect(raw.visible).toBe(true);

  setup.mockInput.pressKey("x");
  await setup.flush();
  const rawFrame = setup.captureCharFrame();
  expect(rawFrame).toContain("Raw Trace JSON");
  expect(raw.scrollHeight).toBeGreaterThan(raw.viewport.height);

  const before = raw.scrollTop;
  await setup.mockMouse.scroll(90, 12, "down");
  await setup.mockMouse.scroll(90, 12, "down");
  await setup.mockMouse.scroll(90, 12, "down");
  await setup.flush();

  expect(raw.scrollTop - before).toBeGreaterThanOrEqual(9);

  setup.mockInput.pressKey("6");
  await setup.flush();
  const proactive = activeApp.panes.proactive.pane;
  const proactiveFrame = setup.captureCharFrame();
  expect(proactive.visible).toBe(true);
  expect(proactiveFrame).toContain("Proactive Message Monitor");
  expect(proactiveFrame).toContain("当前调度");
});

test("Bun 监控 Store 直接只读运行数据库", () => {
  const dbFile = path.join(
    os.tmpdir(),
    `monitor-store-${process.pid}-${Date.now()}.db`,
  );
  const db = new Database(dbFile, { create: true, strict: true });
  db.exec(`
    CREATE TABLE agent_traces (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      payloadJson TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT '',
      personaId TEXT NOT NULL
    );
    CREATE TABLE messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      createdAt TEXT,
      time TEXT,
      sender TEXT,
      type TEXT,
      text TEXT,
      transcript TEXT,
      mediaUrl TEXT,
      mediaSrc TEXT,
      duration REAL,
      status TEXT,
      source TEXT,
      metaJson TEXT,
      updatedAt TEXT,
      personaId TEXT NOT NULL
    );
    CREATE TABLE kv (
      key TEXT PRIMARY KEY,
      valueJson TEXT NOT NULL
    );
    CREATE TABLE delivery_outbox (
      id TEXT PRIMARY KEY,
      jobId TEXT,
      seqInJob INTEGER,
      messageId TEXT,
      createdAt TEXT,
      updatedAt TEXT,
      dueAt TEXT,
      status TEXT,
      attempts INTEGER,
      lockedAt TEXT,
      deliveredAt TEXT,
      error TEXT,
      messageJson TEXT,
      metaJson TEXT,
      personaId TEXT NOT NULL
    );
    CREATE TABLE runtime_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      scope TEXT NOT NULL,
      type TEXT NOT NULL,
      level TEXT NOT NULL,
      traceId TEXT,
      outboxId TEXT,
      payloadJson TEXT,
      personaId TEXT NOT NULL
    );
  `);
  const traceInsert = db.query(
    "INSERT INTO agent_traces(payloadJson, personaId) VALUES(?, ?)",
  );
  traceInsert.run(
    JSON.stringify({ id: "old", createdAt: "2026-07-30T01:00:00.000Z" }),
    "test",
  );
  traceInsert.run(
    JSON.stringify({ id: "new", createdAt: "2026-07-30T02:00:00.000Z" }),
    "test",
  );
  db.query(
    "INSERT INTO agent_traces(payloadJson, mode, personaId) VALUES(?, 'proactive', ?)",
  ).run(
    JSON.stringify({
      id: "proactive",
      createdAt: "2026-07-30T01:30:00.000Z",
      mode: "proactive",
      finalMessages: [{ type: "text", text: "在干嘛" }],
    }),
    "test",
  );
  db.query(`
    INSERT INTO messages(
      id, createdAt, time, sender, type, text, transcript, mediaUrl, mediaSrc,
      duration, status, source, metaJson, updatedAt, personaId
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "message-1",
    "2026-07-30T02:01:00.000Z",
    "2026-07-30T02:01:00.000Z",
    "me",
    "text",
    "你好",
    "",
    "",
    "",
    0,
    "sent",
    "user",
    "{}",
    "2026-07-30T02:01:00.000Z",
    "test",
  );
  db.query("INSERT INTO kv(key, valueJson) VALUES(?, ?)").run(
    "persona:test:inner_state",
    JSON.stringify({
      innerState: "正在测试",
      updatedAt: "2026-07-30T02:00:00.000Z",
      journal: [],
    }),
  );
  db.query("INSERT INTO kv(key, valueJson) VALUES(?, ?)").run(
    "persona:test:proactive_schedule",
    JSON.stringify({
      nextAt: "2026-07-30T03:00:00.000Z",
      reason: "agent_decision",
      updatedAt: "2026-07-30T02:00:00.000Z",
    }),
  );
  db.query(`
    INSERT INTO runtime_events(
      id, createdAt, scope, type, level, traceId, outboxId, payloadJson, personaId
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "event-1",
    "2026-07-30T02:00:00.000Z",
    "proactive",
    "decision_completed",
    "info",
    "proactive",
    "",
    JSON.stringify({ noReply: false, messageCount: 1 }),
    "test",
  );
  db.query(`
    INSERT INTO delivery_outbox(
      id, jobId, seqInJob, messageId, createdAt, updatedAt, dueAt, status,
      attempts, lockedAt, deliveredAt, error, messageJson, metaJson, personaId
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "out-1",
    "job-1",
    0,
    "message-proactive",
    "2026-07-30T02:00:00.000Z",
    "2026-07-30T02:00:04.000Z",
    "2026-07-30T02:00:03.000Z",
    "delivered",
    1,
    "2026-07-30T02:00:01.000Z",
    "2026-07-30T02:00:04.000Z",
    "",
    JSON.stringify({ type: "text", text: "在干嘛" }),
    JSON.stringify({ reason: "proactive", traceId: "proactive" }),
    "test",
  );
  db.close();
  const store = createMonitorStore({ port: 0, dbFile, personaId: "test" });

  try {
    store.refresh(true);
    expect(store.state.traces.map((trace) => trace.id)).toEqual(["new", "proactive", "old"]);
    expect(store.state.session[0].text).toBe("你好");
    expect(store.state.inner.innerState).toBe("正在测试");
    expect(store.state.proactive.schedule.reason).toBe("agent_decision");
    expect(store.state.proactive.events[0].type).toBe("decision_completed");
    expect(store.state.proactive.deliveries[0].status).toBe("delivered");
    expect(store.state.proactive.traces[0].id).toBe("proactive");
    expect(store.state.lastDataAt).not.toBe("读取失败");
  } finally {
    store.stop();
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${dbFile}${suffix}`, { force: true });
    }
  }
});
