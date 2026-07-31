import { Worker } from "node:worker_threads";
import { vectorMemoryStatus as loadDatabaseVectorStatus } from "./vector-memory.js";

const WORKER_URL = new URL("./vector-memory-worker.js", import.meta.url);
const pendingRequests = new Map();

let worker = null;
let requestSeq = 0;
let workerGeneration = 0;
let workerStatus = {
  enabled: backgroundWorkerEnabled(),
  ready: false,
  state: "idle",
  updatedAt: new Date().toISOString(),
};

export function vectorMemoryStatus() {
  const database = loadDatabaseVectorStatus();
  return {
    ...database,
    ready: Boolean(workerStatus.ready),
    worker: { ...workerStatus },
  };
}

export async function indexPendingConversationEvents({ limit = 8 } = {}) {
  if (!backgroundWorkerEnabled()) {
    return { indexed: 0, skipped: 0, remaining: 0, enabled: false };
  }
  return requestWorker("index", {
    limit: Math.max(1, Math.min(32, Number(limit) || 8)),
  });
}

export async function searchConversationVectors(query, options = {}) {
  const text = String(query || "").trim();
  if (!text || !backgroundWorkerEnabled()) return [];
  if (!workerStatus.ready || !["idle", "online"].includes(workerStatus.state)) return [];
  const timeoutMs = clampInt(process.env.MEMORY_VECTOR_QUERY_TIMEOUT_MS, 500, 30_000, 5000);
  return requestWorker("search", { query: text, options }, { timeoutMs });
}

function requestWorker(type, payload, { timeoutMs = 0 } = {}) {
  const target = ensureWorker();
  if (!target) return Promise.reject(new Error("向量记忆 Worker 已禁用"));

  const id = `vector_${Date.now()}_${++requestSeq}`;
  return new Promise((resolve, reject) => {
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error(`向量 Worker 请求超时: ${type}`));
      }, timeoutMs);
      timer.unref?.();
    }
    pendingRequests.set(id, { resolve, reject, timer, generation: workerGeneration, type });
    workerStatus = {
      ...workerStatus,
      state: type === "index" ? "indexing" : "searching",
      updatedAt: new Date().toISOString(),
    };
    target.postMessage({ id, type, payload });
  });
}

function ensureWorker() {
  if (!backgroundWorkerEnabled()) return null;
  if (worker) return worker;

  const generation = ++workerGeneration;
  const nextWorker = new Worker(WORKER_URL, { env: process.env });
  nextWorker.unref();
  worker = nextWorker;
  workerStatus = {
    ...workerStatus,
    enabled: true,
    ready: false,
    state: "starting",
    error: "",
    updatedAt: new Date().toISOString(),
  };

  nextWorker.on("online", () => {
    if (worker !== nextWorker) return;
    workerStatus = {
      ...workerStatus,
      state: workerStatus.state === "starting" ? "online" : workerStatus.state,
      updatedAt: new Date().toISOString(),
    };
  });

  nextWorker.on("message", (message = {}) => {
    if (worker !== nextWorker) return;
    const pending = pendingRequests.get(message.id);
    if (message.status) {
      workerStatus = {
        ...workerStatus,
        ...message.status,
        state: message.ok ? "idle" : "error",
        error: message.ok ? "" : message.error?.message || "",
        ...(pending?.type === "index" && message.ok ? { lastIndexResult: message.result } : {}),
        updatedAt: new Date().toISOString(),
      };
    }
    if (!pending || pending.generation !== generation) return;
    pendingRequests.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(deserializeError(message.error));
    }
  });

  nextWorker.on("error", (error) => {
    failWorker(nextWorker, generation, error);
  });

  nextWorker.on("exit", (code) => {
    if (worker !== nextWorker) return;
    failWorker(nextWorker, generation, new Error(`向量记忆 Worker 已退出 (${code})`));
  });

  return nextWorker;
}

function failWorker(target, generation, error) {
  if (worker !== target) return;
  worker = null;
  workerStatus = {
    ...workerStatus,
    ready: false,
    state: "stopped",
    error: String(error?.message || error),
    updatedAt: new Date().toISOString(),
  };
  for (const [id, pending] of pendingRequests.entries()) {
    if (pending.generation !== generation) continue;
    pendingRequests.delete(id);
    clearTimeout(pending.timer);
    pending.reject(error);
  }
}

function deserializeError(raw = {}) {
  const error = new Error(raw.message || "向量记忆 Worker 执行失败");
  error.name = raw.name || "Error";
  if (raw.code) error.code = raw.code;
  if (raw.stack) error.stack = raw.stack;
  return error;
}

function backgroundWorkerEnabled() {
  return String(process.env.LOCAL_MEMORY_BACKGROUND_INDEX ?? "1") !== "0";
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}
