// DeepSeek 调用（OpenAI 兼容接口）。更换服务时只需调整 BASE_URL / MODEL。
const BASE_URL = "https://api.deepseek.com/chat/completions";

/**
 * 发送一轮对话，返回拆分后的短消息数组。
 * @param {string} system 拼好的 system prompt(人设 + few-shot + 记忆)
 * @param {Array<{role: "user"|"assistant", content: string}>} history 对话历史
 * @returns {Promise<string[]>}
 */
export async function chatReply(system, history) {
  return callChat(system, history, {
    // 闲聊场景使用较高 temperature，保留自然的表达变化。
    temperature: 1.25,
    max_tokens: 700,
  });
}


/**
 * 按人物风格画像重写模型草稿。
 * 重写失败时由上层回退到原草稿。
 */
export async function rewriteReply(system, userText, draftMessages, targetCount = 1) {
  if (process.env.STYLE_REWRITE === "0") return draftMessages;
  const draft = (draftMessages || []).join("\n---\n").trim();
  if (!draft) return draftMessages;
  const countRule = Number(targetCount) <= 1
    ? "最终只能输出 1 条聊天消息，不要使用 ---。"
    : `最终输出 ${targetCount} 条聊天消息，用 --- 分隔。`;
  const rewriteSystem = `${system}\n\n# 最终风格改写任务\n你现在不是继续聊天,而是把草稿改写成符合人物习惯的聊天消息。\n${countRule}\n只保留最终要发出的内容,不要解释,不要说“改写后”。\n必须更短、更口语、更像真实聊天记录;删除所有助手腔、安慰腔、总结腔。\n如果草稿不像人物,可以完全重写成更自然的短反应。\n但要先理解“我刚发”的原话: 如果原话是在问具体事情,不要改成空洞敷衍；如果原话明确是在要语音,你自己判断是否保留/改成 [语音] 开头。\n不要靠固定关键词套规则,按上下文和草稿内容判断。`;
  const user = [
    `我刚发: ${userText}`,
    "草稿回复:",
    draft,
    "",
    "请输出最终聊天消息:"
  ].join("\n");
  return callChat(rewriteSystem, [{ role: "user", content: user }], {
    temperature: 0.95,
    max_tokens: 260,
  });
}

async function callChat(system, history, overrides = {}) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("还差最后一步:在 .env 里填写 DEEPSEEK_API_KEY,然后重启服务");

  const resp = await fetch(BASE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: process.env.DEEPSEEK_MODEL || "deepseek-chat",
      temperature: overrides.temperature ?? 1.3,
      max_tokens: overrides.max_tokens ?? 1024,
      messages: [{ role: "system", content: system }, ...history],
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`DeepSeek 请求失败 ${resp.status}: ${body.slice(0, 500)}`);
  }

  const data = await resp.json();
  const text = data.choices?.[0]?.message?.content ?? "";
  return splitMessages(text);
}

/** 把模型的整段输出拆成多条聊天消息；优先使用 --- 分隔，空行作为兜底。 */
function splitMessages(text) {
  let parts = text.split(/\n?-{3,}\n?/);
  if (parts.length === 1) parts = text.split(/\n{2,}/);
  const messages = parts.map((p) => p.trim()).filter(Boolean);
  return messages.length ? messages : [text.trim()];
}
