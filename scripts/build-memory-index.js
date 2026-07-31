import "dotenv/config";
import { indexPendingConversationEvents, vectorMemoryStatus } from "../lib/vector-memory.js";

const batchSize = Math.max(1, Math.min(128, Number(process.env.MEMORY_INDEX_BATCH_SIZE || 64)));
let totalIndexed = 0;
let totalSkipped = 0;

console.log("本地记忆索引:", vectorMemoryStatus());
while (true) {
  const result = await indexPendingConversationEvents({ limit: batchSize });
  totalIndexed += result.indexed || 0;
  totalSkipped += result.skipped || 0;
  console.log({
    batchIndexed: result.indexed,
    batchSkipped: result.skipped,
    remaining: result.remaining,
    totalIndexed,
    totalSkipped,
  });
  if (!result.remaining || (!result.indexed && !result.skipped)) break;
}
console.log("本地记忆索引完成:", vectorMemoryStatus());
