import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  loadStickerBankFromDb,
  loadStickerIndexFromDb,
} from "./runtime-db.js";
import { personaMediaUrl, resolvePersonaMediaPath } from "./persona-media.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const STICKERS_FILE = path.join(DATA_DIR, "stickers.json");
const STICKER_INDEX_FILE = path.join(DATA_DIR, "sticker-index.json");
const STICKER_VISION_FILE = path.join(DATA_DIR, "sticker-vision-labels.json");
const BROAD_LABELS = new Set(["日常", "动画表情", "表情包", "neutral"]);

let indexCache = null;

export function loadStickerIndex() {
  if (indexCache) return indexCache;
  const stored = loadStickerIndexFromDb();
  if (stored?.items?.length) {
    indexCache = normalizeIndex(stored);
    return indexCache;
  }
  const bank = loadStickerBankFromDb();
  if (bank?.length) {
    indexCache = buildStickerIndex(bank);
    return indexCache;
  }
  const fileIndex = readJson(STICKER_INDEX_FILE, null);
  if (fileIndex?.items?.length) {
    indexCache = normalizeIndex(fileIndex);
    return indexCache;
  }
  const fileBank = readJson(STICKERS_FILE, []);
  indexCache = buildStickerIndex(Array.isArray(fileBank) ? fileBank : fileBank.items || []);
  return indexCache;
}

export function rebuildStickerIndexFromBank() {
  const bank = readJson(STICKERS_FILE, []);
  return writeStickerIndex(Array.isArray(bank) ? bank : bank.items || []);
}

export function writeStickerIndex(stickers = []) {
  const index = buildStickerIndex(stickers);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STICKER_INDEX_FILE, JSON.stringify(stripRuntimeSets(index), null, 2), "utf8");
  indexCache = normalizeIndex(index);
  return indexCache;
}

export function buildStickerIndex(stickers = []) {
  const visualLabels = loadVisionLabels();
  const items = [];
  for (const raw of stickers) {
    if (!raw || Number(raw.herCount || 0) <= 0) continue;
    const stickerId = String(raw.id || path.basename(raw.src || raw.filename || "", path.extname(raw.src || raw.filename || ""))).trim();
    if (!stickerId) continue;
    const label = normalizeStickerLabel(raw.semantic || raw.label || "日常") || "日常";
    const contexts = Array.isArray(raw.contexts) ? raw.contexts.filter(Boolean).slice(0, 32) : [];
    const visual = visualLabels.items?.[stickerId] || raw.visual || {
      status: "not_indexed",
      note: "还没有逐图视觉识别结果。运行 npm run build:sticker-vision 后会补齐每张表情的画面含义。",
    };
    const visualText = [
      visual.visualMeaning,
      visual.visualText,
      visual.usage,
      visual.mood,
      ...(visual.labels || []),
    ].filter(Boolean).join(" ");
    const visualAvoidKeywords = extractKeywords(visual.avoidWhen || "");
    const labels = unique([
      label,
      ...(raw.tags || []).map(normalizeStickerLabel),
      ...(visual.labels || []).map(normalizeStickerLabel),
      normalizeStickerLabel(visual.mood || ""),
      ...contexts.flatMap(inferLabelsFromText),
    ].filter(Boolean));
    const keywords = unique([
      ...labels,
      ...extractKeywords(`${label} ${raw.alt || ""} ${visualText}`),
      ...contexts.flatMap(extractKeywords),
    ]);
    const searchText = `${labels.join(" ")} ${keywords.join(" ")} ${visualText} ${contexts.join(" ")}`.trim();
    items.push({
      stickerId,
      owner: "her",
      filename: raw.filename || path.basename(raw.src || ""),
      src: raw.src || "",
      url: raw.url || personaMediaUrl(raw.src || ""),
      alt: raw.alt || "动画表情",
      label,
      token: raw.token || `[表情:${label}]`,
      labels,
      tags: raw.tags || [],
      herCount: Number(raw.herCount || raw.count || 0),
      firstTime: raw.firstTime || "",
      lastTime: raw.lastTime || "",
      contexts,
      keywords,
      visualAvoidKeywords,
      searchText,
      visual,
      fingerprint: buildFingerprint(raw),
    });
  }

  const byLabel = {};
  const inverted = {};
  for (const item of items) {
    for (const label of item.labels.length ? item.labels : [item.label]) {
      if (!byLabel[label]) byLabel[label] = [];
      byLabel[label].push(item.stickerId);
    }
    for (const keyword of item.keywords) {
      if (!inverted[keyword]) inverted[keyword] = [];
      inverted[keyword].push(item.stickerId);
    }
  }
  for (const ids of Object.values(byLabel)) sortIdsByUsage(ids, items);
  for (const ids of Object.values(inverted)) sortIdsByUsage(ids, items);

  return normalizeIndex({
    version: 1,
    builtAt: new Date().toISOString(),
    source: "data/stickers.json",
    policy: {
      owner: "her_only",
      exactFinalSticker: true,
      noRandomRemapAfterToolPick: true,
    },
    stats: {
      total: items.length,
      visualIndexed: items.filter((item) => item.visual?.status === "ok").length,
      labelCounts: Object.fromEntries(
        Object.entries(byLabel)
          .map(([label, ids]) => [label, ids.length])
          .sort((a, b) => b[1] - a[1]),
      ),
    },
    items: items.sort((a, b) => b.herCount - a.herCount || a.stickerId.localeCompare(b.stickerId)),
    byLabel,
    inverted,
  });
}

export function summarizeStickerIndex({ labelLimit = 20, examplesPerLabel = 3 } = {}) {
  const index = loadStickerIndex();
  const labels = Object.entries(index.byLabel || {})
    .map(([label, ids]) => {
      const items = ids.map((id) => index.byId.get(id)).filter(Boolean);
      const count = items.reduce((sum, item) => sum + Number(item.herCount || 0), 0);
      return {
        label,
        count,
        stickers: items.slice(0, examplesPerLabel).map((item) => ({
          stickerId: item.stickerId,
          token: item.token,
          herCount: item.herCount,
          keywords: item.keywords.slice(0, 10),
          sampleContexts: item.contexts.slice(0, 2),
        })),
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, labelLimit);
  return {
    total: index.items.length,
    visualIndexed: index.stats?.visualIndexed || 0,
    policy: index.policy,
    labels,
  };
}

export function findStickerInIndex(identity = "") {
  const id = String(identity || "").trim();
  if (!id) return null;
  const index = loadStickerIndex();
  return index.byId.get(id)
    || index.bySrc.get(id)
    || index.byUrl.get(id)
    || index.byFilename.get(path.basename(id))
    || null;
}

export function selectStickerFromIndex({ context = "", label = "", stickerId = "" } = {}) {
  const index = loadStickerIndex();
  const exact = findStickerInIndex(stickerId);
  if (exact) return formatSelection(exact, { exact: true, score: 999, reasons: ["exact_stickerId_from_agent_tool"] });

  const requestedLabel = normalizeStickerLabel(label || extractStickerLabel(context));
  const inferredLabels = requestedLabel ? [requestedLabel] : inferLabelsFromText(context);
  const queryKeywords = extractKeywords(`${context} ${requestedLabel}`).filter((keyword) => !BROAD_LABELS.has(keyword));
  const scored = [];

  for (const item of index.items) {
    const itemKeywordSet = item.keywordSet || new Set(item.keywords || []);
    const itemAvoidKeywordSet = item.avoidKeywordSet || new Set(item.visualAvoidKeywords || []);
    const itemLabelSet = item.labelSet || new Set(item.labels || [item.label]);
    let score = Math.min(2.5, Math.log(Number(item.herCount || 1) + 1) * 0.35);
    const reasons = [];

    if (requestedLabel) {
      if (item.label === requestedLabel) {
        score += BROAD_LABELS.has(requestedLabel) ? 7 : 9;
        reasons.push(`label:${requestedLabel}`);
      } else if (!BROAD_LABELS.has(requestedLabel) && itemLabelSet.has(requestedLabel)) {
        score += BROAD_LABELS.has(requestedLabel) ? 1.5 : 5;
        reasons.push(`related_label:${requestedLabel}`);
      } else {
        score -= BROAD_LABELS.has(requestedLabel) ? 6 : 4;
      }
    } else {
      for (const inferred of inferredLabels) {
        if (itemLabelSet.has(inferred)) {
          score += BROAD_LABELS.has(inferred) ? 1 : 3;
          reasons.push(`inferred:${inferred}`);
        }
      }
    }

    let overlap = 0;
    for (const keyword of queryKeywords) {
      if (itemAvoidKeywordSet.has(keyword)) {
        score -= keyword.length >= 3 ? 5 : 2.5;
        if (reasons.length < 8) reasons.push(`avoid:${keyword}`);
        continue;
      }
      if (itemKeywordSet.has(keyword) || item.searchText.includes(keyword)) {
        overlap++;
        score += keyword.length >= 3 ? 3 : 1.6;
        if (reasons.length < 8) reasons.push(`kw:${keyword}`);
      }
    }

    if (context && requestedLabel && BROAD_LABELS.has(requestedLabel) && overlap === 0) score -= 8;
    if (context && !requestedLabel && overlap === 0) score -= 3;
    score += deterministicNoise(`${context}|${requestedLabel}|${item.stickerId}`) * 0.05;

    scored.push({ item, score, overlap, reasons });
  }

  scored.sort((a, b) => b.score - a.score || b.overlap - a.overlap || b.item.herCount - a.item.herCount);
  const best = scored[0];
  if (!best || best.score < -2) return null;
  return formatSelection(best.item, {
    exact: false,
    score: Number(best.score.toFixed(3)),
    reasons: best.reasons,
    candidates: scored.slice(0, 5).map((x) => ({
      stickerId: x.item.stickerId,
      label: x.item.label,
      token: x.item.token,
      score: Number(x.score.toFixed(3)),
      reasons: x.reasons,
      sampleContexts: x.item.contexts.slice(0, 2),
    })),
  });
}

function normalizeIndex(index) {
  const byId = new Map();
  const bySrc = new Map();
  const byUrl = new Map();
  const byFilename = new Map();
  const items = (index.items || []).map((item) => {
    const labels = unique([item.label, ...(item.labels || [])].filter(Boolean));
    const keywords = unique(item.keywords || extractKeywords(`${labels.join(" ")} ${(item.contexts || []).join(" ")}`));
    const next = {
      ...item,
      label: normalizeStickerLabel(item.label || labels[0] || "日常") || "日常",
      labels,
      keywords,
      keywordSet: new Set(keywords),
      avoidKeywordSet: new Set(Array.isArray(item.visualAvoidKeywords) ? item.visualAvoidKeywords : []),
      labelSet: new Set(labels),
      owner: "her",
    };
    byId.set(next.stickerId, next);
    if (next.src) bySrc.set(next.src, next);
    if (next.url) byUrl.set(next.url, next);
    if (next.filename) byFilename.set(next.filename, next);
    return next;
  });
  return { ...index, items, byId, bySrc, byUrl, byFilename };
}

function stripRuntimeSets(index) {
  const {
    byId: _byId,
    bySrc: _bySrc,
    byUrl: _byUrl,
    byFilename: _byFilename,
    ...plainIndex
  } = index;
  return {
    ...plainIndex,
    items: (index.items || []).map((item) => {
      const { keywordSet: _keywordSet, labelSet: _labelSet, ...plain } = item;
      return plain;
    }),
  };
}

function formatSelection(item, extra = {}) {
  return {
    stickerId: item.stickerId,
    stickerLabel: item.label,
    mediaUrl: item.url,
    mediaSrc: item.src,
    text: item.token || `[表情:${item.label || "日常"}]`,
    token: item.token || `[表情:${item.label || "日常"}]`,
    sendStatus: "sending",
    owner: "her",
    evidence: {
      exact: Boolean(extra.exact),
      score: extra.score,
      reasons: extra.reasons || [],
      sampleContexts: (item.contexts || []).slice(0, 3),
      candidates: extra.candidates || undefined,
    },
    meta: {
      stickerId: item.stickerId,
      semantic: item.label,
      token: item.token || `[表情:${item.label || "日常"}]`,
      tags: item.tags || [],
      labels: item.labels || [item.label],
      keywords: (item.keywords || []).slice(0, 16),
      contexts: (item.contexts || []).slice(0, 3),
    },
  };
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function loadVisionLabels() {
  const data = readJson(STICKER_VISION_FILE, { items: {} });
  if (data?.items && typeof data.items === "object") return data;
  return { items: {} };
}

function buildFingerprint(raw) {
  const mediaPath = resolveMediaPath(raw.src || "");
  const base = {
    src: raw.src || "",
    filename: raw.filename || path.basename(raw.src || ""),
  };
  try {
    if (mediaPath && fs.existsSync(mediaPath)) {
      const buf = fs.readFileSync(mediaPath);
      return {
        ...base,
        md5: crypto.createHash("md5").update(buf).digest("hex"),
        sha1: crypto.createHash("sha1").update(buf).digest("hex"),
        bytes: buf.length,
      };
    }
  } catch {}
  return base;
}

function resolveMediaPath(src) {
  return resolvePersonaMediaPath(src);
}

function sortIdsByUsage(ids, items) {
  const usage = new Map(items.map((item) => [item.stickerId, item.herCount || 0]));
  ids.sort((a, b) => (usage.get(b) || 0) - (usage.get(a) || 0) || a.localeCompare(b));
}

function extractStickerLabel(text = "") {
  return /\[表情:([^\]]+)\]/.exec(String(text))?.[1] || "";
}

export function normalizeStickerLabel(label = "") {
  const t = String(label || "").replace(/^表情:/, "").trim();
  if (!t) return "";
  const aliases = {
    laugh: "哈哈",
    cute: "想你",
    sleep: "晚安",
    angry: "生气",
    sad: "委屈",
    morning: "早安",
    neutral: "日常",
    sticker: "日常",
    表情包: "日常",
    动画表情: "日常",
  };
  return aliases[t] || t;
}

function inferLabelsFromText(text = "") {
  const t = String(text || "");
  const rules = [
    ["亲亲", /亲亲|亲|mua|亲你|啵|吻/],
    ["晚安", /晚安|睡觉|睡了|困|休息|梦/],
    ["早安", /早|起床|醒了|刚醒|早安/],
    ["哈哈", /哈哈|笑死|笑|救命|乐|好好笑|好玩/],
    ["生气", /生气|讨厌|不理|哼|呵呵|烦|滚|你走|讨厌你/],
    ["委屈", /委屈|哭|呜呜|难过|伤心|流泪|嘤|可怜/],
    ["想你", /想你|想我|喜欢|爱你|宝宝|抱抱|贴贴|喵/],
    ["疑问", /为什么|什么|啥|咋|干嘛|干啥|在干嘛|\?|？/],
    ["害羞", /羞|不好意思|脸红|亲密/],
    ["敷衍", /好吧|哦哦|嗯嗯|行吧|算了|不知道|随便|没干嘛/],
    ["吃瓜", /瓜|看看|围观|真的假的|是吗/],
  ];
  const out = [];
  for (const [label, re] of rules) if (re.test(t)) out.push(label);
  if (!out.length) out.push("日常");
  return unique(out);
}

function extractKeywords(text = "") {
  const clean = String(text || "")
    .replace(/[^\p{L}\p{N}？?]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const out = new Set();
  for (const label of inferLabelsFromText(clean)) out.add(label);
  const phrases = [
    "在干嘛", "没干嘛", "干嘛", "亲亲", "晚安", "早安", "想你", "宝宝",
    "哈哈", "笑死", "生气", "委屈", "不理", "睡觉", "起床", "喵",
  ];
  for (const phrase of phrases) if (clean.includes(phrase)) out.add(phrase);
  const compact = clean.replace(/\s/g, "");
  for (let n of [2, 3, 4]) {
    for (let i = 0; i <= compact.length - n; i++) {
      const gram = compact.slice(i, i + n);
      if (!isWeakGram(gram)) out.add(gram);
    }
  }
  return [...out].slice(0, 160);
}

function isWeakGram(gram) {
  return /[我你她]/.test(gram) || /^(的|了|吗|呢|啊|吧|哦|嗯|呀|哈|不|没|有)+$/.test(gram);
}

function unique(arr) {
  return [...new Set(arr.filter(Boolean))];
}

function deterministicNoise(text) {
  const hex = crypto.createHash("sha1").update(String(text)).digest("hex").slice(0, 8);
  return Number.parseInt(hex, 16) / 0xffffffff;
}
