import assert from "node:assert/strict";
import test from "node:test";
import {
  computeProactiveRetryState,
  createProactiveScheduler,
  PROACTIVE_BUSY_DELAY_MS,
  PROACTIVE_CIRCUIT_OPEN_AFTER,
  PROACTIVE_RETRY_DELAY_MS,
  PROACTIVE_RETRY_MAX_DELAY_MS,
} from "../lib/proactive-scheduler.js";

function createHarness({
  initialSchedule = null,
  pending = {},
  decision = async () => ({
    noReply: true,
    messages: [],
    plan: { nextCheckAfterMs: 3_600_000 },
  }),
} = {}) {
  let nowMs = Date.parse("2026-07-30T00:00:00.000Z");
  let saved = initialSchedule;
  let timer = null;
  const savedHistory = [];
  const delivered = [];
  const accepted = [];
  const cancelled = [];
  const errors = [];
  const events = [];
  let readyCount = 0;
  const scheduler = createProactiveScheduler({
    enabled: () => true,
    personaId: () => "persona-test",
    loadSchedule: () => saved,
    saveSchedule: (value) => {
      saved = value;
      savedHistory.push(value);
    },
    pendingWork: () => pending,
    decide: decision,
    accept: async (result) => accepted.push(result),
    deliver: async (result) => delivered.push(result),
    cancelPendingDeliveries: (reason) => cancelled.push(reason),
    onReady: () => {
      readyCount++;
    },
    onError: (error) => errors.push(String(error.message || error)),
    onEvent: (event) => events.push(event),
    now: () => nowMs,
    setTimer: (callback, delayMs) => {
      timer = { callback, delayMs, cleared: false };
      return timer;
    },
    clearTimer: (target) => {
      target.cleared = true;
      if (timer === target) timer = null;
    },
  });
  return {
    scheduler,
    get saved() {
      return saved;
    },
    get timer() {
      return timer;
    },
    savedHistory,
    delivered,
    accepted,
    cancelled,
    errors,
    events,
    get readyCount() {
      return readyCount;
    },
    setPending(value) {
      pending = value;
    },
    advance(ms) {
      nowMs += ms;
    },
  };
}

test("重启后恢复尚未到期的主动判断时间", () => {
  const harness = createHarness({
    initialSchedule: {
      personaId: "persona-test",
      nextAt: "2026-07-30T02:00:00.000Z",
      reason: "agent_decision",
      updatedAt: "2026-07-29T23:00:00.000Z",
    },
  });

  const restored = harness.scheduler.restore();

  assert.equal(restored.reason, "resume_saved_schedule");
  assert.equal(restored.nextAt, "2026-07-30T02:00:00.000Z");
  assert.equal(harness.timer.delayMs, 2 * 60 * 60_000);
});

test("主动判断选择不发时仍保存下一次判断", async () => {
  const harness = createHarness();

  const result = await harness.scheduler.runNow();

  assert.equal(result.noReply, true);
  assert.equal(result.delivered, 0);
  assert.equal(harness.delivered.length, 0);
  assert.equal(harness.accepted.length, 1);
  assert.equal(harness.saved.reason, "agent_decision");
  assert.equal(harness.saved.nextAt, "2026-07-30T01:00:00.000Z");
  assert.equal(harness.readyCount, 1);
  assert.ok(harness.events.some((event) => event.type === "decision_started"));
  assert.ok(harness.events.some(
    (event) => event.type === "decision_completed" && event.noReply === true,
  ));
});

test("主动判断决定发送时进入投递回调并继续安排下一次判断", async () => {
  const harness = createHarness({
    decision: async () => ({
      noReply: false,
      messages: [{ type: "text", text: "在干嘛" }],
      traceId: "trace-test",
      plan: { nextCheckAfterMs: 7_200_000 },
    }),
  });

  const result = await harness.scheduler.runNow();

  assert.equal(result.delivered, 1);
  assert.equal(harness.delivered.length, 1);
  assert.equal(harness.accepted.length, 1);
  assert.equal(harness.delivered[0].traceId, "trace-test");
  assert.equal(harness.saved.nextAt, "2026-07-30T02:00:00.000Z");
  assert.ok(harness.events.some(
    (event) => event.type === "delivery_enqueued" && event.count === 1,
  ));
});

test("对话或投递进行中时不会并发主动联系", async () => {
  const harness = createHarness({ pending: { replyRunning: 1 } });

  const result = await harness.scheduler.runNow();

  assert.equal(result.skipped, "conversation_in_progress");
  assert.equal(harness.saved.reason, "conversation_in_progress");
  assert.equal(harness.timer.delayMs, PROACTIVE_BUSY_DELAY_MS);
  assert.ok(harness.events.some(
    (event) => event.type === "skipped" && event.reason === "conversation_in_progress",
  ));
});

test("用户新消息会使正在生成的主动决定失效", async () => {
  let release;
  const harness = createHarness({
    decision: () => new Promise((resolve) => {
      release = resolve;
    }),
  });

  const running = harness.scheduler.runNow();
  await Promise.resolve();
  harness.scheduler.supersede({
    pauseReason: "awaiting_reply_decision",
    cancelReason: "superseded_by_new_user_message",
  });
  release({
    noReply: false,
    messages: [{ type: "text", text: "这条不能再发" }],
    plan: { nextCheckAfterMs: 3_600_000 },
  });
  const result = await running;

  assert.equal(result.skipped, "superseded");
  assert.equal(harness.delivered.length, 0);
  assert.equal(harness.accepted.length, 0);
  assert.deepEqual(harness.cancelled, ["superseded_by_new_user_message"]);
  assert.equal(harness.saved.nextAt, null);
  assert.equal(harness.saved.reason, "awaiting_reply_decision");
});

test("主动判断技术失败会安排重试而不是伪装成人物沉默", async () => {
  const harness = createHarness({
    decision: async () => {
      throw new Error("model unavailable");
    },
  });

  await assert.rejects(harness.scheduler.runNow(), /model unavailable/);

  assert.equal(harness.saved.reason, "technical_retry");
  assert.equal(harness.timer.delayMs, PROACTIVE_RETRY_DELAY_MS);
  assert.equal(harness.saved.technicalFailureCount, 1);
  assert.equal(harness.saved.circuitOpen, false);
  assert.deepEqual(harness.errors, ["model unavailable"]);
});

test("主动判断连续技术失败采用指数退避并在阈值后打开熔断", async () => {
  const harness = createHarness({
    decision: async () => {
      throw new Error("model unavailable");
    },
  });

  for (let failure = 1; failure <= PROACTIVE_CIRCUIT_OPEN_AFTER; failure++) {
    await assert.rejects(harness.scheduler.runNow(), /model unavailable/);
    assert.equal(harness.saved.technicalFailureCount, failure);
    assert.equal(
      harness.timer.delayMs,
      Math.min(PROACTIVE_RETRY_MAX_DELAY_MS, PROACTIVE_RETRY_DELAY_MS * (2 ** (failure - 1))),
    );
  }

  assert.equal(harness.saved.reason, "technical_circuit_open");
  assert.equal(harness.saved.circuitOpen, true);
  assert.ok(harness.events.some(
    (event) => event.type === "decision_failed"
      && event.technicalFailureCount === PROACTIVE_CIRCUIT_OPEN_AFTER
      && event.circuitOpen === true,
  ));
});

test("主动技术重试间隔有最大上限", () => {
  const retry = computeProactiveRetryState(50);

  assert.equal(retry.retryDelayMs, PROACTIVE_RETRY_MAX_DELAY_MS);
  assert.equal(retry.circuitOpen, true);
});
