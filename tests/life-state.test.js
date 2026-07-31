import assert from "node:assert/strict";
import test from "node:test";
import {
  ATTENTION_MODE_AWAY,
  ATTENTION_MODE_REACHABLE,
  buildLifeStateUpdate,
  NOTIFICATION_MODE_INTERRUPTIBLE,
  NOTIFICATION_MODE_SUPPRESSED,
  needsAttentionPolicyMigration,
  normalizeInnerStateSnapshot,
  resolveIncomingAttention,
} from "../lib/inner-state.js";

test("旧人物状态会补齐生活轨迹字段且保留原内心状态", () => {
  const state = normalizeInnerStateSnapshot({
    innerState: "原来的内心状态",
    updatedAt: "2026-07-27T00:00:00.000Z",
    journal: [{ time: "2026-07-27T00:00:00.000Z", event: "旧记录" }],
  }, {
    innerState: "默认内心状态",
    lifeState: "暂无可靠生活轨迹",
    updatedAt: "2026-07-30T00:00:00.000Z",
    lifeUpdatedAt: "2026-07-30T00:00:00.000Z",
    journal: [],
    lifeJournal: [],
    baselineEvidence: [],
  }, "persona-test");

  assert.equal(state.personaId, "persona-test");
  assert.equal(state.innerState, "原来的内心状态");
  assert.equal(state.lifeState, "暂无可靠生活轨迹");
  assert.equal(state.updatedAt, "2026-07-27T00:00:00.000Z");
  assert.equal(state.lifeUpdatedAt, "2026-07-30T00:00:00.000Z");
  assert.deepEqual(state.lifeJournal, []);
  assert.equal(state.attentionMode, ATTENTION_MODE_REACHABLE);
  assert.equal(state.notificationMode, NOTIFICATION_MODE_INTERRUPTIBLE);
  assert.equal(state.notificationModeConfigured, false);
  assert.equal(state.incomingRecheckAfterMs, 0);
  assert.equal(state.incomingRecheckConfigured, false);
});

test("生活状态更新不改写内心状态时间，并记录真正的轨迹变化", () => {
  const current = {
    innerState: "关系态度保持不变",
    updatedAt: "2026-07-27T00:00:00.000Z",
    lifeState: "大概在休息，不一定看手机",
    lifeUpdatedAt: "2026-07-29T00:00:00.000Z",
    lifeJournal: [],
  };
  const result = buildLifeStateUpdate(
    current,
    "更接近清醒后的空闲阶段，但仍不确定是否一直看手机",
    "2026-07-30T01:00:00.000Z",
    {
      attentionMode: ATTENTION_MODE_AWAY,
      notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
      incomingRecheckAfterMs: 20 * 60_000,
      nextCheckAfterMs: 3_600_000,
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.state.innerState, current.innerState);
  assert.equal(result.state.updatedAt, current.updatedAt);
  assert.equal(result.state.lifeUpdatedAt, "2026-07-30T01:00:00.000Z");
  assert.equal(result.state.lifeJournal.length, 1);
  assert.equal(result.state.lifeJournal[0].state, result.state.lifeState);
  assert.equal(result.state.attentionMode, ATTENTION_MODE_AWAY);
  assert.equal(result.state.attentionUntil, "2026-07-30T02:00:00.000Z");
  assert.equal(result.state.incomingRecheckConfigured, true);
});

test("相同生活状态会刷新判断时间但不会制造重复轨迹", () => {
  const current = {
    lifeState: "目前更像在休息",
    lifeUpdatedAt: "2026-07-30T01:00:00.000Z",
    lifeJournal: [{ time: "2026-07-30T01:00:00.000Z", state: "目前更像在休息" }],
  };
  const result = buildLifeStateUpdate(
    current,
    "目前更像在休息",
    "2026-07-30T02:00:00.000Z",
  );

  assert.equal(result.ok, true);
  assert.equal(result.state.lifeUpdatedAt, "2026-07-30T02:00:00.000Z");
  assert.equal(result.state.lifeJournal.length, 1);
});

test("暂不关注区间内的新消息会延后，区间结束后会放行", () => {
  const state = {
    attentionMode: ATTENTION_MODE_AWAY,
    notificationMode: NOTIFICATION_MODE_SUPPRESSED,
    attentionUntil: "2026-07-30T02:00:00.000Z",
  };

  const deferred = resolveIncomingAttention(state, Date.parse("2026-07-30T01:00:00.000Z"));
  assert.equal(deferred.defer, true);
  assert.equal(deferred.dueAt, "2026-07-30T02:00:00.000Z");
  assert.equal(deferred.reason, "attention_notifications_suppressed");

  const released = resolveIncomingAttention(state, Date.parse("2026-07-30T02:00:00.000Z"));
  assert.equal(released.defer, false);
  assert.equal(released.reason, "attention_window_elapsed");
});

test("暂不关注时可由新消息通知提前重新查看，且处理时沿用首次通知时间", () => {
  const state = {
    attentionMode: ATTENTION_MODE_AWAY,
    notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
    notificationModeConfigured: true,
    attentionUntil: "2026-07-30T04:00:00.000Z",
    incomingRecheckAfterMs: 20 * 60_000,
    incomingRecheckConfigured: true,
  };
  const notificationAt = "2026-07-30T01:00:00.000Z";

  const deferred = resolveIncomingAttention(
    state,
    Date.parse(notificationAt),
    { notificationAt },
  );
  assert.equal(deferred.defer, true);
  assert.equal(deferred.dueAt, "2026-07-30T01:20:00.000Z");
  assert.equal(deferred.passiveDueAt, "2026-07-30T04:00:00.000Z");
  assert.equal(deferred.notificationRecheck, true);
  assert.equal(deferred.reason, "attention_notification_recheck_pending");

  const released = resolveIncomingAttention(
    state,
    Date.parse("2026-07-30T01:20:00.000Z"),
    { notificationAt },
  );
  assert.equal(released.defer, false);
  assert.equal(released.reason, "attention_notification_recheck");
});

test("人物正在处理当前对话时，新到消息不会被 away 状态再次隔开", () => {
  const state = {
    attentionMode: ATTENTION_MODE_AWAY,
    notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
    notificationModeConfigured: true,
    attentionUntil: "2026-07-30T04:00:00.000Z",
    incomingRecheckAfterMs: 20 * 60_000,
    incomingRecheckConfigured: true,
  };
  const attention = resolveIncomingAttention(
    state,
    Date.parse("2026-07-30T01:00:00.000Z"),
    {
      notificationAt: "2026-07-30T01:00:00.000Z",
      currentlyNoticing: true,
    },
  );

  assert.equal(attention.defer, false);
  assert.equal(attention.reason, "attention_currently_noticing");
});

test("旧状态首次收到新消息时直接交给人物补齐通知再看策略", () => {
  const attention = resolveIncomingAttention(
    {
      attentionMode: ATTENTION_MODE_AWAY,
      notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
      attentionUntil: "2026-07-30T04:00:00.000Z",
      incomingRecheckAfterMs: 0,
      incomingRecheckConfigured: true,
      notificationModeConfigured: false,
    },
    Date.parse("2026-07-30T01:00:00.000Z"),
    { notificationAt: "2026-07-30T01:00:00.000Z" },
  );

  assert.equal(attention.defer, false);
  assert.equal(attention.reason, "attention_policy_migration");
});

test("通知策略和提前再看策略都确认后才算迁移完成", () => {
  assert.equal(needsAttentionPolicyMigration({
    incomingRecheckConfigured: true,
    notificationModeConfigured: false,
  }), true);
  assert.equal(needsAttentionPolicyMigration({
    incomingRecheckConfigured: true,
    notificationModeConfigured: true,
  }), false);
});

test("发送后先保留可回应窗口，再进入暂不关注状态", () => {
  const result = buildLifeStateUpdate(
    {
      lifeState: "仍在当前生活片段",
      lifeUpdatedAt: "2026-07-30T00:00:00.000Z",
      attentionMode: ATTENTION_MODE_REACHABLE,
      attentionTargetMode: ATTENTION_MODE_REACHABLE,
      lifeJournal: [],
    },
    "准备转入一段不持续看手机的节奏",
    "2026-07-30T01:00:00.000Z",
    {
      lifeTransition: "continue",
      attentionMode: ATTENTION_MODE_AWAY,
      notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
      incomingRecheckAfterMs: 10 * 60_000,
      attentionStartsAfterMs: 5 * 60_000,
      attentionBaseAt: "2026-07-30T01:00:30.000Z",
      nextCheckAfterMs: 4 * 60 * 60_000,
      traceId: "trace-test",
    },
  );

  assert.equal(result.state.attentionMode, ATTENTION_MODE_REACHABLE);
  assert.equal(result.state.attentionTargetMode, ATTENTION_MODE_AWAY);
  assert.equal(result.state.attentionTransitionAt, "2026-07-30T01:05:30.000Z");
  assert.equal(result.state.attentionUntil, "2026-07-30T05:05:30.000Z");

  const before = resolveIncomingAttention(
    result.state,
    Date.parse("2026-07-30T01:05:00.000Z"),
  );
  assert.equal(before.defer, false);
  assert.equal(before.transitionPending, true);

  const after = resolveIncomingAttention(
    result.state,
    Date.parse("2026-07-30T01:06:00.000Z"),
  );
  assert.equal(after.defer, true);
  assert.equal(after.dueAt, "2026-07-30T05:05:30.000Z");
});

test("连续生活片段默认延续，只有明确转换才结束旧片段", () => {
  const current = {
    lifeState: "当前片段",
    lifeUpdatedAt: "2026-07-30T00:00:00.000Z",
    lifeEpisode: {
      id: "life-existing",
      startedAt: "2026-07-29T23:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z",
      summary: "当前片段",
    },
    lifeEpisodes: [],
    lifeJournal: [],
    attentionMode: ATTENTION_MODE_REACHABLE,
  };
  const continued = buildLifeStateUpdate(
    current,
    "当前片段自然延续",
    "2026-07-30T01:00:00.000Z",
    {
      lifeTransition: "continue",
      attentionMode: ATTENTION_MODE_REACHABLE,
      nextCheckAfterMs: 60 * 60_000,
    },
  );
  assert.equal(continued.state.lifeEpisode.id, "life-existing");
  assert.equal(continued.state.lifeEpisode.startedAt, "2026-07-29T23:00:00.000Z");
  assert.equal(continued.state.lifeEpisodes.length, 0);

  const transitioned = buildLifeStateUpdate(
    continued.state,
    "进入新的生活片段",
    "2026-07-30T02:00:00.000Z",
    {
      lifeTransition: "transition",
      attentionMode: ATTENTION_MODE_REACHABLE,
      nextCheckAfterMs: 60 * 60_000,
    },
  );
  assert.notEqual(transitioned.state.lifeEpisode.id, "life-existing");
  assert.equal(transitioned.state.lifeEpisode.startedAt, "2026-07-30T02:00:00.000Z");
  assert.equal(transitioned.state.lifeEpisodes.at(-1).id, "life-existing");
  assert.equal(transitioned.state.lifeEpisodes.at(-1).endedAt, "2026-07-30T02:00:00.000Z");
});

test("跨时段生活变化会先补入已结束片段再形成当前状态", () => {
  const current = {
    lifeState: "清晨准备休息",
    lifeUpdatedAt: "2026-07-30T00:25:00.000Z",
    lifeEpisode: {
      id: "life-before-rest",
      startedAt: "2026-07-30T00:20:00.000Z",
      updatedAt: "2026-07-30T00:25:00.000Z",
      summary: "清晨准备休息",
    },
    lifeEpisodes: [],
    lifeJournal: [],
    attentionMode: ATTENTION_MODE_AWAY,
  };
  const result = buildLifeStateUpdate(
    current,
    "下午已经清醒，偶尔看手机",
    "2026-07-30T06:30:00.000Z",
    {
      lifeTransition: "transition",
      elapsedLifeEpisodes: [{
        summary: "一段连续休息",
        startedAt: "2026-07-30T00:35:00.000Z",
        endedAt: "2026-07-30T06:20:00.000Z",
        basis: "上一片段准备休息，且真实经过约六小时；作为人物轨迹预测保存。",
        certainty: "inferred",
      }],
      attentionMode: ATTENTION_MODE_REACHABLE,
      nextCheckAfterMs: 60 * 60_000,
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.elapsedLifeEpisodes.length, 1);
  assert.equal(result.state.lifeEpisodes[0].id, "life-before-rest");
  assert.equal(result.state.lifeEpisodes[0].endedAt, "2026-07-30T00:35:00.000Z");
  assert.equal(result.state.lifeEpisodes[1].summary, "一段连续休息");
  assert.equal(result.state.lifeEpisodes[1].certainty, "inferred");
  assert.equal(result.state.lifeEpisode.startedAt, "2026-07-30T06:20:00.000Z");
  assert.equal(result.state.lifeEpisode.summary, "下午已经清醒，偶尔看手机");
});

test("系统定时评估单独记录来源，不伪装成人物行为证据", () => {
  const result = buildLifeStateUpdate(
    {
      lifeState: "当前生活状态",
      lifeUpdatedAt: "2026-07-30T00:00:00.000Z",
      lifeJournal: [],
    },
    "当前生活状态",
    "2026-07-30T01:00:00.000Z",
    {
      evaluationKind: "system_reassessment",
      traceId: "trace-system-check",
    },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.state.lastLifeEvaluation, {
    kind: "system_reassessment",
    evaluatedAt: "2026-07-30T01:00:00.000Z",
    traceId: "trace-system-check",
    lifeEventObserved: false,
  });
  assert.equal(result.state.lifeJournal.length, 0);
});
