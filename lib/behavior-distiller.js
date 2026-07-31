import fs from "node:fs";
import path from "node:path";
import { describeRecordTime, getAppTimeZone } from "./time-context.js";

const DEFAULT_CATEGORIES = ["日常", "问在干嘛", "想念亲密", "睡觉晚安", "生气闹脾气", "早安起床", "解释追问", "表情回应"];
const REPLY_WINDOW_SECONDS = 6 * 3600;
const USER_BURST_GAP_SECONDS = 90;
const HER_BURST_GAP_SECONDS = 180;

export function writeBehaviorDistill(records, rootDir, options = {}) {
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const distill = buildBehaviorDistill(records, options);
  const out = path.join(dataDir, "behavior-distill.json");
  fs.writeFileSync(out, JSON.stringify(distill, null, 2), "utf8");
  return { distill, path: out };
}

export function buildBehaviorDistill(records = [], options = {}) {
  const timeZone = options.timeZone || getAppTimeZone();
  const cleanRecords = Array.isArray(records)
    ? records.filter((r) => r && (r.sender === "me" || r.sender === "her"))
    : [];
  const turns = buildReplyTurns(cleanRecords, timeZone);
  const responded = turns.filter((t) => t.responded);

  const overall = summarizeTurns(turns);
  const byCategory = summarizeGroups(turns, (t) => t.category, { minTurns: 10 });
  const byUserInputKind = summarizeGroups(turns, (t) => t.userInputKind, { minTurns: 10 });
  const byReplyHour = summarizeGroups(responded, (t) => hourKey(t.replyHour), { minTurns: 8 });
  const byUserHour = summarizeGroups(turns, (t) => hourKey(t.userHour), { minTurns: 8 });

  return {
    generatedAt: new Date().toISOString(),
    timezone: timeZone,
    source: {
      records: cleanRecords.length,
      replyTurns: turns.length,
      respondedTurns: responded.length,
      replyWindowSeconds: REPLY_WINDOW_SECONDS,
      userBurstGapSeconds: USER_BURST_GAP_SECONDS,
      herBurstGapSeconds: HER_BURST_GAP_SECONDS,
    },
    overall,
    byCategory,
    byUserInputKind,
    byReplyHour,
    byUserHour,
    correlations: {
      burstLikelyCategories: topBy(byCategory, (x) => x.avgBurst, 5),
      stickerLikelyCategories: topBy(byCategory, (x) => x.stickerTurnRate, 5),
      voiceLikelyCategories: topBy(byCategory, (x) => x.voiceTurnRate, 5),
      stickerLikelyInputKinds: topBy(byUserInputKind, (x) => x.stickerTurnRate, 4),
      voiceLikelyInputKinds: topBy(byUserInputKind, (x) => x.voiceTurnRate, 4),
      activeReplyHours: topBy(byReplyHour, (x) => x.turns, 8),
      fasterReplyHours: topBy(byReplyHour, (x) => -Number(x.delaySeconds?.p50 ?? 999999), 6),
      slowerReplyHours: topBy(byReplyHour, (x) => Number(x.delaySeconds?.p80 ?? 0), 6),
    },
    interpretation: [
      "所有小时字段按 timezone 对齐后的本地时间统计，不使用 UTC 小时判断聊天语境。",
      "这是给 Agent 的事实蒸馏，不是代码替 Agent 决策；最终消息类型、条数、延迟仍由 Agent 按上下文决定。",
      "样例中出现表情/语音，只说明那次真实发生过；当前回合仍应参考总体频率和场景相关性。",
    ],
  };
}

export function renderBehaviorDistillPrompt(distill = {}) {
  const o = distill.overall || {};
  const lines = [
    "# 行为频率蒸馏",
    `- 时间对齐: ${distill.timezone || getAppTimeZone()}；下面的 hour/时间段都按这个本地时区统计，不按 UTC 判断。`,
    `- 样本: ${num(distill.source?.replyTurns)} 个“我发 -> 对方回复/未回”的历史回合，其中 ${num(distill.source?.respondedTurns)} 个在 ${Math.round((distill.source?.replyWindowSeconds || REPLY_WINDOW_SECONDS) / 3600)} 小时内收到回复。`,
    `- 回复率: ${pct(o.responseRate)}；首条回复延迟 p50 ${sec(o.delaySeconds?.p50)}、p80 ${sec(o.delaySeconds?.p80)}、p95 ${sec(o.delaySeconds?.p95)}。`,
    `- 回复条数总体分布: ${formatBurstDistribution(o.burstDistribution)}；平均 ${fmt(o.avgBurst, 2)} 条，p80 ${fmt(o.burstCount?.p80, 0)} 条。`,
    `- 消息类型总体: 文字 ${pct(o.messageTypeRates?.text)}，表情包 ${pct(o.messageTypeRates?.sticker)}，语音 ${pct(o.messageTypeRates?.voice)}；含表情的回合 ${pct(o.stickerTurnRate)}，含语音的回合 ${pct(o.voiceTurnRate)}。`,
    "",
    "## 回多少条和什么有关",
    `- 更容易多回几条的场景: ${formatTop(distill.correlations?.burstLikelyCategories, (x) => `${x.key} 平均${fmt(x.avgBurst, 2)}条/1条${pct(x.burstDistribution?.["1"]?.rate)}`)}`,
    `- 按我发的消息类型看条数: ${formatTop(distill.byUserInputKind, (x) => `${x.key} 平均${fmt(x.avgBurst, 2)}条/1条${pct(x.burstDistribution?.["1"]?.rate)}`, 4)}`,
    `- 常见回复本地小时: ${formatTop(distill.correlations?.activeReplyHours, (x) => `${x.key}点 ${num(x.turns)}回合`, 8)}`,
    "",
    "## 表情包/语音和什么有关",
    `- 表情更常见场景: ${formatTop(distill.correlations?.stickerLikelyCategories, (x) => `${x.key} 含表情${pct(x.stickerTurnRate)}`)}`,
    `- 我先发不同类型时对方发表情: ${formatTop(distill.correlations?.stickerLikelyInputKinds, (x) => `${x.key} 含表情${pct(x.stickerTurnRate)}`, 4)}`,
    `- 语音更常见场景: ${formatTop(distill.correlations?.voiceLikelyCategories, (x) => `${x.key} 含语音${pct(x.voiceTurnRate)}`)}`,
    "",
    "## 使用原则",
    "- 这些是来源记录中的分布，不是本轮固定概率、条数或消息类型规则。",
    "- 当前连续上下文和人物状态决定这次如何表达；涉及旧事、纠正或跨时间承接时再检索统一事件记录。",
    "- 表情和语音是否出现由人物判断；使用表情时只能选择人物真实资源，使用语音时必须使用人物独立音色配置。",
  ];
  return lines.filter(Boolean).join("\n");
}

function buildReplyTurns(records, timeZone) {
  const turns = [];
  const sorted = [...records].sort((a, b) => recordStamp(a) - recordStamp(b) || Number(a.index || 0) - Number(b.index || 0));
  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i];
    if (first.sender !== "me") continue;
    const userMessages = [first];
    let j = i + 1;
    let lastUserStamp = recordStamp(first);
    while (j < sorted.length && sorted[j].sender === "me" && recordStamp(sorted[j]) - lastUserStamp <= USER_BURST_GAP_SECONDS) {
      userMessages.push(sorted[j]);
      lastUserStamp = recordStamp(sorted[j]);
      j++;
    }

    const userText = userMessages.map(displayText).filter(Boolean).join(" / ");
    const userTime = describeRecordTime(first, timeZone);
    const turn = {
      index: first.index ?? null,
      time: first.time || first.createdAt || "",
      localTimeText: userTime.localDateTimeText,
      userHour: userTime.hour,
      weekday: userTime.weekday,
      userInputKind: classifyInputKind(userMessages),
      userText: userText.slice(0, 120),
      category: categorizeTurn(userText),
      responded: false,
    };

    const next = sorted[j];
    if (!next || next.sender !== "her") {
      turns.push(turn);
      i = Math.max(i, j - 1);
      continue;
    }
    const delay = recordStamp(next) - lastUserStamp;
    if (delay < 0 || delay > REPLY_WINDOW_SECONDS) {
      turns.push(turn);
      i = Math.max(i, j - 1);
      continue;
    }

    const herMessages = [];
    let k = j;
    let lastHerStamp = recordStamp(next);
    while (k < sorted.length && sorted[k].sender === "her") {
      const gap = recordStamp(sorted[k]) - lastHerStamp;
      if (herMessages.length && gap > HER_BURST_GAP_SECONDS) break;
      herMessages.push(sorted[k]);
      lastHerStamp = recordStamp(sorted[k]);
      k++;
    }
    const herTexts = herMessages.map(displayText).filter(Boolean);
    const replyTime = describeRecordTime(next, timeZone);
    turns.push({
      ...turn,
      category: categorizeTurn(userText, herTexts.join(" ")),
      responded: true,
      delaySeconds: delay,
      replyHour: replyTime.hour,
      replyLocalTimeText: replyTime.localDateTimeText,
      burstCount: herMessages.length,
      herTypes: herMessages.map((m) => m.type || "text"),
      hasSticker: herMessages.some((m) => m.type === "sticker"),
      hasVoice: herMessages.some((m) => m.type === "voice"),
      firstReplyText: herTexts[0] || "",
    });
    i = Math.max(i, k - 1);
  }
  return turns;
}

function summarizeTurns(turns = []) {
  const responded = turns.filter((t) => t.responded);
  const burstCounts = responded.map((t) => Number(t.burstCount || 0)).filter((n) => n > 0);
  const delays = responded.map((t) => Number(t.delaySeconds)).filter(Number.isFinite);
  const typeCounts = {};
  let herMessageTotal = 0;
  for (const t of responded) {
    for (const type of t.herTypes || []) {
      const key = type || "text";
      typeCounts[key] = (typeCounts[key] || 0) + 1;
      herMessageTotal++;
    }
  }
  return {
    turns: turns.length,
    responded: responded.length,
    responseRate: ratio(responded.length, turns.length),
    delaySeconds: stats(delays),
    avgBurst: average(burstCounts),
    burstCount: stats(burstCounts),
    burstDistribution: burstDistribution(burstCounts),
    messageTypeCounts: typeCounts,
    messageTypeRates: rateMap(typeCounts, herMessageTotal),
    stickerTurnRate: ratio(responded.filter((t) => t.hasSticker).length, responded.length),
    voiceTurnRate: ratio(responded.filter((t) => t.hasVoice).length, responded.length),
    textOnlyTurnRate: ratio(responded.filter((t) => !t.hasSticker && !t.hasVoice).length, responded.length),
    topFirstReplies: topTexts(responded.map((t) => t.firstReplyText).filter(Boolean), 10),
  };
}

function summarizeGroups(turns, keyFn, { minTurns = 1 } = {}) {
  const map = new Map();
  for (const t of turns) {
    const key = keyFn(t);
    if (key === "" || key == null) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  }
  return [...map.entries()]
    .map(([key, rows]) => ({ key: String(key), ...summarizeTurns(rows) }))
    .filter((x) => x.turns >= minTurns)
    .sort((a, b) => b.turns - a.turns || String(a.key).localeCompare(String(b.key), "zh-Hans-CN"));
}

function burstDistribution(values = []) {
  const total = values.length;
  const buckets = { "1": 0, "2": 0, "3": 0, "4": 0, "5+": 0 };
  for (const n of values) {
    if (n <= 1) buckets["1"]++;
    else if (n === 2) buckets["2"]++;
    else if (n === 3) buckets["3"]++;
    else if (n === 4) buckets["4"]++;
    else buckets["5+"]++;
  }
  const out = {};
  for (const [key, count] of Object.entries(buckets)) out[key] = { count, rate: ratio(count, total) };
  return out;
}

function stats(values = []) {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  return {
    count: arr.length,
    avg: average(arr),
    p50: percentile(arr, 0.5),
    p80: percentile(arr, 0.8),
    p95: percentile(arr, 0.95),
  };
}

function rateMap(counts = {}, total = 0) {
  const out = {};
  for (const [key, count] of Object.entries(counts)) out[key] = ratio(count, total);
  return out;
}

function topBy(rows = [], scoreFn, limit = 5) {
  return [...(rows || [])]
    .filter((x) => Number(x.turns || 0) >= 10)
    .sort((a, b) => Number(scoreFn(b)) - Number(scoreFn(a)) || Number(b.turns || 0) - Number(a.turns || 0))
    .slice(0, limit);
}

function recordStamp(record = {}) {
  if (Number.isFinite(Number(record.t))) return Number(record.t);
  const d = new Date(record.createdAt || record.time || 0);
  const ms = d.getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function displayText(r = {}) {
  if (r.type === "voice") return cleanText(r.transcript || r.text || "[语音]");
  if (r.type === "sticker") return r.meta?.stickerToken || r.text || "[动画表情]";
  if (r.type === "image") return r.text || "[图片]";
  if (r.type === "video") return r.text || "[视频]";
  return cleanText(r.text || "");
}

function classifyInputKind(messages = []) {
  const types = new Set(messages.map((m) => m.type || "text"));
  if (types.size === 1) return [...types][0];
  if (types.has("voice")) return "mixed_with_voice";
  if (types.has("sticker")) return "mixed_with_sticker";
  return "mixed";
}

function categorizeTurn(userText = "", herText = "") {
  const u = String(userText || "");
  const all = `${u} ${herText || ""}`;
  if (/^\s*\[(动画表情|表情包|表情:|.+表情).*\]\s*$/.test(u)) return "表情回应";
  if (/早|起床|醒|上午|早安/.test(all)) return "早安起床";
  if (/晚安|睡|困|休息|梦/.test(all)) return "睡觉晚安";
  if (/想你|宝宝|宝贝|亲|抱|喜欢|爱|mua|亲亲/.test(all)) return "想念亲密";
  if (/干嘛|干啥|在干|干什么|你在哪|去哪/.test(u)) return "问在干嘛";
  if (/生气|错了|对不起|不理|讨厌|哄|烦|呵呵|\?\?/.test(all)) return "生气闹脾气";
  if (/为什么|怎么|咋|啥|吗|呢|\?|？/.test(u)) return "解释追问";
  return "日常";
}

function topTexts(values = [], limit = 10) {
  const map = new Map();
  for (const raw of values) {
    const t = cleanText(raw);
    if (!t || t.length > 16) continue;
    map.set(t, (map.get(t) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([text, count]) => ({ text, count }));
}

function cleanText(t) {
  return String(t || "").replace(/[ㅤ⠀﻿]+/g, "").replace(/\s+/g, " ").trim();
}

function hourKey(hour) {
  if (!Number.isFinite(Number(hour))) return "";
  return String(Number(hour)).padStart(2, "0");
}

function formatBurstDistribution(dist = {}) {
  const keys = ["1", "2", "3", "4", "5+"];
  return keys.map((k) => `${k}条${pct(dist[k]?.rate)}`).join("、");
}

function formatTop(rows = [], formatter = (x) => x.key, limit = 5) {
  const picked = (rows || []).slice(0, limit).map(formatter).filter(Boolean);
  return picked.length ? picked.join("；") : "样本不足";
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n)) : "0";
}

function sec(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "?秒";
  if (n < 90) return `${Math.round(n)}秒`;
  return `${Math.round(n / 60)}分钟`;
}

function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "?";
  return `${(Math.max(0, Math.min(1, n)) * 100).toFixed(n < 0.1 ? 1 : 0)}%`;
}

function fmt(v, digits = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : "?";
}

function ratio(a, b) {
  return b ? a / b : 0;
}

function average(arr = []) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function percentile(arr = [], p = 0.5) {
  if (!arr.length) return 0;
  const i = Math.max(0, Math.min(arr.length - 1, Math.floor((arr.length - 1) * p)));
  return arr[i];
}
