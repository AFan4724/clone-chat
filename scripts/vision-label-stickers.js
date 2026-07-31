import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import OpenAI from "openai";
import { fileURLToPath } from "node:url";
import { rebuildStickerIndexFromBank } from "../lib/sticker-index.js";
import { resolvePersonaMediaPath } from "../lib/persona-media.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const STICKERS_FILE = path.join(DATA_DIR, "stickers.json");
const VISION_FILE = path.join(DATA_DIR, "sticker-vision-labels.json");

const vision = loadVisionConfig();
const model = vision.model;
const limit = Number(process.env.STICKER_VISION_LIMIT || 0);
const force = process.argv.includes("--force");
const retryErrors = process.argv.includes("--retry-errors");

if (!vision.apiKey) {
  throw new Error(`缺少 ${vision.keyName}，无法逐图视觉识别表情包。`);
}

const stickers = readJson(STICKERS_FILE, []).filter((s) => Number(s.herCount || 0) > 0);
const cache = readJson(VISION_FILE, {
  version: 1,
  model,
  builtAt: new Date().toISOString(),
  items: {},
});
cache.version = 1;
cache.provider = vision.provider;
cache.model = model;
cache.updatedAt = new Date().toISOString();
cache.items ||= {};

const client = new OpenAI({
  apiKey: vision.apiKey,
  baseURL: vision.baseURL || undefined,
});

let done = 0;
let skipped = 0;
let cacheDirty = false;
for (const sticker of stickers) {
  const stickerId = sticker.id || path.basename(sticker.src || "", path.extname(sticker.src || ""));
  if (!stickerId) continue;
  const cached = cache.items[stickerId];

  const file = resolveMedia(sticker.src);
  if (!file || !fs.existsSync(file)) {
    if (!force && cached?.status === "missing_file" && cached.src === sticker.src) {
      skipped++;
      continue;
    }
    cache.items[stickerId] = {
      status: "missing_file",
      provider: vision.provider,
      model,
      stickerId,
      src: sticker.src,
      visualMeaning: "",
      labels: [],
      error: `找不到文件:${sticker.src}`,
      updatedAt: new Date().toISOString(),
    };
    writeCache(cache);
    continue;
  }

  const fingerprint = fileFingerprint(file);
  if (cached && !cached.fingerprint?.md5) {
    cached.fingerprint = fingerprint;
    cacheDirty = true;
  }
  const sameFile = cached?.fingerprint?.md5 === fingerprint.md5;
  if (!force && cached && sameFile) {
    if (cached.status === "ok" || cached.status === "missing_file" || (cached.status === "error" && !retryErrors)) {
      skipped++;
      continue;
    }
  }
  if (limit > 0 && done >= limit) break;

  try {
    const image = imageDataUrl(file);
    const result = await classifyStickerImage({ client, model, image, sticker, stickerId });
    cache.items[stickerId] = {
      ...result,
      status: "ok",
      provider: vision.provider,
      model,
      stickerId,
      src: sticker.src,
      fingerprint,
      updatedAt: new Date().toISOString(),
    };
    done++;
    console.log(`${done}/${stickers.length} ${stickerId} ${result.visualMeaning}`);
  } catch (err) {
    cache.items[stickerId] = {
      status: "error",
      provider: vision.provider,
      model,
      stickerId,
      src: sticker.src,
      fingerprint,
      visualMeaning: "",
      labels: [],
      error: String(err?.message || err).slice(0, 500),
      updatedAt: new Date().toISOString(),
    };
    console.warn(`识别失败 ${stickerId}: ${cache.items[stickerId].error}`);
  }
  writeCache(cache);
}

if (cacheDirty) writeCache(cache);

const index = rebuildStickerIndexFromBank();
console.log(`视觉识别完成/缓存更新:${done} 个，跳过已有缓存:${skipped} 个，本次索引视觉覆盖 ${index.stats.visualIndexed}/${index.stats.total}`);

async function classifyStickerImage({ client, model, image, sticker, stickerId }) {
  const request = {
    model,
    temperature: 0.1,
    max_tokens: 500,
    messages: [
      {
        role: "system",
        content: [
          "你是聊天表情视觉索引员。",
          "只根据图片画面本身判断含义，不要被文件名或聊天上下文带偏。",
          "输出严格 JSON，不要解释。",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              `stickerId:${stickerId}`,
              `导入时上下文标签:${sticker.semantic || "日常"}；这只是参考，视觉判断优先。`,
              "请识别这个聊天表情本身表达的意思。",
              "输出 JSON 字段:",
              "{",
              '  "visualMeaning": "一句中文概括，比如: 奥特曼举枪喊忍术,适合搞怪装狠/中二威胁",',
              '  "visualText": "图片里能看见的文字，没有就空字符串",',
              '  "mood": "从 亲亲/晚安/早安/哈哈/生气/委屈/想你/疑问/害羞/敷衍/吃瓜/日常 中选一个最贴近的",',
              '  "labels": ["2到6个中文标签，必须包含画面实体和语气，比如 猫,撒娇,无语,攻击梗"],',
              '  "usage": "适合什么聊天场景",',
              '  "avoidWhen": "不适合什么场景"',
              "}",
            ].join("\n"),
          },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ],
  };
  if (process.env.STICKER_VISION_RESPONSE_FORMAT !== "0") {
    request.response_format = { type: "json_object" };
  }
  const response = await client.chat.completions.create(request);
  const content = response.choices?.[0]?.message?.content || "{}";
  const parsed = parseJsonObject(content);
  return {
    visualMeaning: String(parsed.visualMeaning || "").trim(),
    visualText: String(parsed.visualText || "").trim(),
    mood: String(parsed.mood || "").trim(),
    labels: Array.isArray(parsed.labels) ? parsed.labels.map((x) => String(x).trim()).filter(Boolean).slice(0, 8) : [],
    usage: String(parsed.usage || "").trim(),
    avoidWhen: String(parsed.avoidWhen || "").trim(),
  };
}

function loadVisionConfig() {
  const provider = (process.env.STICKER_VISION_PROVIDER || (process.env.MIMO_API_KEY ? "mimo" : "openai")).toLowerCase();
  if (provider === "mimo") {
    return {
      provider,
      keyName: "MIMO_API_KEY",
      apiKey: process.env.MIMO_API_KEY || "",
      baseURL: process.env.MIMO_BASE_URL || "https://api.xiaomimimo.com/v1",
      model: process.env.STICKER_VISION_MODEL || process.env.MIMO_MODEL || "mimo-v2.5",
    };
  }
  return {
    provider: "openai",
    keyName: "OPENAI_API_KEY",
    apiKey: process.env.OPENAI_API_KEY || "",
    baseURL: process.env.OPENAI_BASE_URL || "",
    model: process.env.STICKER_VISION_MODEL || process.env.OPENAI_VISION_MODEL || "gpt-4.1-mini",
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

function writeCache(cache) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const body = JSON.stringify(cache, null, 2);
  let lastError = null;
  for (let i = 0; i < 8; i++) {
    const tmp = `${VISION_FILE}.${process.pid}.${Date.now()}.${i}.tmp`;
    try {
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, VISION_FILE);
      return;
    } catch (err) {
      lastError = err;
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      sleepSync(120 * (i + 1));
    }
  }
  throw lastError;
}

function resolveMedia(src = "") {
  return resolvePersonaMediaPath(src);
}

function imageDataUrl(file) {
  const ext = path.extname(file).toLowerCase();
  const mime = ext === ".png" ? "image/png"
    : ext === ".gif" ? "image/gif"
      : ext === ".webp" ? "image/webp"
        : "image/jpeg";
  return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
}

function fileFingerprint(file) {
  const buf = fs.readFileSync(file);
  return {
    md5: crypto.createHash("md5").update(buf).digest("hex"),
    sha1: crypto.createHash("sha1").update(buf).digest("hex"),
    bytes: buf.length,
    mtimeMs: Math.round(fs.statSync(file).mtimeMs),
  };
}

function parseJsonObject(text) {
  const raw = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try {
    return JSON.parse(raw);
  } catch {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first >= 0 && last > first) return JSON.parse(raw.slice(first, last + 1));
    throw new Error(`视觉识别返回不是 JSON:${raw.slice(0, 200)}`);
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
