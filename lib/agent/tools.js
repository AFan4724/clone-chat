import { tool } from "@openai/agents";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildConversationContextSnapshot,
  mergeConversationMemory,
} from "../conversation-state.js";
import { recall } from "../memory.js";
import { readPrompt } from "../prompt-loader.js";
import { summarizeStickerIndex } from "../sticker-index.js";
import { attachRecordTimeContext } from "../time-context.js";
import {
  buildAutoStylePrompt,
  loadHabits,
  loadRecentFeedback,
  pickSticker,
  recallStyleExamples,
} from "../profile.js";
import { loadSession, messageToModelText, newId, normalizeMessage } from "../session.js";
import { synthesize } from "../tts.js";
import { loadAgentNotes, mergeAgentNotes } from "./state.js";
import {
  cancelUndeliveredDeliveryOutbox,
  getConversationEventWindowFromDb,
  searchChatRecordsFromDb,
} from "../runtime-db.js";
import {
  loadInnerState,
  NOTIFICATION_MODE_INTERRUPTIBLE,
  NOTIFICATION_MODE_SUPPRESSED,
  updateInnerState,
} from "../inner-state.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GENERATED_DIR = path.join(ROOT, "data", "generated");
const VOICES_DIR = path.join(GENERATED_DIR, "voices");
const TECHNICAL_DELAY_LIMIT_MS = 24 * 60 * 60_000;
const TECHNICAL_MESSAGE_LIMIT = 12;

function toolDescription(name) {
  return readPrompt(`tools/${name}.md`);
}

function ok(data) {
  return JSON.stringify({ ok: true, data }, null, 2);
}

function fail(error) {
  return JSON.stringify({ ok: false, error: String(error?.message || error) }, null, 2);
}

async function safe(fn) {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

function compactSession(limit = 18) {
  return loadSession(limit).map((m) => attachRecordTimeContext({
    sender: m.sender,
    type: m.type,
    text: messageToModelText(m),
    time: m.time || m.createdAt,
    createdAt: m.createdAt,
  })).filter((m) => m.text);
}

function summarizeStickerBank() {
  return summarizeStickerIndex({ labelLimit: 20, examplesPerLabel: 3 });
}

const submittedMessageSchema = z.object({
  type: z.enum(["text", "voice", "sticker"]),
  text: z.string().default(""),
  stickerId: z.string().default(""),
  stickerLabel: z.string().default(""),
  voiceToolId: z.string().default(""),
  mediaUrl: z.string().default(""),
  mediaSrc: z.string().default(""),
  voiceIntent: z.object({
    feeling: z.string().default(""),
    emotion: z.enum(["auto", "happy", "sad", "angry", "calm"]).default("auto"),
    intensity: z.enum(["low", "medium", "high"]).default("medium"),
    pace: z.enum(["slow", "natural", "fast"]).default("natural"),
    pauses: z.string().default(""),
    ending: z.string().default(""),
  }).default({ feeling: "", emotion: "auto", intensity: "medium", pace: "natural", pauses: "", ending: "" }),
  delaySeconds: z.number().min(0).max(TECHNICAL_DELAY_LIMIT_MS / 1000).describe("等待秒数。第一条是从现在到送达的等待；后续每条是距上一条送达的等待。根据此刻真实节奏决定，不套固定数值"),
  sendStatus: z.enum(["typing", "recording", "sending"]),
  duration: z.number().min(0).max(180).default(0),
});

function normalizeSubmittedDelayMs(message = {}) {
  const seconds = Number(message.delaySeconds);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.min(TECHNICAL_DELAY_LIMIT_MS, Math.round(seconds * 1000)));
  }
  const legacyMs = Number(message.delayMs);
  if (Number.isFinite(legacyMs)) {
    return Math.max(0, Math.min(TECHNICAL_DELAY_LIMIT_MS, Math.round(legacyMs)));
  }
  throw new Error("消息缺少 delaySeconds");
}

const elapsedLifeEpisodeSchema = z.object({
  summary: z.string().min(1).max(240).describe("空白时间内已经结束的一段生活状态；保持通用，不补造缺少依据的可验证外部事件"),
  startedAt: z.string().min(1).describe("该片段推断开始的 ISO 8601 时间，必须位于上一快照与当前时间之间"),
  endedAt: z.string().min(1).describe("该片段推断结束的 ISO 8601 时间，必须晚于 startedAt 且不晚于当前时间"),
  basis: z.string().min(1).max(240).describe("形成这段推断的依据，只能来自上一生活状态、真实经过时间和人物历史节奏；用户本轮的疑问不能反向证明人物做过此事"),
  certainty: z.enum(["inferred", "uncertain"]).describe("inferred 表示人物轨迹预测认为最可能如此；uncertain 表示只保留为不确定经过，不能据此对用户肯定宣称"),
});

export function normalizeElapsedLifeEpisodes(items = [], {
  earliestAt = "",
  latestAt = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(items)) throw new Error("elapsedLifeEpisodes 必须是数组");
  const earliestMs = new Date(earliestAt || "").getTime();
  const latestMs = new Date(latestAt || "").getTime();
  const out = items.slice(0, 6).map((item, index) => {
    const summary = String(item?.summary || "").trim().slice(0, 240);
    const basis = String(item?.basis || "").trim().slice(0, 240);
    const submittedStartedAtMs = new Date(item?.startedAt || "").getTime();
    const endedAtMs = new Date(item?.endedAt || "").getTime();
    const certainty = String(item?.certainty || "").trim().toLowerCase();
    if (!summary || !basis) throw new Error(`elapsedLifeEpisodes[${index}] 缺少 summary 或 basis`);
    if (!Number.isFinite(submittedStartedAtMs) || !Number.isFinite(endedAtMs)) {
      throw new Error(`elapsedLifeEpisodes[${index}] 必须使用有效的 ISO 8601 起止时间`);
    }
    // 第一段可能从“当前生活片段的开始时间”写起，而可补录窗口实际从上次快照时间开始。
    // 保留窗口内的部分即可；此前的时间已由当前片段覆盖，不应让几秒级边界偏差毁掉整轮决策。
    const startedAtMs = index === 0 && Number.isFinite(earliestMs)
      ? Math.max(submittedStartedAtMs, earliestMs)
      : submittedStartedAtMs;
    if (endedAtMs <= startedAtMs) {
      const boundary = Number.isFinite(earliestMs) ? new Date(earliestMs).toISOString() : "未知";
      throw new Error(`elapsedLifeEpisodes[${index}] 结束时间必须晚于开始时间；允许补录的最早时间是 ${boundary}`);
    }
    if (Number.isFinite(latestMs) && endedAtMs > latestMs) {
      throw new Error(`elapsedLifeEpisodes[${index}] 结束时间不能晚于当前时间 ${new Date(latestMs).toISOString()}`);
    }
    if (!["inferred", "uncertain"].includes(certainty)) {
      throw new Error(`elapsedLifeEpisodes[${index}].certainty 必须是 inferred 或 uncertain`);
    }
    return {
      summary,
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: new Date(endedAtMs).toISOString(),
      basis,
      certainty,
    };
  });
  for (let i = 1; i < out.length; i++) {
    if (new Date(out[i].startedAt).getTime() < new Date(out[i - 1].endedAt).getTime()) {
      throw new Error("elapsedLifeEpisodes 必须按时间顺序排列且不能重叠");
    }
  }
  return out;
}

function compactRecord(r) {
  return attachRecordTimeContext({
    eventId: r.eventId,
    index: r.index,
    sourceKind: r.sourceKind || (r.source === "archive" ? "archive" : "runtime"),
    time: r.time || r.createdAt,
    createdAt: r.createdAt || "",
    t: r.t ?? null,
    sender: r.sender,
    type: r.type,
    text: r.text || r.transcript || r.meta?.stickerToken || (r.type === "sticker" ? "[表情包]" : ""),
  });
}

function searchChatRecords({ query = "", sender = "any", type = "any", limit = 20 } = {}) {
  return searchChatRecordsFromDb({ query, sender, type, limit }).map(compactRecord);
}

function getChatRecordWindow({ eventId = "", index, before = 6, after = 6 } = {}) {
  return getConversationEventWindowFromDb({ eventId, index, before, after }).map(compactRecord);
}

function timingProfile() {
  const habits = loadHabits();
  return {
    responseDelaySeconds: habits.responseDelaySeconds,
    withinBurstGapSeconds: habits.her?.withinBurstGapSeconds,
    burstDistribution: habits.her?.burstDistribution,
    burstAvg: habits.her?.burstAvg,
    burstP80: habits.her?.burstP80,
    textRate: habits.her?.textRate,
    stickerRate: habits.her?.stickerRate,
    voiceRate: habits.her?.voiceRate,
    voiceCharsPerSecond: habits.her?.voiceCharsPerSecond,
    activeHours: habits.activeHours,
    instruction: "你自己根据情绪、关系状态、消息类型和这些真实统计决定每条 delaySeconds。单位是秒，是相对间隔：每条都在上一条送达之后再等待对应秒数，逐条累加。第一条参考真实回复等待(responseDelaySeconds)；连发第二条以后参考 withinBurstGapSeconds，填大了会把一次连发拆成几次孤立回复。不要固定。",
  };
}

function estimateVoiceDuration(text) {
  const habits = loadHabits();
  const charsPerSecond = Number(habits.her?.voiceCharsPerSecond || 4.2);
  const seconds = String(text || "").replace(/\s/g, "").length / charsPerSecond + 1.2;
  return Math.max(2, Math.min(18, Math.round(seconds)));
}

export async function prepareVoiceMessage({ text = "", duration = 0, voiceIntent = {} } = {}) {
  const cleanText = String(text || "").trim();
  if (!cleanText) throw new Error("voice text 为空");
  fs.mkdirSync(VOICES_DIR, { recursive: true });
  const voiceToolId = newId("voice");
  const filename = `${voiceToolId}.mp3`;
  const filePath = path.join(VOICES_DIR, filename);
  try {
    const result = await synthesize(cleanText, { voiceIntent });
    const mp3 = Buffer.isBuffer(result) ? result : result.audio;
    fs.writeFileSync(filePath, mp3);
    const safeDuration = Number(duration) > 0 ? Number(duration) : estimateVoiceDuration(cleanText);
    return {
      voiceToolId,
      text: cleanText,
      mediaUrl: `/generated/voices/${filename}`,
      mediaSrc: `data/generated/voices/${filename}`,
      duration: safeDuration,
      sendStatus: "recording",
      presentation: Buffer.isBuffer(result) ? { voiceIntent } : result.presentation,
    };
  } catch (error) {
    return {
      voiceToolId,
      text: cleanText,
      fallbackToText: true,
      fallbackReason: "voice_synthesis_failed",
      technicalError: String(error?.message || error).slice(0, 300),
      duration: 0,
      sendStatus: "typing",
    };
  }
}

export async function normalizeSubmittedMessagePlan({
  messages = [],
  noReply = false,
  nextCheckAfterMs = 0,
  lifeState = "",
  lifeTransition = "",
  elapsedLifeEpisodes = [],
  attentionMode = "",
  notificationMode = "",
  attentionStartsAfterMs = 0,
  incomingRecheckAfterMs = 0,
} = {}) {
  const safeNextCheckAfterMs = Math.max(60_000, Math.min(7 * 24 * 60 * 60_000, Number(nextCheckAfterMs) || 0));
  const safeLifeState = String(lifeState || "").trim().slice(0, 600);
  const safeLifeTransition = String(lifeTransition || "").trim().toLowerCase();
  const currentLife = Array.isArray(elapsedLifeEpisodes) && elapsedLifeEpisodes.length
    ? loadInnerState()
    : null;
  const safeElapsedLifeEpisodes = normalizeElapsedLifeEpisodes(elapsedLifeEpisodes, {
    earliestAt: currentLife?.lifeEpisode?.updatedAt || currentLife?.lifeUpdatedAt || "",
    latestAt: new Date().toISOString(),
  });
  const safeAttentionMode = String(attentionMode || "").trim().toLowerCase();
  const safeNotificationMode = String(notificationMode || "").trim().toLowerCase();
  const safeAttentionStartsAfterMs = Math.max(0, Math.min(24 * 60 * 60_000, Number(attentionStartsAfterMs) || 0));
  const safeIncomingRecheckAfterMs = Math.max(0, Math.min(7 * 24 * 60 * 60_000, Number(incomingRecheckAfterMs) || 0));
  if (!safeLifeState) throw new Error("lifeState 不能为空；提交前必须按当前真实时间重新判断生活节奏与可联系性");
  if (!["continue", "transition"].includes(safeLifeTransition)) {
    throw new Error("lifeTransition 必须是 continue 或 transition");
  }
  if (safeElapsedLifeEpisodes.length && safeLifeTransition !== "transition") {
    throw new Error("存在 elapsedLifeEpisodes 时 lifeTransition 必须是 transition");
  }
  if (!["reachable", "away"].includes(safeAttentionMode)) {
    throw new Error("attentionMode 必须是 reachable 或 away");
  }
  if (![NOTIFICATION_MODE_INTERRUPTIBLE, NOTIFICATION_MODE_SUPPRESSED].includes(safeNotificationMode)) {
    throw new Error("notificationMode 必须是 interruptible 或 suppressed");
  }
  if (
    safeAttentionMode === "away"
    && safeNotificationMode === NOTIFICATION_MODE_INTERRUPTIBLE
    && safeIncomingRecheckAfterMs <= 0
  ) {
    throw new Error("away 且通知可打断时 incomingRecheckAfterMs 必须大于 0");
  }
  if (
    safeAttentionMode === "away"
    && safeNotificationMode === NOTIFICATION_MODE_INTERRUPTIBLE
    && safeIncomingRecheckAfterMs >= safeNextCheckAfterMs
  ) {
    throw new Error("通知可打断时 incomingRecheckAfterMs 必须小于 nextCheckAfterMs，才能形成提前查看");
  }
  if (safeNotificationMode === NOTIFICATION_MODE_SUPPRESSED && safeIncomingRecheckAfterMs !== 0) {
    throw new Error("notificationMode=suppressed 时 incomingRecheckAfterMs 必须为 0");
  }
  // 空 messages 只有在明确 noReply=true 时才表示不回复，避免把模型失败误判为沉默。
  if (!messages.length) {
    if (noReply !== true) throw new Error("messages 为空时必须明确 noReply: true(已读不回);想回就至少给 1 条消息");
    return {
      messages: [],
      noReply: true,
      nextCheckAfterMs: safeNextCheckAfterMs,
      lifeState: safeLifeState,
      lifeTransition: safeLifeTransition,
      elapsedLifeEpisodes: safeElapsedLifeEpisodes,
      attentionMode: safeAttentionMode,
      notificationMode: safeNotificationMode,
      attentionStartsAfterMs: safeAttentionStartsAfterMs,
      incomingRecheckAfterMs: safeIncomingRecheckAfterMs,
    };
  }
  const normalized = [];
  for (const raw of messages) {
    const message = {
      ...raw,
      delayMs: normalizeSubmittedDelayMs(raw),
    };
    delete message.delaySeconds;
    if (message.type === "voice") {
      const prepared = await prepareVoiceMessage({
        text: message.text,
        duration: message.duration,
        voiceIntent: message.voiceIntent,
      });
      if (prepared.fallbackToText) {
        normalized.push({
          type: "text",
          text: prepared.text,
          sendStatus: "typing",
          delayMs: message.delayMs,
          meta: { voiceFallback: prepared.fallbackReason, technicalError: prepared.technicalError },
        });
        continue;
      }
      normalized.push({
        ...message,
        ...prepared,
        type: "voice",
        sendStatus: "recording",
        delayMs: message.delayMs,
      });
      continue;
    }
    if (message.type === "text") {
      normalized.push({
        ...message,
        sendStatus: "typing",
        delayMs: message.delayMs,
      });
      continue;
    }
    if (message.type === "sticker") {
      const label = String(message.stickerLabel || "日常").trim();
      const identity = String(message.stickerId || message.mediaSrc || message.mediaUrl || "").trim();
      const picked = pickSticker(
        `${messages.map((m) => m.text || m.stickerLabel || "").join(" ")} [表情:${label}]`,
        label,
        identity,
      );
      if (!picked) throw new Error(`没有可用的表情索引结果: ${identity || label}`);
      normalized.push({
        ...message,
        stickerId: message.stickerId || picked.stickerId,
        stickerLabel: picked.stickerLabel || message.stickerLabel || label,
        mediaUrl: message.mediaUrl || picked.mediaUrl,
        mediaSrc: message.mediaSrc || picked.mediaSrc,
        text: message.text || picked.text || `[表情:${label}]`,
        sendStatus: "sending",
        delayMs: message.delayMs,
      });
      continue;
    }
    normalized.push(message);
  }
  return {
    messages: normalized,
    noReply: false,
    nextCheckAfterMs: safeNextCheckAfterMs,
    lifeState: safeLifeState,
    lifeTransition: safeLifeTransition,
    elapsedLifeEpisodes: safeElapsedLifeEpisodes,
    attentionMode: safeAttentionMode,
    notificationMode: safeNotificationMode,
    attentionStartsAfterMs: safeAttentionStartsAfterMs,
    incomingRecheckAfterMs: safeIncomingRecheckAfterMs,
  };
}

export function createPersonaTools() {
  return [
    tool({
      name: "get_conversation_context",
      description: toolDescription("get_conversation_context"),
      parameters: z.object({
        limit: z.number().int().min(4).max(60).default(28).describe("读取最近多少条正在发生的 AI 会话消息"),
      }),
      strict: true,
      execute: ({ limit }) => safe(() => buildConversationContextSnapshot({ limit })),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "save_conversation_memory",
      description: toolDescription("save_conversation_memory"),
      parameters: z.object({
        activeTopic: z.string().default("").describe("当前连续对话正在聊什么，一句话"),
        relationshipMood: z.string().default("").describe("较稳定的关系立场或边界，一句话；不要写刚刚的烦躁、困倦等短期情绪"),
        transientMood: z.string().default("").describe("本轮确实发生变化、后续几轮可能仍相关的短期情绪；普通回合留空"),
        transientMoodTrigger: z.string().default("").describe("触发短期情绪的具体事件，一句话；没有 transientMood 时留空"),
        continuityNotes: z.array(z.string()).default([]).describe("后续要承接的具体事实、纠正或未完成事项；禁止写‘继续不回’等未来行为结论"),
        stableFacts: z.array(z.string()).default([]).describe("从当前对话得到的稳定事实，不确定就留空"),
        openLoops: z.array(z.string()).default([]).describe("尚未回应完、后续要接住的问题或悬念"),
      }),
      strict: true,
      execute: (args) => safe(() => mergeConversationMemory(args)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "update_inner_state",
      description: toolDescription("update_inner_state"),
      parameters: z.object({
        innerState: z.string().describe("你的第一人称心里话,2-5句,必须从上一版自然演化"),
        event: z.string().default("").describe("这轮值得记住的一句话,存进你的心路记录"),
      }),
      strict: true,
      execute: ({ innerState, event }) => safe(() => updateInnerState({ innerState, event })),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "submit_message_plan",
      description: toolDescription("submit_message_plan"),
      parameters: z.object({
        messages: z.array(submittedMessageSchema).min(0).max(TECHNICAL_MESSAGE_LIMIT).describe("最终要发送给用户的聊天消息计划，顺序就是发送顺序；条数由当前表达需要决定，决定不回时传空数组并把 noReply 设为 true"),
        noReply: z.boolean().default(false).describe("已读不回:看了但这条不回。只有 messages 为空数组时才有效"),
        nextCheckAfterMs: z.number().min(60_000).max(7 * 24 * 60 * 60_000).describe("目标注意力状态生效后，隔多久才可能再次看手机并重新判断生活、待处理消息和是否主动联系；不是睡眠时长，也不代表届时一定发送"),
        lifeState: z.string().min(1).max(600).describe("按当前真实时间重新判断后的生活节奏与可联系性快照；这是内部推断，不编造可验证的外部事件，也不能省略"),
        lifeTransition: z.enum(["continue", "transition"]).describe("continue 表示仍是上一段连续生活片段，只更新描述；transition 表示有足够的时间或上下文依据进入了新的生活片段。不要因为每轮回复都随意 transition"),
        elapsedLifeEpisodes: z.array(elapsedLifeEpisodeSchema).max(6).describe("从上一生活快照到现在、已经结束且需要补入轨迹的片段。没有跨片段变化时传 []。对外肯定陈述人物经历前，相关经过必须先在这里形成；用户的询问不能作为人物经历的证明"),
        attentionMode: z.enum(["reachable", "away"]).describe("从本轮决定生效到 nextCheckAfterMs 到期这段时间内，reachable 表示新消息可能及时被注意并触发判断；away 表示新消息先保存，等待自然检查或通知触发的提前再看。它只描述注意力，不代表固定生活原因"),
        notificationMode: z.enum([NOTIFICATION_MODE_INTERRUPTIBLE, NOTIFICATION_MODE_SUPPRESSED]).describe("普通消息通知能否在 away 期间带来提前查看机会。interruptible 表示可能打断当前节奏；suppressed 表示普通通知不提前打断，只等自然检查。它不自动等于清醒或睡眠"),
        attentionStartsAfterMs: z.number().min(0).max(24 * 60 * 60_000).describe("目标 attentionMode 何时开始：有输出消息时，从最后一条消息实际送达后再等多久；没有输出时，从现在起算。发送后是否继续关注以及持续多久，由人物根据当下语境与自身节奏判断"),
        incomingRecheckAfterMs: z.number().min(0).max(7 * 24 * 60 * 60_000).describe("away 期间收到新消息后，是否以及隔多久提前重新看一次；0 表示不因这次通知提前检查"),
      }),
      strict: true,
      execute: ({
        messages,
        noReply,
        nextCheckAfterMs,
        lifeState,
        lifeTransition,
        elapsedLifeEpisodes,
        attentionMode,
        notificationMode,
        attentionStartsAfterMs,
        incomingRecheckAfterMs,
      }) => normalizeSubmittedMessagePlan({
        messages,
        noReply,
        nextCheckAfterMs,
        lifeState,
        lifeTransition,
        elapsedLifeEpisodes,
        attentionMode,
        notificationMode,
        attentionStartsAfterMs,
        incomingRecheckAfterMs,
      }).then((plan) => JSON.stringify(plan, null, 2)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 90_000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "get_style_profile",
      description: toolDescription("get_style_profile"),
      parameters: z.object({}),
      strict: true,
      execute: () => safe(() => buildAutoStylePrompt()),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "recall_memory",
      description: toolDescription("recall_memory"),
      parameters: z.object({
        query: z.string().describe("用户刚发的消息或要检索的话题"),
        topK: z.number().int().min(1).max(6).default(4),
      }),
      strict: true,
      execute: ({ query, topK }) => safe(() => recall(String(query || ""), Number(topK) || 4)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 90_000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "recall_style_examples",
      description: toolDescription("recall_style_examples"),
      parameters: z.object({
        query: z.string().describe("用户刚发的消息"),
        limit: z.number().int().min(1).max(8).default(5),
      }),
      strict: true,
      execute: ({ query, limit }) => safe(() => recallStyleExamples(String(query || ""), Number(limit) || 5)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "get_habits",
      description: toolDescription("get_habits"),
      parameters: z.object({}),
      strict: true,
      execute: () => safe(() => loadHabits()),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "get_timing_profile",
      description: toolDescription("get_timing_profile"),
      parameters: z.object({}),
      strict: true,
      execute: () => safe(() => timingProfile()),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "search_chat_records",
      description: toolDescription("search_chat_records"),
      parameters: z.object({
        query: z.string().describe("要检索的关键词或当前问题"),
        sender: z.enum(["any", "her", "me"]).default("any"),
        type: z.enum(["any", "text", "voice", "sticker", "image", "video"]).default("any"),
        limit: z.number().int().min(1).max(40).default(12),
      }),
      strict: true,
      execute: (args) => safe(() => searchChatRecords(args)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 5000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "get_chat_record_window",
      description: toolDescription("get_chat_record_window"),
      parameters: z.object({
        eventId: z.string().default("").describe("统一事件 ID，优先使用 search_chat_records 返回的 eventId"),
        index: z.number().int().optional().describe("兼容旧原始记录 index；有 eventId 时可省略"),
        before: z.number().int().min(0).max(16).default(5),
        after: z.number().int().min(0).max(16).default(5),
      }),
      strict: true,
      execute: (args) => safe(() => getChatRecordWindow(args)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 5000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "get_recent_session",
      description: toolDescription("get_recent_session"),
      parameters: z.object({
        limit: z.number().int().min(4).max(40).default(22),
      }),
      strict: true,
      execute: ({ limit }) => safe(() => compactSession(Number(limit) || 22)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "get_sticker_labels",
      description: toolDescription("get_sticker_labels"),
      parameters: z.object({}),
      strict: true,
      execute: () => safe(() => summarizeStickerBank()),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "pick_sticker",
      description: toolDescription("pick_sticker"),
      parameters: z.object({
        context: z.string().describe("当前对话语境"),
        label: z.string().default("日常").describe("表情语义标签,如 亲亲/晚安/哈哈/生气/委屈/日常"),
      }),
      strict: true,
      execute: ({ context, label }) => safe(() => {
        const picked = pickSticker(String(context || ""), String(label || "日常"));
        if (!picked) throw new Error("没有可用的表情索引结果");
        return {
          stickerId: picked.stickerId,
          stickerLabel: picked.stickerLabel,
          mediaUrl: picked.mediaUrl,
          mediaSrc: picked.mediaSrc,
          text: picked.text,
          token: picked.token,
          sendStatus: "sending",
          evidence: picked.evidence,
        };
      }),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "prepare_voice_message",
      description: toolDescription("prepare_voice_message"),
      parameters: z.object({
        text: z.string().describe("要作为语音发出的短句,必须是最终语音转写文本"),
        duration: z.number().min(0).max(18).default(0).describe("你估计的语音秒数;不确定传 0 让工具按文本估算"),
        voiceIntent: submittedMessageSchema.shape.voiceIntent.describe("本条语音的表达意图：当下感受、强度、速度、停顿和收尾；每条都根据当前状态重新决定"),
      }),
      strict: true,
      execute: (args) => safe(() => prepareVoiceMessage(args)),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 90_000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "withdraw_undelivered_messages",
      description: toolDescription("withdraw_undelivered_messages"),
      parameters: z.object({
        reason: z.string().default("").describe("你为什么撤回,一句话;会记进你的连续性备注,帮以后的你理解这段对话"),
      }),
      strict: true,
      execute: ({ reason }) => safe(() => {
        const cancelled = cancelUndeliveredDeliveryOutbox("withdrawn_by_agent");
        const texts = cancelled
          .map((row) => messageToModelText(normalizeMessage(row.message || {})))
          .filter(Boolean);
        if (texts.length) {
          // lastTurns 里记着这些话"说过了",这里补一条备注纠正:实际上没送出去
          mergeConversationMemory({
            continuityNotes: [
              `你撤回了还没送出去的消息,用户从未看到过这些话:${texts.join(" / ")}${reason ? `(原因:${reason})` : ""}`,
            ],
          });
        }
        return {
          cancelledCount: texts.length,
          cancelledTexts: texts,
          instruction: texts.length
            ? "这些话已撤回,用户不会看到。本轮 submit_message_plan 要把该说的内容重新组织进去,不要引用用户没看过的内容。"
            : "当前没有待发送的消息,无需撤回。",
        };
      }),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "load_feedback_notes",
      description: toolDescription("load_feedback_notes"),
      parameters: z.object({
        limit: z.number().int().min(1).max(50).default(20),
      }),
      strict: true,
      execute: ({ limit }) => safe(() => ({ notes: loadAgentNotes(), feedback: loadRecentFeedback(Number(limit) || 20) })),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
    tool({
      name: "save_working_notes",
      description: toolDescription("save_working_notes"),
      parameters: z.object({
        recentIssue: z.string().default(""),
        correction: z.string().default(""),
      }),
      strict: true,
      execute: ({ recentIssue, correction }) => safe(() => {
        const notes = loadAgentNotes();
        const patch = { ...notes };
        if (recentIssue) {
          patch.recentIssues = [...(notes.recentIssues || []), { detail: recentIssue, createdAt: new Date().toISOString() }].slice(-80);
        }
        if (correction) {
          patch.corrections = [...(notes.corrections || []), { kind: "agent", detail: correction, createdAt: new Date().toISOString() }].slice(-80);
        }
        return mergeAgentNotes(patch);
      }),
      errorFunction: (_context, error) => fail(error),
      timeoutMs: 3000,
      timeoutBehavior: "error_as_result",
    }),
  ];
}
