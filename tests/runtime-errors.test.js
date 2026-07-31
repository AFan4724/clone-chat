import assert from "node:assert/strict";
import test from "node:test";
import {
  describeRuntimeError,
  isRequestAbortedError,
  isRetryableAgentDecisionError,
} from "../lib/runtime-errors.js";

test("运行错误会保留安全字段和嵌套原因", () => {
  const cause = new Error("上游连接超时");
  cause.code = "ETIMEDOUT";
  const error = new Error("模型请求失败", { cause });
  error.status = 502;

  assert.deepEqual(describeRuntimeError(error), {
    name: "Error",
    message: "模型请求失败",
    status: 502,
    cause: {
      name: "Error",
      message: "上游连接超时",
      code: "ETIMEDOUT",
    },
  });
});

test("只把明确的客户端中断识别为可忽略请求", () => {
  assert.equal(isRequestAbortedError({ type: "request.aborted" }), true);
  assert.equal(isRequestAbortedError({ code: "ECONNRESET", message: "socket hang up" }), true);
  assert.equal(isRequestAbortedError({ code: "ETIMEDOUT", message: "模型超时" }), false);
});

test("消息计划技术失败会进入持久回复重试", () => {
  assert.equal(isRetryableAgentDecisionError({ code: "AGENT_PLAN_INVALID" }), true);
  assert.equal(isRetryableAgentDecisionError({ code: "AGENT_PLAN_EMPTY" }), true);
  assert.equal(isRetryableAgentDecisionError({ retryable: true }), true);
  assert.equal(isRetryableAgentDecisionError(new Error("人物明确不回")), false);
});
