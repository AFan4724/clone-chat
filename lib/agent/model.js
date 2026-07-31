import OpenAI from "openai";
import {
  OpenAIChatCompletionsModel,
  OpenAIProvider,
  setDefaultOpenAIClient,
  setDefaultOpenAIKey,
  setOpenAIAPI,
  setTraceProcessors,
  setTracingDisabled,
} from "@openai/agents";

function boolEnv(name, fallback = false) {
  const value = process.env[name];
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(String(value).trim().toLowerCase());
}

function intEnv(names, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const list = Array.isArray(names) ? names : [names];
  for (const name of list) {
    const raw = process.env[name];
    if (raw == null || raw === "") continue;
    const value = Number.parseInt(raw, 10);
    if (Number.isFinite(value)) return Math.max(min, Math.min(max, value));
  }
  return fallback;
}

function requestTimeoutMsFor(provider) {
  const prefix = String(provider || "").trim().toUpperCase();
  return intEnv([`${prefix}_TIMEOUT_MS`, "LLM_REQUEST_TIMEOUT_MS"], 180_000, {
    min: 1000,
    max: 30 * 60_000,
  });
}

function requestMaxRetriesFor(provider) {
  const prefix = String(provider || "").trim().toUpperCase();
  return intEnv([`${prefix}_MAX_RETRIES`, "LLM_REQUEST_MAX_RETRIES"], 1, {
    min: 0,
    max: 10,
  });
}

// mimo/deepseek 偶发返回带命名空间前缀或非法字符的工具名(如 "functions.pick_sticker"),
// Agents SDK 的 chat completions 转换器在下一轮回放历史时会因名字不匹配 /^[a-zA-Z0-9_-]+$/ 直接抛
// "Namespaced function call history is not supported"。在 fetch 层把名字清洗成合法形式。
export function sanitizeToolCallNames(data) {
  let changed = false;
  for (const choice of data?.choices || []) {
    for (const tc of choice?.message?.tool_calls || []) {
      const raw = tc?.function?.name;
      if (typeof raw !== "string" || /^[a-zA-Z0-9_-]+$/.test(raw)) continue;
      const cleaned = raw.split(".").pop().replace(/[^a-zA-Z0-9_-]/g, "");
      if (cleaned) {
        tc.function.name = cleaned;
        changed = true;
      }
    }
  }
  return changed;
}

// mimo 思考模式官方要求:多轮工具调用时,历史 assistant 消息必须带原始 reasoning_content 回传,
// 否则效果打折(OpenCode 为同一问题修了 #24083/#24104/#24190 等一串 issue)。
// @openai/agents 的 chat completions 转换器会丢弃该字段,所以在 fetch 层以 tool_call id 为键
// 缓存思考文本,请求发出前注回对应的历史消息。缓存只服务单轮 run 内的工具循环,LRU 上限防泄漏。
const reasoningByToolCallId = new Map();
const REASONING_CACHE_MAX = 256;

export function cacheReasoningContent(data) {
  for (const choice of data?.choices || []) {
    const msg = choice?.message;
    const reasoning = msg?.reasoning_content;
    if (!reasoning || !Array.isArray(msg?.tool_calls)) continue;
    for (const tc of msg.tool_calls) {
      if (!tc?.id) continue;
      reasoningByToolCallId.delete(tc.id);
      reasoningByToolCallId.set(tc.id, reasoning);
    }
  }
  while (reasoningByToolCallId.size > REASONING_CACHE_MAX) {
    reasoningByToolCallId.delete(reasoningByToolCallId.keys().next().value);
  }
}

export function normalizeReasoningContentForSdk(data) {
  let changed = false;
  for (const choice of data?.choices || []) {
    const msg = choice?.message;
    if (!msg || typeof msg !== "object") continue;
    const reasoning = msg.reasoning_content;
    if (typeof reasoning !== "string" || !reasoning || msg.reasoning) continue;
    // Agents SDK 的 Chat Completions 适配层读取 message.reasoning，
    // 常见中转返回的是 reasoning_content；在响应进入 SDK 前对齐字段。
    msg.reasoning = reasoning;
    changed = true;
  }
  return changed;
}

export function injectReasoningContent(body) {
  let changed = false;
  for (const msg of body?.messages || []) {
    if (msg?.role !== "assistant" || msg.reasoning_content || !Array.isArray(msg.tool_calls)) continue;
    for (const tc of msg.tool_calls) {
      const reasoning = tc?.id ? reasoningByToolCallId.get(tc.id) : undefined;
      if (reasoning) {
        msg.reasoning_content = reasoning;
        changed = true;
        break;
      }
    }
  }
  return changed;
}

export function injectOllamaReasoningControl(body) {
  if (String(process.env.LLM_PROVIDER || "").trim().toLowerCase() !== "ollama") return false;
  const thinking = boolEnv("OLLAMA_THINKING", boolEnv("LLM_THINKING", false));
  const effort = thinking
    ? String(process.env.OLLAMA_REASONING_EFFORT || process.env.LLM_REASONING_EFFORT || "").trim()
    : "none";
  if (!effort) return false;

  let changed = false;
  if (body.reasoning_effort !== effort) {
    body.reasoning_effort = effort;
    changed = true;
  }
  const reasoning = body.reasoning && typeof body.reasoning === "object" ? { ...body.reasoning } : {};
  if (reasoning.effort !== effort) {
    reasoning.effort = effort;
    body.reasoning = reasoning;
    changed = true;
  }
  return changed;
}

export async function mimoCompatFetch(url, init) {
  let request = init;
  try {
    if (String(url).includes("/chat/completions") && typeof init?.body === "string") {
      const body = JSON.parse(init.body);
      const reasoningContentChanged = injectReasoningContent(body);
      const ollamaReasoningChanged = injectOllamaReasoningControl(body);
      if (reasoningContentChanged || ollamaReasoningChanged) {
        request = { ...init, body: JSON.stringify(body) };
      }
    }
  } catch {
    request = init;
  }
  const resp = await globalThis.fetch(url, request);
  try {
    if (!String(url).includes("/chat/completions")) return resp;
    const contentType = resp.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) return resp;
    const data = await resp.clone().json();
    cacheReasoningContent(data);
    const reasoningChanged = normalizeReasoningContentForSdk(data);
    const toolNamesChanged = sanitizeToolCallNames(data);
    if (!reasoningChanged && !toolNamesChanged) return resp;
    return new Response(JSON.stringify(data), {
      status: resp.status,
      statusText: resp.statusText,
      headers: { "content-type": "application/json" },
    });
  } catch {
    return resp;
  }
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量: ${name}`);
  return value;
}

export function loadLlmSettings() {
  const provider = String(process.env.LLM_PROVIDER || "deepseek").trim().toLowerCase();
  if (provider === "openai") {
    const baseURL = process.env.OPENAI_BASE_URL || undefined;
    const localCompatible = isLoopbackUrl(baseURL);
    const apiMode = String(process.env.OPENAI_API_MODE || (localCompatible ? "chat_completions" : "responses")).trim().toLowerCase();
    if (!process.env.OPENAI_AGENTS_DISABLE_TRACING) process.env.OPENAI_AGENTS_DISABLE_TRACING = "0";
    setTracingDisabled(localCompatible || boolEnv("OPENAI_AGENTS_TRACING_DISABLED", false));
    return {
      provider,
      apiKey: process.env.OPENAI_API_KEY || (localCompatible ? "local-oauth" : required("OPENAI_API_KEY")),
      model: process.env.OPENAI_MODEL || "gpt-5.6-terra",
      baseURL,
      apiMode,
      parallelToolCalls: boolEnv("LLM_PARALLEL_TOOL_CALLS", true),
      tracingDisabled: localCompatible || boolEnv("OPENAI_AGENTS_TRACING_DISABLED", false),
      requestTimeoutMs: requestTimeoutMsFor(provider),
      requestMaxRetries: requestMaxRetriesFor(provider),
    };
  }
  if (provider === "deepseek") {
    process.env.OPENAI_AGENTS_DISABLE_TRACING = "1";
    setTracingDisabled(true);
    setTraceProcessors([]);
    return {
      provider,
      apiKey: required("DEEPSEEK_API_KEY"),
      model: process.env.DEEPSEEK_MODEL || "deepseek-v4-flash",
      baseURL: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
      parallelToolCalls: boolEnv("LLM_PARALLEL_TOOL_CALLS", false),
      thinking: boolEnv("LLM_THINKING", false),
      reasoningEffort: process.env.LLM_REASONING_EFFORT || "medium",
      tracingDisabled: true,
      requestTimeoutMs: requestTimeoutMsFor(provider),
      requestMaxRetries: requestMaxRetriesFor(provider),
    };
  }
  if (provider === "mimo") {
    process.env.OPENAI_AGENTS_DISABLE_TRACING = "1";
    setTracingDisabled(true);
    setTraceProcessors([]);
    return {
      provider,
      apiKey: required("MIMO_API_KEY"),
      model: process.env.MIMO_MODEL || "mimo-v2.5",
      baseURL: process.env.MIMO_BASE_URL || "https://api.xiaomimimo.com/v1",
      parallelToolCalls: boolEnv("LLM_PARALLEL_TOOL_CALLS", false),
      thinking: boolEnv("LLM_THINKING", true),
      reasoningEffort: process.env.LLM_REASONING_EFFORT || "",
      tracingDisabled: true,
      requestTimeoutMs: requestTimeoutMsFor(provider),
      requestMaxRetries: requestMaxRetriesFor(provider),
    };
  }
  if (provider === "ollama") {
    process.env.OPENAI_AGENTS_DISABLE_TRACING = "1";
    setTracingDisabled(true);
    setTraceProcessors([]);
    return {
      provider,
      // Ollama 不校验 key,但 OpenAI SDK 要求非空
      apiKey: process.env.OLLAMA_API_KEY || "ollama",
      model: process.env.OLLAMA_MODEL || "huihui_ai/qwen3.5-abliterated:4b",
      baseURL: process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1",
      parallelToolCalls: boolEnv("LLM_PARALLEL_TOOL_CALLS", false),
      thinking: boolEnv("OLLAMA_THINKING", boolEnv("LLM_THINKING", false)),
      reasoningEffort: process.env.OLLAMA_REASONING_EFFORT || process.env.LLM_REASONING_EFFORT || "none",
      tracingDisabled: true,
      requestTimeoutMs: requestTimeoutMsFor(provider),
      requestMaxRetries: requestMaxRetriesFor(provider),
    };
  }
  throw new Error("LLM_PROVIDER 只支持 openai、deepseek、mimo 或 ollama");
}

export function buildAgentModel(settings = loadLlmSettings()) {
  if (settings.provider === "openai") {
    const client = new OpenAI({
      apiKey: settings.apiKey,
      baseURL: settings.baseURL,
      fetch: mimoCompatFetch,
      timeout: settings.requestTimeoutMs,
      maxRetries: settings.requestMaxRetries,
    });
    if (settings.apiMode === "chat_completions") {
      setOpenAIAPI("chat_completions");
      return new OpenAIChatCompletionsModel(client, settings.model, { strictFeatureValidation: false });
    }
    setDefaultOpenAIClient(client);
    setDefaultOpenAIKey(settings.apiKey);
    setOpenAIAPI("responses");
    return settings.model;
  }

  const client = new OpenAI({
    apiKey: settings.apiKey,
    baseURL: settings.baseURL,
    fetch: mimoCompatFetch,
    timeout: settings.requestTimeoutMs,
    maxRetries: settings.requestMaxRetries,
  });
  // DeepSeek / Mimo 都走 OpenAI-compatible Chat Completions 路线，和 OKX 项目的兼容层思路一致。
  setOpenAIAPI("chat_completions");
  return new OpenAIChatCompletionsModel(client, settings.model, { strictFeatureValidation: false });
}

function isLoopbackUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function buildModelSettings(settings = loadLlmSettings()) {
  const base = {
    maxTokens: Number(process.env.LLM_MAX_TOKENS || 900),
    toolChoice: "auto",
    parallelToolCalls: Boolean(settings.parallelToolCalls),
    retry: {
      maxRetries: 1,
      backoff: { initialDelayMs: 600, maxDelayMs: 2400, multiplier: 2, jitter: true },
      policy: ({ normalized }) => Boolean(normalized?.isNetworkError || normalized?.statusCode >= 500),
    },
  };

  if (settings.provider === "deepseek") {
    const providerData = {};
    if (settings.thinking) {
      providerData.reasoning_effort = settings.reasoningEffort || "medium";
    }
    return {
      ...base,
      temperature: Number(process.env.LLM_TEMPERATURE || 1.05),
      topP: Number(process.env.LLM_TOP_P || 0.95),
      providerData,
    };
  }

  if (settings.provider === "mimo") {
    // mimo-v2.5 的思考(reasoning_content)会吃掉 max_completion_tokens 的额度,预算太小时思考
    // 耗尽全部 token,content 为空(finish_reason=length),表现为整轮"无输出"。
    // 参考 MiMo Code 的预算策略：为思考和正文预留足够的输出空间。
    // LLM_THINKING=0 可关思考(thinking:{type:"disabled"} 实测 reasoning_tokens 归零);
    // reasoning_effort 仅接受 low/medium/high,不传则用服务端默认。
    const providerData = settings.thinking
      ? (settings.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {})
      : { thinking: { type: "disabled" } };
    return {
      ...base,
      maxTokens: Number(process.env.LLM_MAX_TOKENS || (settings.thinking ? 128000 : 900)),
      temperature: Number(process.env.MIMO_TEMPERATURE || process.env.LLM_TEMPERATURE || 1.0),
      topP: Number(process.env.MIMO_TOP_P || process.env.LLM_TOP_P || 0.95),
      providerData,
    };
  }

  if (settings.provider === "ollama") {
    // Ollama 的 max_tokens 映射到 num_predict,思考 token 也计入该额度,
    // 预算逻辑同 mimo:给足 128k,思考不会饿死正文。上下文窗口(num_ctx)不走
    // 请求参数,由 Ollama 桌面 App 的 Context length 设置全局提供(131072)。
    // OpenAI 兼容接口不识别 think:false,关闭思考要传 reasoning_effort/reasoning.effort=none。
    const reasoningEffort = settings.thinking ? settings.reasoningEffort : "none";
    return {
      ...base,
      maxTokens: Number(process.env.OLLAMA_MAX_TOKENS || 128000),
      temperature: Number(process.env.OLLAMA_TEMPERATURE || process.env.LLM_TEMPERATURE || 1.0),
      topP: Number(process.env.OLLAMA_TOP_P || process.env.LLM_TOP_P || 0.95),
      providerData: reasoningEffort ? {
        reasoning_effort: reasoningEffort,
        reasoning: { effort: reasoningEffort },
      } : {},
    };
  }

  return {
    ...base,
    reasoning: {
      effort: process.env.OPENAI_REASONING_EFFORT || "none",
      summary: process.env.OPENAI_REASONING_SUMMARY || "auto",
    },
    text: { verbosity: "low" },
  };
}

export function buildRunnerConfig(settings = loadLlmSettings()) {
  const config = {
    tracingDisabled: Boolean(settings.tracingDisabled),
    traceIncludeSensitiveData: false,
    workflowName: "clone-chat-persona-agent",
  };
  if (settings.provider === "openai" && settings.baseURL) {
    config.modelProvider = new OpenAIProvider({ apiKey: settings.apiKey, baseURL: settings.baseURL, useResponses: true });
  }
  return config;
}
