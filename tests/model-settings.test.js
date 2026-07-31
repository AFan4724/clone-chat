import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import {
  buildModelSettings,
  loadLlmSettings,
  normalizeReasoningContentForSdk,
} from "../lib/agent/model.js";
import { personaKvKey, toCanonicalRole, toLegacySender } from "../lib/persona-context.js";

const ENV_KEYS = [
  "LLM_PROVIDER",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_MODE",
  "OPENAI_MODEL",
  "OPENAI_REASONING_EFFORT",
  "OPENAI_REASONING_SUMMARY",
  "PERSONA_ID",
];

let originalEnv;

beforeEach(() => {
  originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] == null) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

test("本地 OpenAI-compatible OAuth 端点无需额外 API Key", () => {
  process.env.LLM_PROVIDER = "openai";
  process.env.OPENAI_BASE_URL = "http://localhost:40123/v1";

  const settings = loadLlmSettings();

  assert.equal(settings.apiKey, "local-oauth");
  assert.equal(settings.apiMode, "chat_completions");
  assert.equal(settings.tracingDisabled, true);
});

test("官方 OpenAI 连接默认使用 Responses API", () => {
  process.env.LLM_PROVIDER = "openai";
  process.env.OPENAI_API_KEY = "test-key";

  const settings = loadLlmSettings();

  assert.equal(settings.apiMode, "responses");
  assert.equal(settings.apiKey, "test-key");
  assert.equal(settings.model, "gpt-5.6-terra");
});

test("OpenAI Responses 显式请求最详细的可用思考摘要", () => {
  process.env.LLM_PROVIDER = "openai";
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_REASONING_EFFORT = "high";

  const modelSettings = buildModelSettings(loadLlmSettings());

  assert.deepEqual(modelSettings.reasoning, {
    effort: "high",
    summary: "auto",
  });
});

test("中转 reasoning_content 会转换成 Agents SDK 可识别的 reasoning", () => {
  const data = {
    choices: [{
      message: {
        role: "assistant",
        content: "答案",
        reasoning_content: "先检查上下文，再形成回答。",
      },
    }],
  };

  assert.equal(normalizeReasoningContentForSdk(data), true);
  assert.equal(data.choices[0].message.reasoning, "先检查上下文，再形成回答。");
});

test("人物角色与 KV 命名空间保持中性边界", () => {
  process.env.PERSONA_ID = "persona-a";

  assert.equal(toCanonicalRole("me"), "user");
  assert.equal(toCanonicalRole("her"), "persona");
  assert.equal(toLegacySender("user"), "me");
  assert.equal(toLegacySender("persona"), "her");
  assert.equal(personaKvKey("inner_state"), "persona:persona-a:inner_state");
});
