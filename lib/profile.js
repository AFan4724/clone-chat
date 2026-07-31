import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  selectStickerFromIndex,
  summarizeStickerIndex,
} from "./sticker-index.js";
import { renderBehaviorDistillPrompt } from "./behavior-distiller.js";
import {
  appendFeedbackRow,
  loadArchiveFromDb,
  loadBehaviorProfile,
  loadFeedbackRows,
  loadStickerBankFromDb,
  loadStyleExamplesFromDb,
} from "./runtime-db.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const STYLE_PROMPT_FILE = path.join(ROOT, "persona", "style.generated.md");

export function loadHabits() {
  return loadBehaviorProfile("habits", {
    importedAt: null,
    totals: { her: 0, me: 0 },
    her: {
      textRate: null,
      stickerRate: null,
      voiceRate: null,
      avgTextLen: null,
      medianTextLen: null,
      burstAvg: null,
      burstP80: null,
      burstDistribution: {},
      withinBurstGapSeconds: {},
      topShortTexts: [],
    },
    responseDelaySeconds: {},
    activeHours: {},
  });
}

export function loadBehaviorDistill() {
  return loadBehaviorProfile("behavior_distill", null);
}

export function loadStickerBank() {
  return loadStickerBankFromDb();
}


export function buildAutoStylePrompt() {
  try {
    if (!fs.existsSync(STYLE_PROMPT_FILE)) return "";
    return fs.readFileSync(STYLE_PROMPT_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

export function recallStyleExamples(query, limit = 5) {
  const pairs = loadStyleExamplesFromDb();
  if (!Array.isArray(pairs) || !pairs.length) return "";
  const q = normalizeQuery(query);
  const qGrams = ngrams(q);
  const qCategory = categorizeQuery(q);
  const scored = [];
  for (const p of pairs) {
    const user = normalizeQuery(p.user || "");
    if (!user) continue;
    let score = 0;
    for (const g of qGrams) if (user.includes(g)) score += 2;
    if (user.includes(q) || q.includes(user)) score += 8;
    if (p.category === qCategory) score += 5;
    if ((p.her || []).length === 1) score += 1.5;
    const totalLen = (p.her || []).join("").length;
    if (totalLen <= 16) score += 2;
    if (totalLen > 60) score -= 4;
    if (score > 2) scored.push({ p, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = diversify(scored.map((x) => x.p), limit, { stickerCap: Math.max(1, Math.ceil((Number(limit) || 5) * 0.25)) });
  if (!picked.length) return "";
  const lines = [
    "# 与当前这句话最相似的真实回复样例",
    "这些样例只用于语言长度、措辞和节奏；不能继承样例当时的关系立场、事实或情绪，当前连续对话和稳定边界优先。",
    "注意: 样例里的表情/语音只是那次真实发生过,不是当前回合必须追加；消息类型仍按【行为频率蒸馏】和当前上下文决定。",
  ];
  for (const p of picked) {
    lines.push(`我: ${p.user}`);
    for (const h of p.her || []) lines.push(`对方: ${h}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

function normalizeQuery(text) {
  return String(text || "")
    .replace(/[ㅤ⠀﻿]+/g, "")
    .replace(/\s+/g, "")
    .trim();
}

function ngrams(text) {
  const clean = normalizeQuery(text);
  const out = new Set();
  if (clean.length <= 1) {
    if (clean) out.add(clean);
    return out;
  }
  for (let n of [2, 3]) {
    for (let i = 0; i <= clean.length - n; i++) out.add(clean.slice(i, i + n));
  }
  return out;
}

function categorizeQuery(t) {
  if (/早|起床|醒|上午|早安/.test(t)) return "早安起床";
  if (/晚安|睡|困|休息|梦/.test(t)) return "睡觉晚安";
  if (/想你|宝宝|宝贝|亲|抱|喜欢|爱|mua|亲亲/.test(t)) return "想念亲密";
  if (/干嘛|干啥|在干|干什么|你在哪|去哪/.test(t)) return "问在干嘛";
  if (/生气|错了|对不起|不理|讨厌|哄|烦|呵呵|\?\?/.test(t)) return "生气闹脾气";
  if (/为什么|怎么|咋|啥|吗|呢|\?|？/.test(t)) return "解释追问";
  if (/^\[.*\]$/.test(t)) return "表情回应";
  return "日常";
}

function diversify(items, limit, { stickerCap = Infinity } = {}) {
  const out = [];
  const seen = new Set();
  let stickerExamples = 0;
  for (const item of items) {
    const key = `${item.user}|${(item.her || []).join("/")}`;
    if (seen.has(key)) continue;
    const hasSticker = (item.her || []).some(isStickerTokenLike);
    if (hasSticker && stickerExamples >= stickerCap) continue;
    seen.add(key);
    out.push(item);
    if (hasSticker) stickerExamples++;
    if (out.length >= limit) break;
  }
  return out;
}

export function loadRecentFeedback(limit = 30) {
  return loadFeedbackRows(limit);
}

export function appendFeedback(entry) {
  appendFeedbackRow({ ...entry, createdAt: new Date().toISOString() });
}

export function buildHabitPrompt() {
  const h = loadHabits();
  const her = h.her || {};
  const top = (her.topShortTexts || []).slice(0, 18).join("、");
  const active = Object.entries(h.activeHours || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 6)
    .map(([hour]) => `${hour}点`)
    .join("、");
  const stickerLabels = summarizeStickerLabels();
  return [
    "# 从完整聊天记录统计出的行为习惯",
    her.textRate != null && Number.isFinite(Number(her.textRate))
      ? `- 消息类型分布:文字 ${pct(her.textRate, 0)},表情包 ${pct(her.stickerRate, 0)},语音 ${pct(her.voiceRate, 0)}。`
      : "- 没有可靠的消息类型分布，保持未知。",
    her.medianTextLen != null && Number.isFinite(Number(her.medianTextLen))
      ? `- 单条文字长度:中位数约 ${Math.round(her.medianTextLen)} 字,平均约 ${Math.round(her.avgTextLen || 0)} 字。`
      : "",
    her.burstAvg != null && Number.isFinite(Number(her.burstAvg))
      ? `- 连发条数:平均 ${fmt(her.burstAvg, 1)} 条,P80 约 ${Math.round(her.burstP80 || 0)} 条；这是分布证据，不是固定条数。`
      : "",
    her.withinBurstGapSeconds?.p50 != null && Number.isFinite(Number(her.withinBurstGapSeconds.p50))
      ? `- 连发间隔:中位约 ${Math.round(her.withinBurstGapSeconds.p50)} 秒,P80 约 ${Math.round(her.withinBurstGapSeconds.p80 || 0)} 秒。`
      : "",
    top ? `- 高频短句/口头禅: ${top}` : "",
    active ? `- 对方常出现的聊天时间段: ${active}` : "",
    stickerLabels ? `- 人物真实发过的表情标签:${stickerLabels}。` : "- 没有可用的人物真实表情资源。",
  ].filter(Boolean).join("\n");
}

export function buildBehaviorFrequencyBrief() {
  const distill = loadBehaviorDistill();
  if (distill?.overall) return renderBehaviorDistillPrompt(distill);
  return buildHabitPrompt();
}

function fmtSec(value) {
  const s = Number(value);
  if (!Number.isFinite(s)) return "?";
  if (s < 60) return `${Math.round(s)}秒`;
  if (s < 3600) return `${(s / 60).toFixed(s < 600 ? 1 : 0)}分钟`;
  return `${(s / 3600).toFixed(1)}小时`;
}

export function buildReplyTimingGuide(now = new Date()) {
  const distill = loadBehaviorDistill();
  const o = distill?.overall;
  if (!o?.delaySeconds) return "";
  const hourKey = String(now.getHours()).padStart(2, "0");
  const hourStat = (distill.byUserHour || []).find((h) => String(h.key) === hourKey);
  const lines = [
    "原始记录统计出的首条回复速度（分布证据，不是本轮规则）：",
    `- 全部样本:中位 ${fmtSec(o.delaySeconds.p50)},P80 ${fmtSec(o.delaySeconds.p80)},P95 ${fmtSec(o.delaySeconds.p95)},回复率 ${Math.round(Number(o.responseRate || 0) * 100)}%`,
  ];
  if (hourStat?.delaySeconds) {
    lines.push(`- 当前小时对应的历史分布:中位 ${fmtSec(hourStat.delaySeconds.p50)},P80 ${fmtSec(hourStat.delaySeconds.p80)},P95 ${fmtSec(hourStat.delaySeconds.p95)}`);
  }
  const cats = (distill.byCategory || []).filter((c) => c?.delaySeconds?.count > 50);
  if (cats.length) {
    lines.push(`- 分心情的真实差异:`);
    for (const c of cats) {
      lines.push(`  ${c.key}:中位 ${fmtSec(c.delaySeconds.p50)},P95 ${fmtSec(c.delaySeconds.p95)}`);
    }
  }
  lines.push("结合当前状态和真实时间自主决定 delaySeconds（单位：秒）；第一条从现在算，后续每条从上一条实际送达后算。");
  return lines.join("\n");
}

export function buildFeedbackPrompt() {
  const rows = loadRecentFeedback(40);
  if (!rows.length) return "";
  const lines = rows.slice(-12).map((r) => {
    const bits = [r.kind, r.detail, r.correctedText ? `建议:${r.correctedText}` : ""].filter(Boolean);
    return `- ${bits.join(" / ")}`;
  });
  return "# 最近用户反馈(下次要修正)\n" + lines.join("\n");
}

function pct(v, fallback) {
  const n = Number.isFinite(Number(v)) ? Number(v) * 100 : fallback;
  return `${Math.max(0, Math.min(100, n)).toFixed(n < 10 ? 1 : 0)}%`;
}

function fmt(v, digits = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : "?";
}

function inferMood(text = "") {
  if (/晚安|睡|困|休息|梦/.test(text)) return "sleep";
  if (/哈哈|笑|救命|好会|笑死|乐|嘿嘿/.test(text)) return "laugh";
  if (/哭|难过|委屈|伤心|嘤|流泪/.test(text)) return "sad";
  if (/气|讨厌|哼|呵呵|烦|滚|不理|\?\?/.test(text)) return "angry";
  if (/想你|亲|抱|宝宝|爱|喜欢|贴|乖/.test(text)) return "cute";
  if (/早|起床|醒/.test(text)) return "morning";
  return "neutral";
}

export function pickSticker(context = "", explicitTag = "", explicitIdentity = "") {
  const chosen = selectStickerFromIndex({
    context,
    label: explicitTag || extractStickerLabel(context),
    stickerId: explicitIdentity,
  });
  if (!chosen) return null;
  return {
    stickerId: chosen.stickerId,
    stickerLabel: chosen.stickerLabel,
    mediaUrl: chosen.mediaUrl,
    mediaSrc: chosen.mediaSrc,
    text: chosen.text,
    token: chosen.token,
    sendStatus: chosen.sendStatus,
    evidence: chosen.evidence,
    meta: {
      ...chosen.meta,
      indexEvidence: chosen.evidence,
    },
  };
}

function summarizeStickerLabels() {
  const summary = summarizeStickerIndex({ labelLimit: 12, examplesPerLabel: 0 });
  if (!summary.total) return "";
  return (summary.labels || [])
    .slice(0, 12)
    .map((item) => `[表情:${item.label}](${item.count})`)
    .join("、");
}

function isStickerTokenLike(text = "") {
  return /^\s*\[(动画表情|表情包|表情:|.+表情).*\]\s*$/.test(String(text || ""));
}

function extractStickerLabel(text = "") {
  return /\[表情:([^\]]+)\]/.exec(String(text))?.[1] || "";
}

export function loadArchive(limit = 80, beforeTime = "") {
  return loadArchiveFromDb(limit, beforeTime);
}
