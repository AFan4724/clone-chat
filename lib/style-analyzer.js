import fs from "node:fs";
import path from "node:path";

const DEFAULT_CATEGORIES = ["日常", "问在干嘛", "想念亲密", "睡觉晚安", "生气闹脾气", "早安起床", "解释追问", "表情回应"];

export function writeStyleAnalysis(records, rootDir, options = {}) {
  const dataDir = path.join(rootDir, "data");
  const personaDir = path.join(rootDir, "persona");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(personaDir, { recursive: true });

  const pairs = buildPairs(records);
  const herMessages = records.filter((r) => r.sender === "her");
  const herText = herMessages.filter((r) => r.type === "text" && cleanText(r.text));
  const textValues = herText.map((r) => cleanText(r.text)).filter(Boolean);
  const lens = textValues.map((t) => countChars(t)).sort((a, b) => a - b);

  const profile = {
    generatedAt: new Date().toISOString(),
    pairCount: pairs.length,
    messageCount: herMessages.length,
    textCount: textValues.length,
    typeCounts: countBy(herMessages.map((r) => r.type || "text")),
    length: {
      avg: average(lens),
      p50: percentile(lens, 0.5),
      p80: percentile(lens, 0.8),
      p95: percentile(lens, 0.95),
    },
    punctuation: punctuationStats(textValues),
    topExactReplies: topExact(textValues, { maxLen: 12, limit: 45 }),
    topEndings: topEndings(textValues),
    topNgrams: topNgrams(textValues, 2, 40),
    categories: categorySummary(pairs),
  };

  const compactPairs = pairs.map((p) => ({
    t: p.t,
    category: p.category,
    user: p.user,
    her: p.her,
    types: p.types,
  }));

  fs.writeFileSync(path.join(dataDir, "style-profile.json"), JSON.stringify(profile, null, 2), "utf8");
  fs.writeFileSync(path.join(dataDir, "style-pairs.json"), JSON.stringify(compactPairs, null, 2), "utf8");
  const prompt = renderStylePrompt(profile, pairs, options);
  fs.writeFileSync(path.join(personaDir, "style.generated.md"), prompt, "utf8");

  return { profile, pairCount: pairs.length, promptPath: path.join(personaDir, "style.generated.md") };
}

export function buildPairs(records) {
  const pairs = [];
  for (let i = 0; i < records.length - 1; i++) {
    const user = records[i];
    if (user.sender !== "me") continue;
    const userText = displayText(user);
    if (!usableUserText(userText)) continue;

    let j = i + 1;
    while (j < records.length && records[j].sender === "me" && (records[j].t || 0) - (user.t || 0) <= 90) j++;
    if (j >= records.length || records[j].sender !== "her") continue;
    const firstDelay = (records[j].t || 0) - (user.t || 0);
    if (firstDelay < 0 || firstDelay > 6 * 3600) continue;

    const her = [];
    const types = [];
    let lastT = records[j].t || 0;
    for (; j < records.length && records[j].sender === "her"; j++) {
      const gap = (records[j].t || 0) - lastT;
      if (her.length && gap > 180) break;
      const t = displayText(records[j]);
      if (t) {
        her.push(t);
        types.push(records[j].type || "text");
      }
      lastT = records[j].t || lastT;
      if (her.length >= 5) break;
    }
    if (!her.length) continue;
    const joined = her.join(" / ");
    if (joined.length > 120) continue;
    pairs.push({
      t: user.time || user.createdAt || "",
      user: userText.slice(0, 80),
      her,
      types,
      delay: firstDelay,
      category: categorize(userText, her.join(" ")),
    });
  }
  return pairs;
}

function renderStylePrompt(profile, pairs, options = {}) {
  const examples = pickBalancedExamples(pairs, 36, options);
  const categoryLines = DEFAULT_CATEGORIES.map((name) => {
    const c = profile.categories[name];
    if (!c) return "";
    const replies = c.topReplies.slice(0, 8).map((x) => x.text).join("、");
    return `- ${name}: 常回 ${replies || "短句/表情"}`;
  }).filter(Boolean);

  const topReplies = profile.topExactReplies.slice(0, 28).map((x) => x.text).join("、");
  const endings = profile.topEndings.slice(0, 16).map((x) => x.text).join("、");
  const ngrams = profile.topNgrams.slice(0, 24).map((x) => x.text).join("、");
  const p = profile.punctuation;
  const typeTotal = Object.values(profile.typeCounts || {}).reduce((a, b) => a + Number(b || 0), 0);
  const textRate = ratio(profile.typeCounts?.text || 0, typeTotal);
  const stickerRate = ratio(profile.typeCounts?.sticker || 0, typeTotal);
  const voiceRate = ratio(profile.typeCounts?.voice || 0, typeTotal);

  return [
    "# 自动生成的人物聊天风格画像",
    "",
    `生成时间: ${profile.generatedAt}`,
    `分析样本: ${profile.messageCount} 条对方消息,${profile.pairCount} 组“我说 -> 对方回”。`,
    "",
    "## 关键结论",
    `- 人物不是助手型人格,不要解释、总结、安慰过度,更不要正式回答问题。`,
    `- 人物的文字非常短:中位 ${Math.round(profile.length.p50)} 字,P80 ${Math.round(profile.length.p80)} 字;超过 ${Math.round(profile.length.p95)} 字就已经偏长。`,
    `- 消息类型频率:文字约 ${(textRate * 100).toFixed(0)}%,表情包约 ${(stickerRate * 100).toFixed(1)}%,语音约 ${(voiceRate * 100).toFixed(1)}%;所以不要把表情或语音当成每轮默认配置。`,
    `- 常见短回复: ${topReplies}`,
    `- 常见收尾/语气: ${endings}`,
    `- 高频口癖片段: ${ngrams}`,
    `- 标点习惯: 问号比例 ${(p.questionRate * 100).toFixed(1)}%,句号比例 ${(p.periodRate * 100).toFixed(1)}%,大多数消息不用完整标点。`,
    "- 不确定时优先遵守上述真实长度与常见短回复，不补出样本里没有的口头禅。",
    "- 亲昵称呼、撒娇、冷淡或反问都只能来自人物自己的样本证据，不能由分析器预设。",
    "- 使用表情时只能采用人物表情索引返回的语义 token，不自行编造标签，也不机械地给每条文字补表情。",
    "",
    "## 场景化习惯",
    ...categoryLines,
    "",
    "## 真实一问一答样例",
    ...examples.map((e) => `我: ${e.user}\n对方: ${e.her.join("\n对方: ")}`),
    "",
    "## 生成时的硬规则",
    "- 先判断这句话在真实样例里像哪类场景,优先模仿相似样例,不要泛泛聊天。",
    "- 样例里的表情密度不代表当前频率;最终是否发 sticker/voice 要优先看行为频率蒸馏和当前上下文。",
    "- 能一句就一句;不要每次拆三条。",
    "- 不要出现: 我理解你、我会陪着你、如果你需要、建议你、可以尝试、我觉得我们可以、作为、首先、其次。",
    "- 不要把用户问题回答得像客服；按真实样例中的互动方式自然回应。",
  ].join("\n");
}

function pickBalancedExamples(pairs, limit, options = {}) {
  const out = [];
  const stickerCap = Number.isFinite(Number(options.stickerExampleCap))
    ? Number(options.stickerExampleCap)
    : Math.max(3, Math.round(limit * 0.12));
  let stickerExamples = 0;
  const byCat = new Map();
  for (const p of pairs) {
    if (!isGoodExample(p)) continue;
    if (!byCat.has(p.category)) byCat.set(p.category, []);
    byCat.get(p.category).push(p);
  }
  for (const cat of DEFAULT_CATEGORIES) {
    const arr = byCat.get(cat) || [];
    arr.sort((a, b) => exampleScore(b) - exampleScore(a));
    for (const p of arr) {
      if (countCategory(out, cat) >= 4) break;
      if (out.includes(p)) continue;
      const hasSticker = hasStickerLike(p);
      if (hasSticker && stickerExamples >= stickerCap) continue;
      out.push(p);
      if (hasSticker) stickerExamples++;
    }
  }
  if (out.length < limit) {
    const rest = pairs.filter(isGoodExample).sort((a, b) => exampleScore(b) - exampleScore(a));
    for (const p of rest) {
      if (out.length >= limit) break;
      if (out.includes(p)) continue;
      const hasSticker = hasStickerLike(p);
      if (hasSticker && stickerExamples >= stickerCap) continue;
      out.push(p);
      if (hasSticker) stickerExamples++;
    }
  }
  return out.slice(0, limit);
}

function isGoodExample(p) {
  if (!p.user || !p.her?.length) return false;
  if (p.user.length > 45) return false;
  const herLen = p.her.join("").length;
  if (herLen > 55) return false;
  return true;
}

function exampleScore(p) {
  let score = 20;
  score -= Math.abs(p.user.length - 8) * 0.25;
  score -= Math.max(0, p.her.join("").length - 18) * 0.2;
  if (p.her.length === 1) score += 3;
  if (p.her.length === 2) score += 2;
  if (p.her.some((x) => /哈哈|嘿嘿|[!?！？]{2,}|~/.test(x))) score += 5;
  const stickerCount = p.her.filter(isStickerLikeText).length;
  if (stickerCount) score -= stickerCount * 2.5;
  if (stickerCount === p.her.length) score -= 4;
  return score;
}

function countCategory(items, category) {
  return items.filter((p) => p.category === category).length;
}

function hasStickerLike(p) {
  return (p.her || []).some(isStickerLikeText);
}

function isStickerLikeText(text = "") {
  return /^\s*\[(动画表情|表情包|表情:|.+表情).*\]\s*$/.test(String(text || ""));
}

function categorySummary(pairs) {
  const out = {};
  for (const cat of DEFAULT_CATEGORIES) out[cat] = { count: 0, topReplies: [] };
  const maps = new Map(DEFAULT_CATEGORIES.map((cat) => [cat, new Map()]));
  for (const p of pairs) {
    const cat = p.category || "日常";
    if (!out[cat]) out[cat] = { count: 0, topReplies: [] };
    out[cat].count++;
    const first = p.her?.[0] || "";
    if (first && first.length <= 12) {
      const map = maps.get(cat) || new Map();
      map.set(first, (map.get(first) || 0) + 1);
      maps.set(cat, map);
    }
  }
  for (const [cat, map] of maps) {
    out[cat].topReplies = [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 16)
      .map(([text, count]) => ({ text, count }));
  }
  return out;
}

function categorize(userText, herText = "") {
  const t = `${userText} ${herText}`;
  if (/早|起床|醒|上午|早安/.test(t)) return "早安起床";
  if (/晚安|睡|困|休息|梦/.test(t)) return "睡觉晚安";
  if (/想你|宝宝|宝贝|亲|抱|喜欢|爱|mua|亲亲/.test(t)) return "想念亲密";
  if (/干嘛|干啥|在干|干什么|你在哪|去哪/.test(userText)) return "问在干嘛";
  if (/生气|错了|对不起|不理|讨厌|哄|烦|呵呵|\?\?/.test(t)) return "生气闹脾气";
  if (/为什么|怎么|咋|啥|吗|呢|\?|？/.test(userText)) return "解释追问";
  if (/^\[.*\]$/.test(userText) || /^\[.*\]$/.test(herText)) return "表情回应";
  return "日常";
}

function topExact(values, { maxLen, limit }) {
  const map = new Map();
  for (const raw of values) {
    const t = cleanText(raw);
    if (!t || t.length > maxLen || isSystemLikeText(t)) continue;
    map.set(t, (map.get(t) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([text, count]) => ({ text, count }));
}

function topEndings(values) {
  const map = new Map();
  for (const raw of values) {
    const t = cleanText(raw);
    if (!t) continue;
    const end = t.slice(-Math.min(3, t.length));
    for (let n = 1; n <= end.length; n++) {
      const x = end.slice(end.length - n);
      if (x && !/^\s+$/.test(x)) map.set(x, (map.get(x) || 0) + (n === 1 ? 1 : 0.45));
    }
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([text, count]) => ({ text, count: Math.round(count) }));
}

function topNgrams(values, n, limit) {
  const map = new Map();
  for (const raw of values) {
    const cleaned = cleanText(raw);
    if (isSystemLikeText(cleaned)) continue;
    const t = cleaned.replace(/\s/g, "");
    if (t.length < n) continue;
    const seen = new Set();
    for (let i = 0; i <= t.length - n; i++) {
      const g = t.slice(i, i + n);
      if (/^[\[\]。，！？!?~～…]+$/.test(g)) continue;
      seen.add(g);
    }
    for (const g of seen) map.set(g, (map.get(g) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([text, count]) => ({ text, count }));
}

function punctuationStats(values) {
  let total = 0, question = 0, period = 0, exclaim = 0, comma = 0, none = 0;
  for (const raw of values) {
    const t = cleanText(raw);
    if (!t) continue;
    total++;
    if (/[?？]/.test(t)) question++;
    if (/[。\.]/.test(t)) period++;
    if (/[!！]/.test(t)) exclaim++;
    if (/[，,]/.test(t)) comma++;
    if (!/[?？。\.!！,，~～…]/.test(t)) none++;
  }
  return {
    total,
    questionRate: ratio(question, total),
    periodRate: ratio(period, total),
    exclaimRate: ratio(exclaim, total),
    commaRate: ratio(comma, total),
    noPunctuationRate: ratio(none, total),
  };
}

function displayText(r) {
  if (!r) return "";
  if (r.type === "voice") return cleanText(r.transcript || r.text || "[语音]");
  if (r.type === "sticker") return r.meta?.stickerToken || r.text || "[动画表情]";
  if (r.type === "image") return r.text || "[图片]";
  if (r.type === "video") return r.text || "[视频]";
  return cleanText(r.text || "");
}

function usableUserText(t) {
  if (!t) return false;
  if (t.length > 120) return false;
  if (isSystemLikeText(t)) return false;
  return true;
}

function isSystemLikeText(t) {
  return /^\[(语音通话|视频通话|通话|系统消息)\]/.test(t) || /你撤回了一条消息|对方撤回了一条消息/.test(t);
}

function cleanText(t) {
  return String(t || "").replace(/[ㅤ⠀﻿]+/g, "").replace(/\s+/g, " ").trim();
}

function countBy(values = []) {
  const out = {};
  for (const value of values) out[value] = (out[value] || 0) + 1;
  return out;
}

function countChars(t) {
  return cleanText(t).replace(/\s/g, "").length;
}

function ratio(a, b) { return b ? a / b : 0; }
function average(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
function percentile(arr, p) {
  if (!arr.length) return 0;
  const i = Math.max(0, Math.min(arr.length - 1, Math.floor((arr.length - 1) * p)));
  return arr[i];
}
