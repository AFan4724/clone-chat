import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProactiveRows,
  buildRawRows,
  buildTraceInspectorRows,
  buildTranscriptRows,
} from "../scripts/monitor/format.js";

function textOf(rows) {
  return rows.map((row) => row.text).join("\n");
}

test("Trace Inspector 分层展示已知字段并保留未知字段入口", () => {
  const trace = {
    id: "trace-test",
    runId: "run-test",
    createdAt: "2026-07-30T02:00:00.000Z",
    provider: "openai",
    model: "gpt-test",
    mode: "reply",
    inputType: "text",
    userText: "你好",
    inputReceiptContext: {
      kind: "received_user_messages",
      noticedAt: "2026-07-30T02:00:00.000Z",
      messageCount: 1,
      oldestAgeMs: 3_600_000,
      oldestAgeText: "1 小时",
      delayed: true,
      messages: [{
        sentAt: "2026-07-30T01:00:00.000Z",
      }],
    },
    conversationContext: {
      activeTopic: "问候",
      relationshipMood: "平静",
      recentMessages: [],
      lastTurns: [],
      continuityNotes: [],
      openLoops: [],
    },
    runtimeEvents: [
      {
        elapsedMs: 12,
        stage: "tool:done",
        level: "ok",
        message: "工具完成",
        tool: "recall_memory",
      },
    ],
    attempts: [
      {
        attempt: 1,
        items: [
          {
            type: "reasoning_item",
            content: "先核对最近对话，再判断这次最自然的回应。",
          },
          { type: "tool_call_item", name: "recall_memory" },
          {
            type: "tool_call_output_item",
            name: "recall_memory",
            content: "{\"ok\":true}",
          },
        ],
        localGuard: { ok: true },
      },
    ],
    finalMessages: [
      { type: "text", text: "嗨", delayMs: 1000, sendStatus: "typing" },
    ],
    guardEvents: [{ type: "guard-pass", reason: "ok" }],
    durationMs: 1200,
    customField: {
      nested: "原始值不能丢",
    },
  };

  const compact = textOf(buildTraceInspectorRows(trace));
  const full = textOf(buildTraceInspectorRows(trace, { full: true }));
  const transcript = textOf(buildTranscriptRows(trace, { full: true }));
  const raw = textOf(buildRawRows(trace));

  assert.match(compact, /User input/);
  assert.match(compact, /原始发送/);
  assert.match(compact, /已经过 1 小时/);
  assert.match(compact, /Context/);
  assert.match(compact, /Execution timeline/);
  assert.match(compact, /Model attempt #1/);
  assert.match(compact, /Final result/);
  assert.match(compact, /x 完整原始 JSON/);
  assert.match(full, /customField/);
  assert.match(full, /原始值不能丢/);
  assert.match(full, /Reasoning/);
  assert.match(full, /先核对最近对话/);
  assert.match(transcript, /Reasoning/);
  assert.match(transcript, /先核对最近对话/);
  assert.match(raw, /"customField"/);
  assert.match(raw, /"nested": "原始值不能丢"/);
});

test("主动消息监控完整展示调度、决策、事件和投递状态", () => {
  const rows = buildProactiveRows({
    life: {
      lifeState: "当前更像进入一段不会持续看手机的生活节奏",
      lastLifeEvaluation: {
        kind: "system_reassessment",
        evaluatedAt: "2026-07-30T02:00:00.000Z",
      },
      attentionMode: "away",
      notificationMode: "interruptible",
      attentionUntil: "2026-07-30T03:00:00.000Z",
      incomingRecheckAfterMs: 15 * 60_000,
      lifeEpisode: {
        id: "life-current",
        startedAt: "2026-07-30T02:00:00.000Z",
        basis: "承接一段已完成的休息片段",
        certainty: "inferred",
      },
      lifeEpisodes: [{
        id: "life-rest",
        startedAt: "2026-07-29T20:00:00.000Z",
        endedAt: "2026-07-30T02:00:00.000Z",
        summary: "一段连续休息",
        certainty: "inferred",
      }],
    },
    schedule: {
      nextAt: "2026-07-30T03:00:00.000Z",
      reason: "agent_decision",
      updatedAt: "2026-07-30T02:00:00.000Z",
      technicalFailureCount: 4,
      circuitOpen: true,
      lastTechnicalError: "上游请求超时",
    },
    traces: [{
      id: "trace-proactive",
      createdAt: "2026-07-30T02:00:00.000Z",
      mode: "proactive",
      durationMs: 1200,
      finalMessages: [{ type: "text", text: "在干嘛" }],
    }],
    events: [
      {
        id: "event-4",
        createdAt: "2026-07-30T02:21:00.000Z",
        type: "message_retry_scheduled",
        level: "warn",
        payload: {
          jobId: "reply-job",
          attempts: 1,
          maxAttempts: 3,
          dueAt: "2026-07-30T02:21:05.000Z",
          error: "消息计划格式无效",
        },
      },
      {
        id: "event-3",
        createdAt: "2026-07-30T02:20:00.000Z",
        type: "message_processing_started",
        level: "info",
        payload: {
          jobId: "reply-job",
          messageCount: 1,
          waitedMs: 15 * 60_000,
          attentionReason: "attention_notification_recheck",
        },
      },
      {
        id: "event-2",
        createdAt: "2026-07-30T02:05:00.000Z",
        type: "message_deferred",
        level: "info",
        payload: {
          messageId: "user-message",
          dueAt: "2026-07-30T03:00:00.000Z",
          notificationRecheck: true,
        },
      },
      {
        id: "event-1",
        createdAt: "2026-07-30T02:00:01.000Z",
        type: "decision_completed",
        level: "info",
        traceId: "trace-proactive",
        payload: {
          noReply: false,
          messageCount: 1,
          nextCheckAfterMs: 3_600_000,
          attentionMode: "away",
          notificationMode: "interruptible",
          incomingRecheckAfterMs: 15 * 60_000,
        },
      },
    ],
    deliveries: [{
      id: "out-1",
      status: "delivered",
      dueAt: "2026-07-30T02:00:03.000Z",
      deliveredAt: "2026-07-30T02:00:04.000Z",
      attempts: 1,
      message: { type: "text", text: "在干嘛" },
      meta: { reason: "proactive" },
    }],
  }, {
    now: Date.parse("2026-07-30T02:30:00.000Z"),
  });
  const text = textOf(rows);

  assert.match(text, /当前调度/);
  assert.match(text, /当前生活与消息注意力/);
  assert.match(text, /暂不关注新消息/);
  assert.match(text, /通知策略/);
  assert.match(text, /普通通知可打断/);
  assert.match(text, /新消息通知触发提前再看/);
  assert.match(text, /系统评估（非人物行为证据）/);
  assert.match(text, /连续失败 4 次/);
  assert.match(text, /熔断中/);
  assert.match(text, /一段连续休息/);
  assert.match(text, /Agent 决定下次检查/);
  assert.match(text, /主动决策/);
  assert.match(text, /在干嘛/);
  assert.match(text, /主动决策完成/);
  assert.match(text, /新消息暂存/);
  assert.match(text, /新消息通知触发本次查看/);
  assert.match(text, /消息处理技术失败，已重试/);
  assert.match(text, /消息计划格式无效/);
  assert.match(text, /已送达/);
});
