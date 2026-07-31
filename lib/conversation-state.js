import { loadSession, messageToModelText, normalizeMessage } from "./session.js";
import { getPersonaId, personaKvKey } from "./persona-context.js";
import { attachRecordTimeContext, formatElapsedTime, getCurrentTimeContext } from "./time-context.js";
import { getKv, loadUndeliveredDeliveryOutbox, setKv } from "./runtime-db.js";

function defaultState() {
  return {
    updatedAt: null,
    activeTopic: "",
    activeTopicUpdatedAt: null,
    relationshipMood: "",
    relationshipMoodUpdatedAt: null,
    transientMood: {
      text: "",
      trigger: "",
      updatedAt: null,
    },
    continuityNotes: [],
    stableFacts: [],
    openLoops: [],
    lastTurns: [],
  };
}

export function loadConversationState() {
  const key = personaKvKey("conversation_state");
  const raw = getKv(key, null) || getKv("conversation_state", null) || defaultState();
  const state = {
    ...defaultState(),
    ...raw,
    personaId: getPersonaId(),
    activeTopicUpdatedAt: validIso(raw.activeTopicUpdatedAt),
    transientMood: normalizeTransientMood(raw.transientMood),
    continuityNotes: normalizeContinuityNotes(raw.continuityNotes),
    stableFacts: Array.isArray(raw.stableFacts) ? raw.stableFacts : [],
    openLoops: Array.isArray(raw.openLoops) ? raw.openLoops : [],
    lastTurns: Array.isArray(raw.lastTurns) ? raw.lastTurns : [],
  };
  if (!getKv(key, null)) setKv(key, state);
  return state;
}

export function saveConversationState(patch = {}) {
  const current = loadConversationState();
  const savedAt = new Date().toISOString();
  const next = {
    ...current,
    ...patch,
    transientMood: normalizeTransientMood(patch.transientMood ?? current.transientMood),
    continuityNotes: patch.continuityNotes === undefined
      ? current.continuityNotes
      : mergeContinuityNotes(current.continuityNotes, patch.continuityNotes, 24, savedAt),
    stableFacts: mergeLimited(current.stableFacts, patch.stableFacts, 80),
    openLoops: mergeLimited([], patch.openLoops ?? current.openLoops, 30),
    lastTurns: mergeLimited([], patch.lastTurns ?? current.lastTurns, 30),
    updatedAt: savedAt,
  };
  setKv(personaKvKey("conversation_state"), next);
  return next;
}

export function buildConversationContextSnapshot({ limit = 28 } = {}) {
  const state = loadConversationState();
  const currentTime = getCurrentTimeContext();
  const recent = loadSession(Math.max(4, Math.min(80, Number(limit) || 28)))
    .map((message) => compactMessage(message, currentTime.isoUtc));
  const lastUser = [...recent].reverse().find((m) => m.sender === "me") || null;
  const lastHer = [...recent].reverse().find((m) => m.sender === "her") || null;

  return {
    instruction: "这是正在发生的连续聊天上下文。recentMessages 和 lastTurns 是事实；每条消息中的 sentAt/localTimeText 是发送时间，noticedAt 是人物真正处理它的时间。带时效的陈述只对其发生时刻负责，不能自动延长到现在。情绪字段是过去保存的快照，不是本轮结论。",
    temporalPolicy: "主动联系或跨时间回复前，先比较消息发送时间与当前时间。activeTopic、continuityNotes 和 lastTurns 只能证明当时说过什么，不能证明临时状态现在仍持续；经过明显时间后应重新询问、改用不预设现状的表达，或选择不发。",
    currentTime,
    // 放在 recentMessages 前面:整个快照塞进 prompt 时会按长度截尾,
    // 这个字段一旦被截掉，人物就无法知道仍有消息尚未送达。
    undeliveredHerMessages: buildUndeliveredHerMessages(),
    ...buildActiveTopicContext(state, currentTime?.isoUtc || new Date().toISOString()),
    ...buildRelationshipMoodContext(state),
    transientMood: buildTransientMoodContext(state.transientMood, currentTime?.isoUtc || new Date().toISOString()),
    continuityNotes: selectContinuityNotesForContext(state.continuityNotes, currentTime?.isoUtc || new Date().toISOString()),
    continuityNotePolicy: "短期备注只保留带时间且仍可能相关的内容。旧版无时间备注已隐藏，避免把几天前的即时情绪伪装成当前事实。noReply 只表示当时没回，不会自动强化长期态度。",
    stableFacts: state.stableFacts || [],
    openLoops: buildOpenLoopContexts(state.openLoops, currentTime?.isoUtc || new Date().toISOString()),
    openLoopPolicy: "未收尾事项保留发生时间。时间敏感的问题经过较久后必须重新确认，不能把“尚未得到答案”等同于原状态仍持续。",
    lastTurns: (state.lastTurns || []).slice(-8),
    recentMessages: recent,
    lastUserMessage: lastUser,
    lastHerMessage: lastHer,
  };
}

// lastTurns 记录的是已决定发送的内容，但延迟发送意味着部分消息可能尚未送达；
// 将两种时间显式提供给 Agent，避免默认对方已经看到。
function buildUndeliveredHerMessages() {
  let rows = [];
  try {
    rows = loadUndeliveredDeliveryOutbox(12);
  } catch {
    return null;
  }
  if (!rows.length) return null;
  const nowMs = Date.now();
  return {
    note: "这些是你上一轮已经决定要发、但因为发送延迟还没送达的消息。用户刚发来的话是在没看到这些内容的前提下说的。这些消息稍后会照常送达,并且排在你本轮新消息之前——不要重复说一遍,也不要默认用户已经看过。如果用户刚发的消息让这些话变得不合适(答非所问、话题已变),可以调用 withdraw_undelivered_messages 撤回并在本轮重新组织;否则让它们照常送达。",
    messages: rows.map((row) => {
      const m = normalizeMessage(row.message || {});
      return {
        type: m.type,
        text: messageToModelText(m),
        dueAt: row.dueAt,
        secondsUntilDelivery: Math.max(0, Math.round((new Date(row.dueAt).getTime() - nowMs) / 1000)),
      };
    }),
  };
}

export function rememberConversationTurn({
  userText = "",
  userMessages = [],
  inputType = "text",
  mode = "reply",
  herMessages = [],
  noReply = false,
  traceId = "",
} = {}) {
  const state = loadConversationState();
  const noticedAt = new Date().toISOString();
  const normalizedHer = (Array.isArray(herMessages) ? herMessages : [herMessages])
    .filter(Boolean)
    .map((m) => compactMessage(normalizeMessage(m)));
  const userMessageWithTime = mode === "proactive"
    ? null
    : buildRememberedUserMessage({
        userText,
        userMessages,
        inputType,
        noticedAt,
      });
  const turn = {
    time: noticedAt,
    mode,
    traceId,
    ...(userMessageWithTime ? { user: userMessageWithTime } : { trigger: { kind: "proactive_reassessment" } }),
    her: normalizedHer,
    ...(noReply ? { noReply: true, note: "人物看了这条,决定不回复" } : {}),
  };
  return saveConversationState({
    openLoops: state.openLoops || [],
    lastTurns: [...(state.lastTurns || []), turn].slice(-30),
  });
}

export function buildRememberedUserMessage({
  userText = "",
  userMessages = [],
  inputType = "text",
  noticedAt = new Date().toISOString(),
} = {}) {
  const normalizedUserMessages = (Array.isArray(userMessages) ? userMessages : [userMessages])
    .filter(Boolean)
    .map((message) => compactMessage(normalizeMessage(message), noticedAt));
  const fallbackUserMessage = attachRecordTimeContext({
    sender: "me",
    role: "user",
    type: inputType === "voice" ? "voice" : "text",
    text: inputType === "voice" ? `[语音消息] ${userText}`.trim() : String(userText || "").trim(),
    time: noticedAt,
    createdAt: noticedAt,
  });
  const lastSourceMessage = normalizedUserMessages.at(-1) || fallbackUserMessage;
  const noticedMs = noticedAtMs(noticedAt);
  const sourceMs = noticedAtMs(lastSourceMessage.createdAt || lastSourceMessage.time);
  const ageMs = Number.isFinite(noticedMs) && Number.isFinite(sourceMs)
    ? Math.max(0, noticedMs - sourceMs)
    : 0;
  return {
    ...lastSourceMessage,
    text: inputType === "voice" ? `[语音消息] ${userText}`.trim() : String(userText || "").trim(),
    noticedAt,
    messageAgeMs: ageMs,
    messageAgeText: formatElapsedTime(ageMs),
    ...(normalizedUserMessages.length > 1 ? { messages: normalizedUserMessages } : {}),
  };
}

export function mergeConversationMemory({
  activeTopic = "",
  relationshipMood = "",
  transientMood = "",
  transientMoodTrigger = "",
  continuityNotes = [],
  stableFacts = [],
  openLoops = [],
} = {}) {
  const patch = {};
  const sourceIds = loadSession(12)
    .filter((message) => message.status === "sent")
    .slice(-4)
    .map((message) => message.id)
    .filter(Boolean);
  const createdAt = new Date().toISOString();
  if (String(activeTopic || "").trim()) {
    patch.activeTopic = String(activeTopic).trim();
    patch.activeTopicUpdatedAt = createdAt;
  }
  if (String(relationshipMood || "").trim()) {
    patch.relationshipMood = String(relationshipMood).trim();
    patch.relationshipMoodUpdatedAt = new Date().toISOString();
  }
  if (String(transientMood || "").trim()) {
    patch.transientMood = {
      text: cleanShort(transientMood),
      trigger: cleanShort(transientMoodTrigger),
      updatedAt: new Date().toISOString(),
    };
  }
  if (Array.isArray(continuityNotes) && continuityNotes.length) patch.continuityNotes = continuityNotes.map(cleanShort).filter(Boolean);
  if (Array.isArray(stableFacts) && stableFacts.length) {
    patch.stableFacts = stableFacts
      .map(cleanShort)
      .filter(Boolean)
      .map((text) => ({ text, sourceMessageIds: sourceIds, createdAt, status: "active", kind: "user_stated_fact" }));
  }
  if (Array.isArray(openLoops)) {
    patch.openLoops = openLoops
      .map(cleanShort)
      .filter(Boolean)
      .slice(-30)
      .map((text) => ({ text, sourceMessageIds: sourceIds, createdAt, status: "open" }));
  }
  return saveConversationState(patch);
}

function compactMessage(message, nowIso = "") {
  const m = normalizeMessage(message);
  const compact = attachRecordTimeContext({
    id: m.id,
    sender: m.sender,
    type: m.type,
    text: messageToModelText(m),
    time: m.time || m.createdAt,
    createdAt: m.createdAt,
  });
  const nowMs = noticedAtMs(nowIso);
  const sentMs = noticedAtMs(compact.createdAt || compact.time);
  if (!nowIso || !Number.isFinite(nowMs) || !Number.isFinite(sentMs)) return compact;
  const ageMs = Math.max(0, nowMs - sentMs);
  return {
    ...compact,
    sentAt: compact.createdAt || compact.time,
    ageMs,
    ageText: formatElapsedTime(ageMs),
  };
}

function noticedAtMs(value) {
  const ms = new Date(value || "").getTime();
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function mergeLimited(oldItems = [], newItems = [], limit = 80) {
  const out = [];
  const seen = new Set();
  for (const item of [...(oldItems || []), ...(newItems || [])]) {
    const text = typeof item === "string" ? item.trim() : JSON.stringify(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(typeof item === "string" ? text : item);
  }
  return out.slice(-limit);
}

export function buildActiveTopicContext(state = {}, nowIso = new Date().toISOString()) {
  const topic = cleanShort(state.activeTopic);
  if (!topic) return { activeTopic: "", activeTopicGuidance: "没有保存中的当前话题。" };
  const updatedAt = validIso(state.activeTopicUpdatedAt);
  if (!updatedAt) {
    return {
      activeTopic: "",
      legacyActiveTopic: { text: topic, updatedAt: null },
      activeTopicGuidance: "旧话题没有可靠时间，只能作历史线索；从最近实际消息重新判断当前话题。",
    };
  }
  const ageHours = elapsedHours(updatedAt, nowIso);
  const maxAgeHours = positiveEnvNumber("ACTIVE_TOPIC_MAX_AGE_HOURS", 72);
  if (ageHours != null && ageHours > maxAgeHours) {
    return {
      activeTopic: "",
      legacyActiveTopic: { text: topic, updatedAt, ageHours: round1(ageHours) },
      activeTopicGuidance: "这个话题快照已经过期，只能作历史线索；从最近实际消息重新判断当前话题。",
    };
  }
  return {
    activeTopic: topic,
    activeTopicUpdatedAt: updatedAt,
    activeTopicAgeHours: ageHours == null ? null : round1(ageHours),
    activeTopicRelevance: ageHours != null && ageHours > 12 ? "reassess" : "recent",
    activeTopicGuidance: "这是带时间的话题快照；跨时间后先确认它是否仍是当前话题。",
  };
}

export function buildOpenLoopContexts(items = [], nowIso = new Date().toISOString()) {
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && (item.status || "open") === "open")
    .map((item) => {
      const createdAt = validIso(item.createdAt);
      const ageHours = createdAt ? elapsedHours(createdAt, nowIso) : null;
      return {
        ...item,
        createdAt,
        ageHours: ageHours == null ? null : round1(ageHours),
        relevance: ageHours == null
          ? "unknown"
          : ageHours <= 24
            ? "current"
            : ageHours <= 7 * 24
              ? "reassess"
              : "stale",
      };
    })
    .slice(-20);
}

export function selectContinuityNotesForContext(notes = [], nowIso = new Date().toISOString()) {
  const nowMs = new Date(nowIso).getTime();
  if (!Number.isFinite(nowMs)) return [];
  return normalizeContinuityNotes(notes)
    .filter((note) => note.createdAt)
    .map((note) => {
      const ageHours = Math.max(0, (nowMs - new Date(note.createdAt).getTime()) / 3_600_000);
      return {
        text: note.text,
        createdAt: note.createdAt,
        ageHours: Math.round(ageHours * 10) / 10,
        relevance: ageHours <= 12 ? "recent" : ageHours <= 72 ? "reassess" : "expired",
      };
    })
    .filter((note) => note.relevance !== "expired")
    .slice(-10);
}

export function buildTransientMoodContext(value, nowIso = new Date().toISOString()) {
  const mood = normalizeTransientMood(value);
  if (!mood.text || !mood.updatedAt) {
    return {
      text: "",
      guidance: "没有可靠的短期情绪快照。根据当前消息重新判断，不要从过去的已读不回反推现在仍然烦躁。",
    };
  }
  const nowMs = new Date(nowIso).getTime();
  const updatedMs = new Date(mood.updatedAt).getTime();
  const ageHours = Number.isFinite(nowMs) && Number.isFinite(updatedMs)
    ? Math.max(0, (nowMs - updatedMs) / 3_600_000)
    : null;
  const maxAgeHours = positiveEnvNumber("TRANSIENT_MOOD_MAX_AGE_HOURS", 72);
  if (ageHours != null && ageHours > maxAgeHours) {
    return {
      text: "",
      expiredMood: {
        text: mood.text,
        trigger: mood.trigger,
        updatedAt: mood.updatedAt,
        ageHours: round1(ageHours),
      },
      guidance: "短期情绪快照已经过期，只能作历史线索。根据当前消息、稳定关系立场和新事件重新判断。",
    };
  }
  const ageLabel = ageHours == null
    ? "时间未知"
    : ageHours < 1
      ? "不到 1 小时前"
      : ageHours < 24
        ? `${Math.round(ageHours)} 小时前`
        : `${Math.floor(ageHours / 24)} 天前`;
  return {
    ...mood,
    ageHours: ageHours == null ? null : round1(ageHours),
    guidance: `这是${ageLabel}保存的短期情绪，不是当前事实。时间过去不等于自动原谅或亲近，也不等于必须维持同样强度；结合当前消息判断它是延续、缓和还是被重新触发。`,
  };
}

function elapsedHours(fromIso, toIso) {
  const fromMs = new Date(fromIso || "").getTime();
  const toMs = new Date(toIso || "").getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  return Math.max(0, (toMs - fromMs) / 3_600_000);
}

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

function positiveEnvNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function buildRelationshipMoodContext(state = {}) {
  const summary = cleanShort(state.relationshipMood);
  if (!summary) {
    return {
      relationshipMood: "",
      relationshipMoodGuidance: "没有已确认的稳定关系立场摘要。根据 stableFacts、当前消息和人物设定判断。",
    };
  }
  const updatedAt = validIso(state.relationshipMoodUpdatedAt);
  if (!updatedAt) {
    return {
      relationshipMood: "",
      legacyRelationshipMood: {
        summary,
        guidance: "这是旧版未区分长期立场与短期情绪的历史摘要，只能作背景，不能把其中的‘烦躁/不想理’直接当作当前情绪。",
      },
      relationshipMoodGuidance: "旧版关系摘要已降级。稳定边界从人物设定和 stableFacts 判断；即时情绪按当前消息重新判断。",
    };
  }
  return {
    relationshipMood: summary,
    relationshipMoodUpdatedAt: updatedAt,
    relationshipMoodGuidance: "这是明确按稳定关系立场保存的摘要，不包含短期烦躁；可以延续，但仍要服从新的明确事实。",
  };
}

function mergeContinuityNotes(oldItems = [], newItems = [], limit = 24, createdAt = new Date().toISOString()) {
  const byKey = new Map();
  for (const note of normalizeContinuityNotes(oldItems)) {
    byKey.set(noteKey(note.text), note);
  }
  for (const raw of Array.isArray(newItems) ? newItems : []) {
    const note = normalizeContinuityNote(raw, createdAt);
    if (!note) continue;
    byKey.set(noteKey(note.text), note);
  }
  return [...byKey.values()].slice(-limit);
}

function normalizeContinuityNotes(items = []) {
  return (Array.isArray(items) ? items : [])
    .map((item) => normalizeContinuityNote(item))
    .filter(Boolean);
}

function normalizeContinuityNote(value, fallbackCreatedAt = null) {
  const text = cleanShort(typeof value === "string" ? value : value?.text);
  if (!text) return null;
  const rawCreatedAt = typeof value === "object" ? value?.createdAt : null;
  const createdAt = validIso(rawCreatedAt) || validIso(fallbackCreatedAt) || null;
  return { text, createdAt };
}

function normalizeTransientMood(value) {
  if (typeof value === "string") {
    return { text: cleanShort(value), trigger: "", updatedAt: null };
  }
  return {
    text: cleanShort(value?.text),
    trigger: cleanShort(value?.trigger),
    updatedAt: validIso(value?.updatedAt) || null,
  };
}

function noteKey(value) {
  return String(value || "").trim().toLowerCase().replace(/[，。！？、,.!?\s]+/g, "");
}

function validIso(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function cleanShort(value) {
  return clip(String(value || "").trim().replace(/\s+/g, " "), 180);
}

function clip(value, max) {
  const text = String(value || "").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}
