import assert from "node:assert/strict";
import test from "node:test";
import {
  checkFinalOutput,
  extractReasoningText,
  parseAgentMessagePlan,
  validateAgentMessagePlan,
} from "../lib/agent/runner.js";
import {
  normalizeElapsedLifeEpisodes,
  normalizeSubmittedMessagePlan,
} from "../lib/agent/tools.js";
import { trimForTrace } from "../lib/agent/state.js";

const lifeState = "按当前时间更像处于休息后的清醒阶段，是否一直看手机仍不确定。";
const attentionMode = "reachable";
const notificationMode = "interruptible";
const lifeTransition = "continue";
const elapsedLifeEpisodes = [];
const attentionStartsAfterMs = 0;
const incomingRecheckAfterMs = 15 * 60_000;

test("生活片段从当前片段开始时间写起时会裁到上次快照边界", () => {
  const episodes = normalizeElapsedLifeEpisodes([{
    summary: "未持续关注手机，具体安排不明。",
    startedAt: "2026-07-31T14:06:49.342Z",
    endedAt: "2026-08-01T06:04:23.350Z",
    basis: "真实经过了一段时间，但没有可确认的生活信息。",
    certainty: "uncertain",
  }], {
    earliestAt: "2026-07-31T14:07:20.601Z",
    latestAt: "2026-08-01T06:04:34.000Z",
  });

  assert.equal(episodes[0].startedAt, "2026-07-31T14:07:20.601Z");
  assert.equal(episodes[0].endedAt, "2026-08-01T06:04:23.350Z");
});

test("提交计划工具失败会保留真实错误分类", () => {
  assert.deepEqual(
    checkFinalOutput('{"ok":false,"error":"elapsedLifeEpisodes[0] 时间无效"}', ""),
    {
      ok: false,
      reason: "submit_message_plan_failed",
      error: "elapsedLifeEpisodes[0] 时间无效",
    },
  );
});

test("每个消息计划都必须包含本轮生活状态", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
  }));

  assert.equal(validateAgentMessagePlan(plan, "", { maxMessages: 12 }).reason, "life_state_missing_or_too_long");
});

test("决定不发送也能提交生活状态和下次判断时间", async () => {
  const plan = await normalizeSubmittedMessagePlan({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    notificationMode,
    attentionStartsAfterMs,
    incomingRecheckAfterMs,
  });

  assert.deepEqual(plan, {
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    notificationMode,
    attentionStartsAfterMs,
    incomingRecheckAfterMs,
  });
  assert.equal(validateAgentMessagePlan(plan, "", { maxMessages: 12 }).ok, true);
});

test("直接 JSON 兼容模式也会校验生活状态", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [{
      type: "text",
      text: "嗯",
      delaySeconds: 12,
      sendStatus: "typing",
    }],
    noReply: false,
    nextCheckAfterMs: 7_200_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    notificationMode,
    attentionStartsAfterMs,
    incomingRecheckAfterMs,
  }));

  assert.equal(plan.lifeState, lifeState);
  assert.equal(plan.attentionMode, attentionMode);
  assert.equal(plan.messages[0].delayMs, 12_000);
  assert.equal("delaySeconds" in plan.messages[0], false);
  assert.equal(validateAgentMessagePlan(plan, "", { maxMessages: 12 }).ok, true);
});

test("消息计划工具把模型填写的秒转换成内部毫秒", async () => {
  const plan = await normalizeSubmittedMessagePlan({
    messages: [{
      type: "text",
      text: "嗯",
      delaySeconds: 18,
      sendStatus: "typing",
    }],
    noReply: false,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    notificationMode,
    attentionStartsAfterMs,
    incomingRecheckAfterMs,
  });

  assert.equal(plan.messages[0].delayMs, 18_000);
  assert.equal("delaySeconds" in plan.messages[0], false);
});

test("每个消息计划都必须声明当前消息注意力区间", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
  }));

  assert.equal(
    validateAgentMessagePlan(plan, "", { maxMessages: 12 }).reason,
    "attention_mode_missing_or_invalid",
  );
});

test("每个消息计划都必须声明普通通知是否可打断", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    attentionStartsAfterMs,
    incomingRecheckAfterMs,
  }));

  assert.equal(
    validateAgentMessagePlan(plan, "", { maxMessages: 12 }).reason,
    "notification_mode_missing_or_invalid",
  );
});

test("发送后的目标注意力过渡必须明确声明", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    notificationMode,
    incomingRecheckAfterMs,
  }));

  assert.equal(
    validateAgentMessagePlan(plan, "", { maxMessages: 12 }).reason,
    "attention_start_missing_or_out_of_range",
  );
});

test("每轮都必须明确声明是否补入跨时段生活片段", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    attentionMode,
    notificationMode,
    attentionStartsAfterMs,
    incomingRecheckAfterMs,
  }));

  assert.equal(
    validateAgentMessagePlan(plan, "", { maxMessages: 12 }).reason,
    "elapsed_life_episodes_missing_or_invalid",
  );
});

test("每轮都必须明确声明新消息是否触发提前再看", () => {
  const plan = parseAgentMessagePlan(JSON.stringify({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode,
    notificationMode,
    attentionStartsAfterMs,
  }));

  assert.equal(
    validateAgentMessagePlan(plan, "", { maxMessages: 12 }).reason,
    "incoming_recheck_missing_or_out_of_range",
  );
});

test("away 必须明确普通通知能否打断", async () => {
  const interruptible = await normalizeSubmittedMessagePlan({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode: "away",
    notificationMode: "interruptible",
    attentionStartsAfterMs,
    incomingRecheckAfterMs: 10 * 60_000,
  });
  assert.equal(interruptible.notificationMode, "interruptible");

  const suppressed = await normalizeSubmittedMessagePlan({
    messages: [],
    noReply: true,
    nextCheckAfterMs: 3_600_000,
    lifeState,
    lifeTransition,
    elapsedLifeEpisodes,
    attentionMode: "away",
    notificationMode: "suppressed",
    attentionStartsAfterMs,
    incomingRecheckAfterMs: 0,
  });
  assert.equal(suppressed.notificationMode, "suppressed");
});

test("通知可打断的 away 不能把通知再看关闭", async () => {
  await assert.rejects(
    normalizeSubmittedMessagePlan({
      messages: [],
      noReply: true,
      nextCheckAfterMs: 3_600_000,
      lifeState,
      lifeTransition,
      elapsedLifeEpisodes,
      attentionMode: "away",
      notificationMode: "interruptible",
      attentionStartsAfterMs,
      incomingRecheckAfterMs: 0,
    }),
    /incomingRecheckAfterMs 必须大于 0/,
  );
});

test("通知再看必须早于自然检查才算可打断", async () => {
  await assert.rejects(
    normalizeSubmittedMessagePlan({
      messages: [],
      noReply: true,
      nextCheckAfterMs: 3_600_000,
      lifeState,
      lifeTransition,
      elapsedLifeEpisodes,
      attentionMode: "away",
      notificationMode: "interruptible",
      attentionStartsAfterMs,
      incomingRecheckAfterMs: 3_600_000,
    }),
    /必须小于 nextCheckAfterMs/,
  );
});

test("监控会提取中转返回的 reasoning rawContent 正文", () => {
  const text = extractReasoningText([
    {
      type: "reasoning_text",
      text: "先理解上下文。",
    },
    {
      type: "reasoning_text",
      text: "再决定如何回复。",
    },
  ]);

  assert.equal(text, "先理解上下文。\n\n再决定如何回复。");
});

test("思考正文写入 Trace 时不套用普通日志的 1600 字截断", () => {
  const reasoning = "思".repeat(3000);
  const trace = trimForTrace({
    attempts: [{
      items: [{
        type: "reasoning_item",
        content: reasoning,
      }],
    }],
  });

  assert.equal(trace.attempts[0].items[0].content.length, reasoning.length);
});
