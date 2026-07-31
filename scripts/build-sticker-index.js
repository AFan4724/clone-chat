import "dotenv/config";
import { rebuildStickerIndexFromBank } from "../lib/sticker-index.js";

const index = rebuildStickerIndexFromBank();

console.log(`已重建 data/sticker-index.json`);
console.log(`表情资源: ${index.items.length} 个`);
console.log(`标签数量: ${Object.keys(index.byLabel || {}).length} 个`);
console.log(`策略: her_only + exactFinalSticker + noRandomRemapAfterToolPick`);
