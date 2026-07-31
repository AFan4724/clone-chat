import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeBehaviorDistill } from "../../../lib/behavior-distiller.js";
import { writeStickerIndex } from "../../../lib/sticker-index.js";
import { writeStyleAnalysis } from "../../../lib/style-analyzer.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DATA_DIR = path.join(ROOT, "data");
const MEDIA_DIR = path.join(ROOT, "persona", "media");
const ALLOWED_ROLES = new Set(["user", "persona", "system"]);
const ALLOWED_TYPES = new Set(["text", "sticker", "image", "voice", "video", "system"]);
const args = parseArgs(process.argv.slice(2));

if (!args.input) fail('用法: npm run import:chat -- "E:\\path\\normalized.jsonl" [apply] [media-root=E:\\path]');

const inputFile = path.resolve(args.input);
if (!fs.existsSync(inputFile) || !fs.statSync(inputFile).isFile()) fail(`输入文件不存在: ${inputFile}`);
const mediaRoot = path.resolve(args.mediaRoot || path.dirname(inputFile));
if (!fs.existsSync(mediaRoot) || !fs.statSync(mediaRoot).isDirectory()) fail(`媒体根目录不存在: ${mediaRoot}`);

const sourceRows = readJsonl(inputFile);
if (!sourceRows.length) fail("标准事件文件为空");

const importedMedia = new Map();
const seenIds = new Set();
const stats = {
  input: inputFile,
  mediaRoot,
  apply: args.apply,
  events: 0,
  roles: {},
  types: {},
  mediaReferences: 0,
  mediaCopied: 0,
  mediaMissing: 0,
  generatedIds: 0,
};

const records = sourceRows.map((row, index) => normalizeEvent(row, index))
  .sort((a, b) => (a.t - b.t) || (a.index - b.index))
  .map((row, index) => ({ ...row, index: index + 1 }));
stats.events = records.length;

for (const record of records) {
  stats.roles[record.role] = (stats.roles[record.role] || 0) + 1;
  stats.types[record.type] = (stats.types[record.type] || 0) + 1;
}

const report = {
  ...stats,
  firstAt: records[0]?.createdAt || null,
  lastAt: records.at(-1)?.createdAt || null,
};
console.log(JSON.stringify(report, null, 2));

if (!args.apply) {
  console.log("仅完成校验预览；确认角色、时间和数量后追加 --apply 写入。");
  process.exit(0);
}

const backupDir = backupCurrentPrivateData();
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });
for (const media of importedMedia.values()) {
  if (!media.missing && !fs.existsSync(media.targetPath)) fs.copyFileSync(media.sourcePath, media.targetPath);
}

writeJsonlAtomic(path.join(DATA_DIR, "history.rich.jsonl"), records);
writeJsonlAtomic(path.join(DATA_DIR, "history.jsonl"), records.map(toSlimRecord));
const stickers = buildStickerBank(records);
writeJsonAtomic(path.join(DATA_DIR, "stickers.json"), stickers);
writeStickerIndex(stickers);
writeJsonAtomic(path.join(DATA_DIR, "habits.json"), buildHabits(records));
writeStyleAnalysis(records, ROOT);
writeBehaviorDistill(records, ROOT);

console.log(`导入完成；备份目录: ${backupDir || "无旧数据，无需备份"}`);
console.log("服务下次启动时会把标准历史同步到当前 PERSONA_ID。");

function normalizeEvent(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`第 ${index + 1} 行不是 JSON 对象`);
  const role = String(raw.role || "").trim().toLowerCase();
  const type = String(raw.type || "").trim().toLowerCase();
  if (!ALLOWED_ROLES.has(role)) fail(`第 ${index + 1} 行 role 无效: ${raw.role}`);
  if (!ALLOWED_TYPES.has(type)) fail(`第 ${index + 1} 行 type 无效: ${raw.type}`);

  const occurredAt = normalizeTime(raw.occurredAt, index);
  const text = String(raw.text || "");
  const transcript = String(raw.transcript || "");
  if (type === "text" && !text.trim()) fail(`第 ${index + 1} 行文字消息缺少 text`);
  if (type === "system" && !text.trim()) fail(`第 ${index + 1} 行系统事件缺少 text`);

  const media = importMedia(raw.mediaPath, index, "mediaPath");
  const avatar = importMedia(raw.avatarPath, index, "avatarPath");
  const sourceRef = plainObject(raw.sourceRef) ? raw.sourceRef : {};
  let id = String(raw.id || "").trim();
  if (!id) {
    id = `import_${hashText(JSON.stringify([occurredAt, role, type, text, transcript, raw.mediaPath || "", sourceRef])).slice(0, 32)}`;
    stats.generatedIds++;
  }
  if (seenIds.has(id)) fail(`重复消息 id: ${id}`);
  seenIds.add(id);

  const t = Math.floor(new Date(occurredAt).getTime() / 1000);
  return {
    id,
    index: index + 1,
    t,
    time: occurredAt,
    createdAt: occurredAt,
    role,
    sender: role === "user" ? "me" : role === "persona" ? "her" : "system",
    senderName: "",
    avatarSrc: avatar.src,
    avatarUrl: avatar.url,
    type,
    text,
    transcript,
    mediaSrc: media.src,
    mediaUrl: media.url,
    duration: nonNegativeNumber(raw.durationSeconds),
    source: "archive",
    meta: {
      sourceRef,
      stickerLabel: String(raw.stickerLabel || "").trim(),
      originalAvatarPath: String(raw.avatarPath || ""),
      originalMediaPath: String(raw.mediaPath || ""),
      avatarMissing: avatar.missing,
      mediaMissing: media.missing,
    },
  };
}

function importMedia(value, index, field) {
  const original = String(value || "").trim();
  if (!original) return { src: "", url: "", missing: false };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(original)) fail(`第 ${index + 1} 行 ${field} 不允许远程 URL`);
  const sourcePath = path.resolve(mediaRoot, original);
  if (!withinRoot(sourcePath, mediaRoot)) fail(`第 ${index + 1} 行 ${field} 超出媒体根目录`);
  stats.mediaReferences++;
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    stats.mediaMissing++;
    return { src: "", url: "", missing: true };
  }
  if (importedMedia.has(sourcePath)) return importedMedia.get(sourcePath);
  const bytes = fs.readFileSync(sourcePath);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  const rawExt = path.extname(sourcePath).toLowerCase();
  const ext = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : ".bin";
  const filename = `${digest}${ext}`;
  const result = {
    src: `media/${filename}`,
    url: `/persona-media/${filename}`,
    missing: false,
    sourcePath,
    targetPath: path.join(MEDIA_DIR, filename),
  };
  importedMedia.set(sourcePath, result);
  stats.mediaCopied++;
  return result;
}

function buildStickerBank(records) {
  const byMedia = new Map();
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.role !== "persona" || record.type !== "sticker" || !record.mediaSrc) continue;
    const id = path.basename(record.mediaSrc, path.extname(record.mediaSrc));
    const label = record.meta?.stickerLabel || "未标注";
    const current = byMedia.get(record.mediaSrc) || {
      id,
      filename: path.basename(record.mediaSrc),
      src: record.mediaSrc,
      url: record.mediaUrl,
      alt: "表情",
      semantic: label,
      token: `[表情:${label}]`,
      count: 0,
      herCount: 0,
      meCount: 0,
      firstTime: record.time,
      lastTime: record.time,
      contexts: [],
      tags: [],
    };
    current.count++;
    current.herCount++;
    current.lastTime = record.time;
    if (current.contexts.length < 12) {
      const context = collectContext(records, index);
      if (context) current.contexts.push(context);
    }
    byMedia.set(record.mediaSrc, current);
  }
  return [...byMedia.values()].sort((a, b) => b.herCount - a.herCount);
}

function collectContext(records, anchor) {
  return records.slice(Math.max(0, anchor - 3), anchor + 4)
    .filter((_, offset) => Math.max(0, anchor - 3) + offset !== anchor)
    .filter((record) => record.type === "text" || record.type === "voice")
    .map((record) => `${record.role}:${String(record.transcript || record.text || "").replace(/\s+/g, " ").trim()}`)
    .filter((text) => !text.endsWith(":"))
    .join(" | ")
    .slice(0, 240);
}

function buildHabits(records) {
  const persona = records.filter((record) => record.role === "persona");
  const user = records.filter((record) => record.role === "user");
  const typeCounts = countBy(persona, (record) => record.type);
  const textLengths = persona
    .filter((record) => record.type === "text" && record.text.trim())
    .map((record) => [...record.text.replace(/\s/g, "")].length)
    .sort((a, b) => a - b);
  return {
    importedAt: new Date().toISOString(),
    totals: { her: persona.length, me: user.length, all: records.length },
    her: {
      textRate: ratio(typeCounts.text || 0, persona.length),
      stickerRate: ratio(typeCounts.sticker || 0, persona.length),
      imageRate: ratio(typeCounts.image || 0, persona.length),
      voiceRate: ratio(typeCounts.voice || 0, persona.length),
      typeCounts,
      avgTextLen: average(textLengths),
      medianTextLen: percentile(textLengths, 0.5),
      p80TextLen: percentile(textLengths, 0.8),
      topShortTexts: topShortTexts(persona),
    },
    responseDelaySeconds: responseDelays(records),
    activeHours: countBy(persona, (record) => String(new Date(record.createdAt).getHours()).padStart(2, "0")),
  };
}

function responseDelays(records) {
  const values = [];
  for (let index = 0; index < records.length - 1; index++) {
    if (records[index].role !== "user" || records[index + 1].role !== "persona") continue;
    const delay = records[index + 1].t - records[index].t;
    if (delay >= 0 && delay <= 21_600) values.push(delay);
  }
  values.sort((a, b) => a - b);
  return {
    count: values.length,
    avg: average(values),
    p50: percentile(values, 0.5),
    p80: percentile(values, 0.8),
    p95: percentile(values, 0.95),
  };
}

function topShortTexts(records) {
  const counts = new Map();
  for (const record of records) {
    if (record.type !== "text") continue;
    const text = record.text.trim();
    if (!text || [...text].length > 14) continue;
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([text, count]) => `${text}(${count})`);
}

function toSlimRecord(record) {
  return {
    time: record.time,
    role: record.role,
    sender: record.sender,
    type: record.type,
    text: record.type === "voice" ? record.transcript || record.text : record.text,
  };
}

function backupCurrentPrivateData() {
  const names = [
    "chat-runtime.db",
    "history.rich.jsonl",
    "history.jsonl",
    "stickers.json",
    "sticker-index.json",
    "habits.json",
    "style-pairs.json",
    "behavior-distill.json",
  ];
  const existing = names.filter((name) => fs.existsSync(path.join(DATA_DIR, name)));
  if (!existing.length) return "";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(DATA_DIR, "import-backups", stamp);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const name of existing) fs.copyFileSync(path.join(DATA_DIR, name), path.join(backupDir, name));
  return backupDir;
}

function writeJsonlAtomic(file, rows) {
  writeTextAtomic(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function writeJsonAtomic(file, value) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, "utf8");
  fs.renameSync(temp, file);
}

function readJsonl(file) {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        fail(`第 ${index + 1} 行 JSON 无效: ${error.message}`);
      }
    });
}

function normalizeTime(value, index) {
  const text = String(value || "").trim();
  if (!text || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) {
    fail(`第 ${index + 1} 行 occurredAt 必须是含时区的 ISO 8601 时间`);
  }
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) fail(`第 ${index + 1} 行 occurredAt 无效: ${text}`);
  return date.toISOString();
}

function withinRoot(target, root) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function parseArgs(values) {
  const out = { input: "", mediaRoot: "", apply: false };
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (value === "--input") out.input = values[++index] || "";
    else if (value === "--media-root") out.mediaRoot = values[++index] || "";
    else if (value === "--apply") out.apply = true;
    else if (value.toLowerCase() === "apply") out.apply = true;
    else if (value.toLowerCase().startsWith("media-root=")) out.mediaRoot = value.slice("media-root=".length);
    else if (!value.startsWith("-") && !out.input) out.input = value;
    else fail(`未知参数: ${value}`);
  }
  return out;
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function hashText(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function countBy(rows, selector) {
  const out = {};
  for (const row of rows) {
    const key = selector(row);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function ratio(value, total) {
  return total ? value / total : 0;
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function percentile(values, ratioValue) {
  if (!values.length) return 0;
  const index = Math.max(0, Math.min(values.length - 1, Math.floor((values.length - 1) * ratioValue)));
  return values[index];
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
