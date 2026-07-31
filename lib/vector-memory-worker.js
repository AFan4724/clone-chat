import { parentPort } from "node:worker_threads";
import {
  indexPendingConversationEvents,
  searchConversationVectors,
  vectorMemoryStatus,
} from "./vector-memory.js";

if (!parentPort) throw new Error("向量记忆 Worker 必须由主线程启动");

let taskChain = Promise.resolve();

parentPort.on("message", (request) => {
  taskChain = taskChain
    .then(() => handleRequest(request))
    .catch((error) => {
      parentPort.postMessage({
        id: request?.id,
        ok: false,
        error: serializeError(error),
        status: safeStatus(),
      });
    });
});

async function handleRequest(request = {}) {
  let result;
  if (request.type === "index") {
    result = await indexPendingConversationEvents(request.payload || {});
  } else if (request.type === "search") {
    const payload = request.payload || {};
    result = await searchConversationVectors(payload.query, {
      ...(payload.options || {}),
      initialize: true,
    });
  } else if (request.type === "status") {
    result = safeStatus();
  } else {
    throw new Error(`未知向量 Worker 请求: ${request.type || ""}`);
  }

  parentPort.postMessage({
    id: request.id,
    ok: true,
    result,
    status: safeStatus(),
  });
}

function safeStatus() {
  try {
    return vectorMemoryStatus();
  } catch (error) {
    return { enabled: false, ready: false, error: String(error?.message || error) };
  }
}

function serializeError(error) {
  return {
    name: error?.name || "Error",
    message: String(error?.message || error),
    code: error?.code || "",
    stack: error?.stack || "",
  };
}
