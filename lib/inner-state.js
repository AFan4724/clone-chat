import { getPersonaId, personaKvKey } from "./persona-context.js";
import { getKv, loadLatestSourceEvidence, setKv } from "./runtime-db.js";

// 人物内心状态由模型以第一人称书写并演化，系统只负责持久保存和注入上下文。
// 不设置固定档位或外部裁决；新状态应基于上一版状态和轨迹连续演化。

const LEGACY_KV_KEY = "her_inner_state";
export const ATTENTION_MODE_REACHABLE = "reachable";
export const ATTENTION_MODE_AWAY = "away";
export const NOTIFICATION_MODE_INTERRUPTIBLE = "interruptible";
export const NOTIFICATION_MODE_SUPPRESSED = "suppressed";
export const ATTENTION_PLAN_VERSION = 2;
const ATTENTION_MODES = new Set([ATTENTION_MODE_REACHABLE, ATTENTION_MODE_AWAY]);
const NOTIFICATION_MODES = new Set([NOTIFICATION_MODE_INTERRUPTIBLE, NOTIFICATION_MODE_SUPPRESSED]);
const LIFE_TRANSITIONS = new Set(["continue", "transition"]);

export function normalizeAttentionMode(value, fallback = ATTENTION_MODE_REACHABLE) {
  const mode = String(value || "").trim().toLowerCase();
  if (ATTENTION_MODES.has(mode)) return mode;
  return ATTENTION_MODES.has(fallback) ? fallback : ATTENTION_MODE_REACHABLE;
}

export function normalizeNotificationMode(value, fallback = NOTIFICATION_MODE_INTERRUPTIBLE) {
  const mode = String(value || "").trim().toLowerCase();
  if (NOTIFICATION_MODES.has(mode)) return mode;
  return NOTIFICATION_MODES.has(fallback) ? fallback : NOTIFICATION_MODE_INTERRUPTIBLE;
}

function normalizeLifeTransition(value) {
  const transition = String(value || "").trim().toLowerCase();
  return LIFE_TRANSITIONS.has(transition) ? transition : "continue";
}

function normalizeLifeEpisode(raw = {}, fallback = {}, lifeState = "", now = new Date().toISOString()) {
  const source = raw && typeof raw === "object" ? raw : {};
  const base = fallback && typeof fallback === "object" ? fallback : {};
  return {
    id: String(source.id || base.id || `life_${String(now).replace(/\D/g, "")}`),
    startedAt: String(source.startedAt || base.startedAt || now),
    updatedAt: String(source.updatedAt || base.updatedAt || now),
    summary: String(source.summary || base.summary || lifeState || "").trim().slice(0, 600),
    basis: String(source.basis || base.basis || "").trim().slice(0, 240),
    certainty: ["inferred", "uncertain"].includes(String(source.certainty || base.certainty || "").trim())
      ? String(source.certainty || base.certainty).trim()
      : "inferred",
  };
}

function normalizeElapsedLifeEpisodes(items = [], currentEpisode = {}, now = new Date().toISOString()) {
  if (!Array.isArray(items)) return { ok: false, error: "elapsedLifeEpisodes 必须是数组", episodes: [] };
  const floorMs = new Date(currentEpisode.updatedAt || currentEpisode.startedAt || "").getTime();
  const ceilingMs = new Date(now).getTime();
  if (!Number.isFinite(ceilingMs)) return { ok: false, error: "当前生活轨迹时间无效", episodes: [] };
  let cursorMs = Number.isFinite(floorMs)
    ? floorMs
    : new Date(currentEpisode.startedAt || now).getTime();
  const episodes = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index] || {};
    const summary = String(item.summary || "").trim().slice(0, 240);
    const basis = String(item.basis || "").trim().slice(0, 240);
    const certainty = String(item.certainty || "").trim().toLowerCase();
    const startedAtMs = new Date(item.startedAt || "").getTime();
    const endedAtMs = new Date(item.endedAt || "").getTime();
    if (
      !summary
      || !basis
      || !["inferred", "uncertain"].includes(certainty)
      || !Number.isFinite(startedAtMs)
      || !Number.isFinite(endedAtMs)
      || startedAtMs < cursorMs
      || endedAtMs <= startedAtMs
      || endedAtMs > ceilingMs
    ) {
      return { ok: false, error: `elapsedLifeEpisodes[${index}] 超出上次快照到当前时间的有效区间`, episodes: [] };
    }
    episodes.push({
      id: `life_${String(new Date(startedAtMs).toISOString()).replace(/\D/g, "")}_${index}`,
      startedAt: new Date(startedAtMs).toISOString(),
      updatedAt: new Date(endedAtMs).toISOString(),
      endedAt: new Date(endedAtMs).toISOString(),
      summary,
      basis,
      certainty,
    });
    cursorMs = endedAtMs;
  }
  return { ok: true, episodes };
}

function defaultState() {
  const evidence = loadLatestSourceEvidence(12);
  const last = evidence.at(-1);
  const now = new Date().toISOString();
  return {
    personaId: getPersonaId(),
    innerState: "我没有可靠的近期心理快照。先根据人物私有资料、原始聊天最后阶段、已经发生的新对话和当前时间判断，不把某条旧消息直接当成现在的心情。",
    lifeState: "没有可靠的当前生活轨迹快照。根据人物历史节奏和真实时间判断可用性时保持模糊，不补造具体外部事件。",
    lifeTransition: "continue",
    lifeEpisode: {
      id: `life_${String(now).replace(/\D/g, "")}`,
      startedAt: now,
      updatedAt: now,
      summary: "没有可靠的当前生活轨迹快照。根据人物历史节奏和真实时间判断可用性时保持模糊，不补造具体外部事件。",
      basis: "尚无可追溯的运行时生活依据。",
      certainty: "uncertain",
    },
    lifeEpisodes: [],
    attentionPlanVersion: ATTENTION_PLAN_VERSION,
    attentionMode: ATTENTION_MODE_REACHABLE,
    attentionTargetMode: ATTENTION_MODE_REACHABLE,
    notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
    notificationModeConfigured: false,
    attentionStartsAfterMs: 0,
    incomingRecheckAfterMs: 0,
    incomingRecheckConfigured: false,
    attentionBaseAt: now,
    attentionTransitionAt: now,
    attentionUpdatedAt: now,
    attentionUntil: now,
    updatedAt: now,
    lifeUpdatedAt: now,
    journal: last
      ? [{ time: last.time || now, event: `初始依据来自最后一段原始记录，来源事件:${last.eventId}` }]
      : [],
    lifeJournal: [],
    baselineEvidence: evidence.map((item) => ({
      eventId: item.eventId,
      time: item.time,
      role: item.role,
      type: item.type,
      text: item.text,
    })),
  };
}

export function normalizeInnerStateSnapshot(raw = {}, fallback = {}, personaId = getPersonaId()) {
  const source = raw && typeof raw === "object" ? raw : {};
  const base = fallback && typeof fallback === "object" ? fallback : {};
  const innerState = String(source.innerState || base.innerState || "").trim();
  const lifeState = String(source.lifeState || base.lifeState || "").trim();
  const lifeUpdatedAt = String(source.lifeUpdatedAt || base.lifeUpdatedAt || source.updatedAt || new Date().toISOString());
  const attentionMode = normalizeAttentionMode(source.attentionMode, base.attentionMode);
  const attentionTargetMode = normalizeAttentionMode(source.attentionTargetMode, attentionMode);
  const notificationModeConfigured = typeof source.notificationModeConfigured === "boolean"
    ? source.notificationModeConfigured
    : Object.prototype.hasOwnProperty.call(source, "notificationMode");
  const notificationMode = normalizeNotificationMode(
    source.notificationMode,
    Number(source.incomingRecheckAfterMs || 0) > 0
      ? NOTIFICATION_MODE_INTERRUPTIBLE
      : base.notificationMode,
  );
  const attentionUpdatedAt = String(
    source.attentionUpdatedAt
    || base.attentionUpdatedAt
    || source.lifeUpdatedAt
    || base.lifeUpdatedAt
    || new Date().toISOString(),
  );
  const attentionBaseAt = String(source.attentionBaseAt || source.attentionTransitionAt || attentionUpdatedAt);
  const attentionTransitionAt = String(source.attentionTransitionAt || attentionBaseAt);
  const attentionUntil = String(source.attentionUntil || base.attentionUntil || attentionUpdatedAt);
  const lifeEpisode = normalizeLifeEpisode(
    source.lifeEpisode,
    base.lifeEpisode,
    lifeState,
    lifeUpdatedAt,
  );
  const incomingRecheckConfigured = typeof source.incomingRecheckConfigured === "boolean"
    ? source.incomingRecheckConfigured
    : Object.prototype.hasOwnProperty.call(source, "incomingRecheckAfterMs");
  return {
    ...base,
    ...source,
    personaId,
    innerState,
    lifeState,
    lifeTransition: normalizeLifeTransition(source.lifeTransition),
    lifeEpisode,
    lifeEpisodes: Array.isArray(source.lifeEpisodes) ? source.lifeEpisodes.slice(-40) : [],
    attentionPlanVersion: Number(source.attentionPlanVersion || 1),
    attentionMode,
    attentionTargetMode,
    notificationMode,
    notificationModeConfigured,
    attentionStartsAfterMs: Math.max(0, Number(source.attentionStartsAfterMs || 0)),
    incomingRecheckAfterMs: Math.max(
      0,
      Math.min(7 * 24 * 60 * 60_000, Number(source.incomingRecheckAfterMs || 0)),
    ),
    incomingRecheckConfigured,
    attentionBaseAt,
    attentionTransitionAt,
    attentionUpdatedAt,
    attentionUntil,
    updatedAt: String(source.updatedAt || base.updatedAt || new Date().toISOString()),
    lifeUpdatedAt,
    journal: Array.isArray(source.journal) ? source.journal.slice(-40) : [],
    lifeJournal: Array.isArray(source.lifeJournal) ? source.lifeJournal.slice(-40) : [],
    baselineEvidence: Array.isArray(source.baselineEvidence)
      ? source.baselineEvidence
      : Array.isArray(base.baselineEvidence)
        ? base.baselineEvidence
        : [],
  };
}

export function loadInnerState() {
  const key = personaKvKey("inner_state");
  const scoped = getKv(key, null);
  const raw = scoped || getKv(LEGACY_KV_KEY, null);
  if (!raw || !String(raw.innerState || "").trim()) {
    const state = defaultState();
    setKv(key, state);
    return state;
  }
  const state = normalizeInnerStateSnapshot(raw, defaultState());
  if (
    !scoped
    || !String(scoped.lifeState || "").trim()
    || !String(scoped.lifeUpdatedAt || "").trim()
    || !Array.isArray(scoped.lifeJournal)
    || !scoped.lifeEpisode
    || !Array.isArray(scoped.lifeEpisodes)
    || !ATTENTION_MODES.has(scoped.attentionMode)
    || !ATTENTION_MODES.has(scoped.attentionTargetMode)
    || !NOTIFICATION_MODES.has(scoped.notificationMode)
    || typeof scoped.notificationModeConfigured !== "boolean"
    || !String(scoped.attentionTransitionAt || "").trim()
    || !String(scoped.attentionUpdatedAt || "").trim()
    || !String(scoped.attentionUntil || "").trim()
    || !Number.isFinite(Number(scoped.incomingRecheckAfterMs))
    || typeof scoped.incomingRecheckConfigured !== "boolean"
    || scoped.personaId !== getPersonaId()
  ) {
    setKv(key, state);
  }
  return state;
}

export function needsAttentionPolicyMigration(state = {}) {
  return state.incomingRecheckConfigured !== true
    || state.notificationModeConfigured !== true;
}

export function updateInnerState({ innerState = "", event = "" } = {}) {
  const current = loadInnerState();
  const nextText = String(innerState || "").trim().slice(0, 600);
  const eventText = String(event || "").trim().slice(0, 200);
  if (!nextText) return { ok: false, error: "innerState 不能为空", innerState: current.innerState };

  const now = new Date().toISOString();
  const next = {
    ...current,
    innerState: nextText,
    updatedAt: now,
    previous: current.innerState,
    journal: [
      ...current.journal,
      ...(eventText ? [{ time: now, event: eventText }] : []),
    ].slice(-40),
  };
  setKv(personaKvKey("inner_state"), next);
  return {
    ok: true,
    innerState: next.innerState,
    lifeState: next.lifeState,
    journalCount: next.journal.length,
    lifeJournalCount: next.lifeJournal.length,
  };
}

export function buildLifeStateUpdate(
  current = {},
  lifeState = "",
  now = new Date().toISOString(),
  {
    lifeTransition = "continue",
    elapsedLifeEpisodes = [],
    attentionMode,
    notificationMode,
    attentionStartsAfterMs = 0,
    incomingRecheckAfterMs = 0,
    nextCheckAfterMs,
    attentionBaseAt = "",
    traceId = "",
    evaluationKind = "conversation_decision",
  } = {},
) {
  const clean = String(lifeState || "").trim().slice(0, 600);
  if (!clean) return { ok: false, error: "lifeState 不能为空" };
  const previous = String(current.lifeState || "").trim();
  const lifeJournal = Array.isArray(current.lifeJournal) ? current.lifeJournal : [];
  const targetAttentionMode = normalizeAttentionMode(attentionMode, current.attentionTargetMode || current.attentionMode);
  const safeNotificationMode = normalizeNotificationMode(notificationMode, current.notificationMode);
  const safeAttentionStartsAfterMs = Number.isFinite(Number(attentionStartsAfterMs))
    ? Math.max(0, Math.min(24 * 60 * 60_000, Number(attentionStartsAfterMs)))
    : 0;
  const safeIncomingRecheckAfterMs = Number.isFinite(Number(incomingRecheckAfterMs))
    ? Math.max(0, Math.min(7 * 24 * 60 * 60_000, Number(incomingRecheckAfterMs)))
    : 0;
  const safeNextCheckAfterMs = Number.isFinite(Number(nextCheckAfterMs))
    ? Math.max(60_000, Math.min(7 * 24 * 60 * 60_000, Number(nextCheckAfterMs)))
    : 0;
  if (
    targetAttentionMode === ATTENTION_MODE_AWAY
    && safeNotificationMode === NOTIFICATION_MODE_INTERRUPTIBLE
    && safeIncomingRecheckAfterMs <= 0
  ) {
    return { ok: false, error: "away 且通知可打断时 incomingRecheckAfterMs 必须大于 0" };
  }
  if (
    targetAttentionMode === ATTENTION_MODE_AWAY
    && safeNotificationMode === NOTIFICATION_MODE_INTERRUPTIBLE
    && safeNextCheckAfterMs > 0
    && safeIncomingRecheckAfterMs >= safeNextCheckAfterMs
  ) {
    return { ok: false, error: "通知可打断时 incomingRecheckAfterMs 必须小于 nextCheckAfterMs" };
  }
  if (safeNotificationMode === NOTIFICATION_MODE_SUPPRESSED && safeIncomingRecheckAfterMs !== 0) {
    return { ok: false, error: "通知暂不打断时 incomingRecheckAfterMs 必须为 0" };
  }
  const nowMs = new Date(now).getTime();
  const requestedBaseMs = new Date(attentionBaseAt || "").getTime();
  const attentionBaseMs = Number.isFinite(requestedBaseMs)
    ? Math.max(nowMs, requestedBaseMs)
    : nowMs;
  const attentionTransitionMs = attentionBaseMs + safeAttentionStartsAfterMs;
  const attentionTransitionAt = new Date(attentionTransitionMs).toISOString();
  const attentionUntil = safeNextCheckAfterMs > 0 && Number.isFinite(nowMs)
    ? new Date(attentionTransitionMs + safeNextCheckAfterMs).toISOString()
    : String(current.attentionUntil || now);
  const effectiveAttentionMode = (
    targetAttentionMode === ATTENTION_MODE_AWAY
    && attentionTransitionMs > nowMs
  )
    ? ATTENTION_MODE_REACHABLE
    : targetAttentionMode;
  const attentionChanged = (
    targetAttentionMode !== normalizeAttentionMode(current.attentionTargetMode, current.attentionMode)
    || safeNotificationMode !== normalizeNotificationMode(current.notificationMode)
    || safeIncomingRecheckAfterMs !== Math.max(0, Number(current.incomingRecheckAfterMs || 0))
  );
  const normalizedLifeTransition = normalizeLifeTransition(lifeTransition);
  const currentEpisode = normalizeLifeEpisode(
    current.lifeEpisode,
    {},
    previous,
    current.lifeUpdatedAt || now,
  );
  const elapsedResult = normalizeElapsedLifeEpisodes(elapsedLifeEpisodes, currentEpisode, now);
  if (!elapsedResult.ok) return elapsedResult;
  if (elapsedResult.episodes.length && normalizedLifeTransition !== "transition") {
    return { ok: false, error: "补入已结束生活片段时 lifeTransition 必须为 transition" };
  }
  let nextEpisode = {
    ...currentEpisode,
    updatedAt: now,
    summary: clean,
  };
  let lifeEpisodes = Array.isArray(current.lifeEpisodes) ? current.lifeEpisodes.slice(-40) : [];
  if (elapsedResult.episodes.length) {
    const firstElapsed = elapsedResult.episodes[0];
    const lastElapsed = elapsedResult.episodes.at(-1);
    lifeEpisodes = [
      ...lifeEpisodes,
      {
        ...currentEpisode,
        endedAt: firstElapsed.startedAt,
      },
      ...elapsedResult.episodes,
    ].slice(-40);
    nextEpisode = {
      id: `life_${String(now).replace(/\D/g, "")}`,
      startedAt: lastElapsed.endedAt,
      updatedAt: now,
      summary: clean,
      basis: `承接已补入的生活片段：${lastElapsed.summary}`,
      certainty: lastElapsed.certainty,
    };
  } else if (normalizedLifeTransition === "transition") {
    lifeEpisodes = [
      ...lifeEpisodes,
      {
        ...currentEpisode,
        endedAt: now,
      },
    ].slice(-40);
    nextEpisode = {
      id: `life_${String(now).replace(/\D/g, "")}`,
      startedAt: now,
      updatedAt: now,
      summary: clean,
      basis: "本轮根据真实经过时间与上一生活片段形成转换。",
      certainty: "inferred",
    };
  }
  return {
    ok: true,
    elapsedLifeEpisodes: elapsedResult.episodes,
    state: {
      ...current,
      personaId: getPersonaId(),
      lifeState: clean,
      lifeTransition: normalizedLifeTransition,
      lifeEpisode: nextEpisode,
      lifeEpisodes,
      lifeUpdatedAt: now,
      attentionPlanVersion: ATTENTION_PLAN_VERSION,
      attentionMode: effectiveAttentionMode,
      attentionTargetMode: targetAttentionMode,
      notificationMode: safeNotificationMode,
      notificationModeConfigured: true,
      attentionStartsAfterMs: safeAttentionStartsAfterMs,
      incomingRecheckAfterMs: safeIncomingRecheckAfterMs,
      incomingRecheckConfigured: true,
      attentionBaseAt: new Date(attentionBaseMs).toISOString(),
      attentionTransitionAt,
      attentionUpdatedAt: now,
      attentionUntil,
      attentionTraceId: String(traceId || ""),
      lastLifeEvaluation: {
        kind: String(evaluationKind || "conversation_decision"),
        evaluatedAt: now,
        traceId: String(traceId || ""),
        lifeEventObserved: false,
      },
      lifeJournal: [
        ...lifeJournal,
        ...(clean !== previous || attentionChanged
          ? [{
              time: now,
              state: clean,
              lifeTransition: normalizedLifeTransition,
              lifeEpisodeId: nextEpisode.id,
              elapsedLifeEpisodes: elapsedResult.episodes.map((episode) => episode.id),
              attentionMode: targetAttentionMode,
              notificationMode: safeNotificationMode,
              incomingRecheckAfterMs: safeIncomingRecheckAfterMs,
              attentionTransitionAt,
              attentionUntil,
              evaluationKind: String(evaluationKind || "conversation_decision"),
            }]
          : []),
      ].slice(-40),
    },
  };
}

export function updateLifeState({
  lifeState = "",
  lifeTransition = "continue",
  elapsedLifeEpisodes = [],
  attentionMode,
  notificationMode,
  attentionStartsAfterMs = 0,
  incomingRecheckAfterMs = 0,
  nextCheckAfterMs,
  attentionBaseAt = "",
  traceId = "",
  evaluationKind = "conversation_decision",
} = {}) {
  const current = loadInnerState();
  const result = buildLifeStateUpdate(
    current,
    lifeState,
    new Date().toISOString(),
    {
      lifeTransition,
      elapsedLifeEpisodes,
      attentionMode,
      notificationMode,
      attentionStartsAfterMs,
      incomingRecheckAfterMs,
      nextCheckAfterMs,
      attentionBaseAt,
      traceId,
      evaluationKind,
    },
  );
  if (!result.ok) return result;
  setKv(personaKvKey("inner_state"), result.state);
  return {
    ok: true,
    lifeState: result.state.lifeState,
    lifeUpdatedAt: result.state.lifeUpdatedAt,
    lifeTransition: result.state.lifeTransition,
    lifeEpisode: result.state.lifeEpisode,
    elapsedLifeEpisodes: result.elapsedLifeEpisodes,
    attentionMode: result.state.attentionMode,
    attentionTargetMode: result.state.attentionTargetMode,
    notificationMode: result.state.notificationMode,
    notificationModeConfigured: result.state.notificationModeConfigured,
    attentionStartsAfterMs: result.state.attentionStartsAfterMs,
    incomingRecheckAfterMs: result.state.incomingRecheckAfterMs,
    incomingRecheckConfigured: result.state.incomingRecheckConfigured,
    attentionBaseAt: result.state.attentionBaseAt,
    attentionTransitionAt: result.state.attentionTransitionAt,
    attentionUpdatedAt: result.state.attentionUpdatedAt,
    attentionUntil: result.state.attentionUntil,
    lastLifeEvaluation: result.state.lastLifeEvaluation,
    lifeJournalCount: result.state.lifeJournal.length,
  };
}

export function resolveIncomingAttention(state = {}, nowMs = Date.now(), {
  notificationAt = "",
  currentlyNoticing = false,
} = {}) {
  const storedAttentionMode = normalizeAttentionMode(state.attentionMode);
  const attentionTargetMode = normalizeAttentionMode(state.attentionTargetMode, storedAttentionMode);
  const attentionTransitionMs = new Date(state.attentionTransitionAt || "").getTime();
  const transitionReached = Number.isFinite(attentionTransitionMs) && attentionTransitionMs <= nowMs;
  const attentionMode = transitionReached ? attentionTargetMode : storedAttentionMode;
  const notificationMode = normalizeNotificationMode(state.notificationMode);
  const attentionUntilMs = new Date(state.attentionUntil || "").getTime();
  const passiveDefer = (
    attentionMode === ATTENTION_MODE_AWAY
    && Number.isFinite(attentionUntilMs)
    && attentionUntilMs > nowMs
  );
  const incomingRecheckAfterMs = Math.max(0, Number(state.incomingRecheckAfterMs || 0));
  const notificationAtMs = new Date(notificationAt || "").getTime();
  const notificationDueMs = (
    notificationMode === NOTIFICATION_MODE_INTERRUPTIBLE
    && Number.isFinite(notificationAtMs)
    && incomingRecheckAfterMs > 0
  )
    ? notificationAtMs + incomingRecheckAfterMs
    : Number.NaN;
  const policyMigration = needsAttentionPolicyMigration(state)
    && Number.isFinite(notificationAtMs);
  const notificationRecheck = (
    passiveDefer
    && Number.isFinite(notificationDueMs)
    && notificationDueMs < attentionUntilMs
  );
  const notificationReady = notificationRecheck && notificationDueMs <= nowMs;
  const defer = passiveDefer && !notificationReady && !currentlyNoticing && !policyMigration;
  const dueMs = notificationRecheck ? notificationDueMs : attentionUntilMs;
  let reason = attentionMode === ATTENTION_MODE_AWAY
    ? "attention_window_elapsed"
    : "attention_reachable";
  if (policyMigration) reason = "attention_policy_migration";
  else if (currentlyNoticing) reason = "attention_currently_noticing";
  else if (notificationReady) reason = "attention_notification_recheck";
  else if (defer) reason = notificationRecheck
    ? "attention_notification_recheck_pending"
    : notificationMode === NOTIFICATION_MODE_SUPPRESSED
      ? "attention_notifications_suppressed"
      : "attention_away";
  return {
    attentionMode,
    attentionTargetMode,
    notificationMode,
    transitionAt: String(state.attentionTransitionAt || ""),
    transitionPending: !transitionReached && attentionTargetMode !== storedAttentionMode,
    defer,
    dueAt: defer ? new Date(dueMs).toISOString() : "",
    passiveDueAt: Number.isFinite(attentionUntilMs) ? new Date(attentionUntilMs).toISOString() : "",
    notificationDueAt: notificationRecheck ? new Date(notificationDueMs).toISOString() : "",
    notificationRecheck,
    incomingRecheckAfterMs,
    remainingMs: defer ? dueMs - nowMs : 0,
    reason,
  };
}

export function confirmOutgoingDelivery({ traceId = "", deliveredAt = "" } = {}) {
  const current = loadInnerState();
  const targetTraceId = String(traceId || "");
  if (!targetTraceId || targetTraceId !== String(current.attentionTraceId || "")) return { ok: false, shifted: false };
  const deliveredMs = new Date(deliveredAt || "").getTime();
  const baseMs = new Date(current.attentionBaseAt || "").getTime();
  if (!Number.isFinite(deliveredMs) || !Number.isFinite(baseMs) || deliveredMs <= baseMs) {
    return { ok: true, shifted: false };
  }
  const shiftMs = deliveredMs - baseMs;
  const transitionMs = new Date(current.attentionTransitionAt || "").getTime();
  const untilMs = new Date(current.attentionUntil || "").getTime();
  const next = {
    ...current,
    attentionBaseAt: new Date(deliveredMs).toISOString(),
    attentionTransitionAt: Number.isFinite(transitionMs)
      ? new Date(transitionMs + shiftMs).toISOString()
      : new Date(deliveredMs).toISOString(),
    attentionUntil: Number.isFinite(untilMs)
      ? new Date(untilMs + shiftMs).toISOString()
      : current.attentionUntil,
  };
  setKv(personaKvKey("inner_state"), next);
  return {
    ok: true,
    shifted: true,
    shiftMs,
    attentionTransitionAt: next.attentionTransitionAt,
    attentionUntil: next.attentionUntil,
  };
}

export function repairLegacyAttentionRace({ lastDeliveredAt = "" } = {}) {
  const current = loadInnerState();
  if (
    Number(current.attentionPlanVersion || 1) >= ATTENTION_PLAN_VERSION
    || normalizeAttentionMode(current.attentionMode) !== ATTENTION_MODE_AWAY
  ) {
    return { ok: true, repaired: false };
  }
  const deliveredMs = new Date(lastDeliveredAt || "").getTime();
  const updatedMs = new Date(current.attentionUpdatedAt || "").getTime();
  if (!Number.isFinite(deliveredMs) || !Number.isFinite(updatedMs) || deliveredMs <= updatedMs) {
    return { ok: true, repaired: false };
  }
  const now = new Date().toISOString();
  const next = {
    ...current,
    attentionPlanVersion: ATTENTION_PLAN_VERSION,
    attentionMode: ATTENTION_MODE_REACHABLE,
    attentionTargetMode: ATTENTION_MODE_REACHABLE,
    notificationMode: NOTIFICATION_MODE_INTERRUPTIBLE,
    notificationModeConfigured: false,
    attentionStartsAfterMs: 0,
    incomingRecheckAfterMs: 0,
    incomingRecheckConfigured: false,
    attentionBaseAt: now,
    attentionTransitionAt: now,
    attentionUpdatedAt: now,
    attentionUntil: now,
    attentionRepairReason: "legacy_away_started_before_outgoing_delivery",
  };
  setKv(personaKvKey("inner_state"), next);
  return { ok: true, repaired: true, state: next };
}

export function renderInnerStatePrompt() {
  const state = loadInnerState();
  const attention = resolveIncomingAttention(state);
  const elapsedMs = state.updatedAt ? Math.max(0, Date.now() - new Date(state.updatedAt).getTime()) : 0;
  const lifeElapsedMs = state.lifeUpdatedAt ? Math.max(0, Date.now() - new Date(state.lifeUpdatedAt).getTime()) : 0;
  const hours = Math.floor(elapsedMs / 3600000);
  const lifeHours = Math.floor(lifeElapsedMs / 3600000);
  const elapsedText = hours < 1 ? "不到 1 小时" : hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`;
  const lifeElapsedText = lifeHours < 1 ? "不到 1 小时" : lifeHours < 24 ? `${lifeHours} 小时` : `${Math.floor(lifeHours / 24)} 天`;
  const journal = state.journal.slice(-6).map((j) => `- ${String(j.time || "").slice(0, 10)} ${j.event}`).join("\n");
  const lifeJournal = (state.lifeJournal || []).slice(-8).map((item) => `- ${item.time}: ${item.state}`).join("\n");
  const episode = normalizeLifeEpisode(state.lifeEpisode, {}, state.lifeState, state.lifeUpdatedAt);
  const episodeElapsedMs = Math.max(0, Date.now() - new Date(episode.startedAt).getTime());
  const episodeHours = Math.floor(episodeElapsedMs / 3600000);
  const episodeElapsedText = episodeHours < 1
    ? "不到 1 小时"
    : episodeHours < 24
      ? `${episodeHours} 小时`
      : `${Math.floor(episodeHours / 24)} 天`;
  const episodeHistory = (state.lifeEpisodes || []).slice(-8).map((item) => (
    `- ${item.startedAt || "?"} → ${item.endedAt || "?"}: ${item.summary || ""}${item.certainty ? ` [${item.certainty}]` : ""}${item.basis ? `；依据：${item.basis}` : ""}`
  )).join("\n");
  return [
    `(这是你${elapsedText}前留下的心理快照，不是现在必须维持的结论。先区分其中的长期态度和当时的短期情绪：长期边界可以继续，短期烦躁、冲动或心软要结合经过时间、对方后续行为和本轮消息重新判断。时间过去不代表自动原谅或亲近，也不要把几天前的即时情绪当成刚刚发生。情绪变化要有原因，但不必机械维持。)`,
    ``,
    state.innerState,
    ``,
    `生活轨迹快照（${lifeElapsedText}前保存，属于人物内部推断，不是外部事实）:`,
    state.lifeState,
    state.lastLifeEvaluation?.kind === "system_reassessment"
      ? `上次更新来源: 系统定时评估（${state.lastLifeEvaluation.evaluatedAt || "未知"}）`
      : "",
    `当前连续生活片段: 已持续 ${episodeElapsedText}，开始于 ${episode.startedAt}，片段 id=${episode.id}`,
    `生活片段补录边界: 第一段 elapsedLifeEpisodes.startedAt 不得早于 ${episode.updatedAt}（这是上次快照时间，不是上面的片段开始时间）`,
    episode.basis ? `当前生活片段依据: ${episode.basis} [${episode.certainty}]` : "",
    `当前消息注意力: ${attention.attentionMode === ATTENTION_MODE_AWAY ? "暂不关注新消息" : "可能及时注意到新消息"}`,
    `普通消息通知: ${attention.notificationMode === NOTIFICATION_MODE_SUPPRESSED ? "当前不会打断，等待自然检查" : "可能带来一次更早的重新查看，但不保证回复"}`,
    attention.transitionPending
      ? `已计划在 ${attention.transitionAt} 转为${attention.attentionTargetMode === ATTENTION_MODE_AWAY ? "暂不关注" : "可能及时关注"}`
      : "",
    `下次生活检查时间: ${state.attentionUntil || "未知"}（这是下次重新判断／可能看手机的时间，不自动等于睡醒或当前生活片段结束）`,
    `新消息触发提前再看: ${Number(state.incomingRecheckAfterMs || 0) > 0 ? `收到通知后约 ${Math.max(1, Math.round(Number(state.incomingRecheckAfterMs) / 60_000))} 分钟重新判断` : "当前不会因通知提前重新判断"}`,
    episodeHistory ? `\n最近完成的连续生活片段:\n${episodeHistory}` : "",
    lifeJournal ? `\n最近生活轨迹变化:\n${lifeJournal}` : "",
    ``,
    `最近的心路(只属于人物内部，不会显示给用户):`,
    journal || "- (无)",
    state.baselineEvidence?.length
      ? `\n初始基线只来自原始聊天最后阶段，引用事件:${state.baselineEvidence.slice(-6).map((item) => item.eventId).join("、")}`
      : "\n没有足够原始证据时保持未知，不补造默认关系状态。",
  ].join("\n");
}
