import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeBehaviorDistill } from "../lib/behavior-distiller.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const richPath = process.argv[2] || path.join(ROOT, "data", "history.rich.jsonl");
if (!fs.existsSync(richPath)) {
  console.error(`没找到 ${richPath}，请先通过任一聊天导入适配器生成标准历史记录`);
  process.exit(1);
}

const records = fs.readFileSync(richPath, "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const result = writeBehaviorDistill(records, ROOT);
console.log(`已蒸馏行为频率: ${result.distill.source.replyTurns} 个回合`);
console.log(`写入: ${result.path}`);
