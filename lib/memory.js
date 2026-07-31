import { formatRecordTimeForPrompt } from "./time-context.js";
import {
  getConversationEventWindowFromDb,
  searchChatRecordsFromDb,
} from "./runtime-db.js";
import { searchConversationVectors } from "./vector-memory-client.js";

export async function recall(query, topK = 3) {
  const text = String(query || "").trim();
  if (!text) return "";
  const limit = Math.max(1, Math.min(6, Number(topK) || 3));
  const lexical = searchChatRecordsFromDb({ query: text, limit: limit * 4 });
  let semantic = [];
  try {
    semantic = await searchConversationVectors(text, { limit: limit * 4 });
  } catch {
    // 首次模型下载、离线或本机扩展异常时，FTS5 仍然可用，不让检索故障影响回复流程。
  }
  const ranked = rerankHybrid(lexical, semantic);
  if (!ranked.length) return "";

  const used = new Set();
  const chunks = [];
  for (const result of ranked) {
    if (chunks.length >= limit || used.has(result.eventId)) continue;
    const window = getConversationEventWindowFromDb({
      eventId: result.eventId,
      index: result.index,
      before: 4,
      after: 4,
    });
    const fresh = window.filter((event) => !used.has(event.eventId));
    if (!fresh.length) continue;
    for (const event of fresh) used.add(event.eventId);
    chunks.push(fresh.map(formatEventLine).join("\n"));
  }
  if (!chunks.length) return "";
  return chunks.map((chunk, index) => `【记忆片段 ${index + 1}】\n${chunk}`).join("\n\n");
}

function rerankHybrid(lexical, semantic) {
  const byId = new Map();
  lexical.forEach((item, index) => {
    if (!item.eventId) return;
    byId.set(item.eventId, {
      ...item,
      score: 1 / (20 + index),
      lexicalRank: index + 1,
    });
  });
  semantic.forEach((item, index) => {
    if (!item.eventId) return;
    const current = byId.get(item.eventId) || { ...item, score: 0 };
    current.score += 1 / (20 + index);
    current.semanticRank = index + 1;
    byId.set(item.eventId, current);
  });
  return [...byId.values()]
    .sort((a, b) => b.score - a.score || new Date(b.time || 0) - new Date(a.time || 0));
}

function formatEventLine(event) {
  const who = event.role === "user" || event.sender === "me" ? "用户" : "人物";
  const source = event.sourceKind === "runtime" ? "新对话" : "原始记录";
  return `[${formatRecordTimeForPrompt(event)} | ${source} | ${event.eventId}] ${who}: ${event.text}`;
}
