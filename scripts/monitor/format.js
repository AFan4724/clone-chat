export const VIEWS = {
  overview: "总览",
  transcript: "运行流",
  logs: "日志",
  context: "上下文",
  raw: "检查器",
  proactive: "主动消息",
};

export const FILTERS = [
  { key: "all", label: "全部", fn: () => true },
  { key: "noreply", label: "只看不回", fn: (t) => isNoReply(t) },
  { key: "retry", label: "只看重试", fn: (t) => (t.attempts || []).length > 1 },
  { key: "failed", label: "只看失败", fn: (t) => traceStatus(t).label === "失败" },
];

export const PRESENCE_TEXT = {
  idle: "空闲",
  typing: "正在输入…",
  recording: "正在说话…",
  sending: "正在发送…",
};

export function clamp(n, min, max) {
  return Math.max(min, Math.min(max, Number(n) || 0));
}

export function safeString(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function oneLine(value) {
  return safeString(value).replace(/\s+/g, " ").trim();
}

export function visibleReasoningText(value) {
  const text = safeString(value).trim();
  return ["", "[]", "{}"].includes(text) ? "" : text;
}

export function clip(value, max = 160) {
  const text = safeString(value);
  return text.length > max ? text.slice(0, max) + "…" : text;
}

export function fmtTime(iso) {
  if (!iso) return "--:--:--";
  const d = new Date(iso);
  return isNaN(d) ? "--:--:--" : d.toLocaleTimeString("zh-CN", { hour12: false });
}

export function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "";
  if (n >= 60_000) return `${Math.round(n / 6000) / 10}分`;
  if (n >= 1000) return `${Math.round(n / 100) / 10}s`;
  return `${Math.max(0, Math.round(n))}ms`;
}

export function fmtDelay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "";
  return n >= 60000 ? `${Math.round(n / 6000) / 10}分` : `${Math.round(n / 100) / 10}s`;
}

export function splitDisplayLines(text, { maxLine = 220 } = {}) {
  const out = [];
  for (const rawLine of safeString(text).split(/\r?\n/)) {
    if (rawLine.length <= maxLine) {
      out.push(rawLine);
      continue;
    }
    for (let i = 0; i < rawLine.length; i += maxLine) out.push(rawLine.slice(i, i + maxLine));
  }
  return out.length ? out : [""];
}

export function traceGuards(t = {}) {
  return (t.guardEvents || []).map((e) => e.type);
}

export function isNoReply(t = {}) {
  return traceGuards(t).includes("no_reply_decision");
}

export function traceSummary(t = {}) {
  const msgs = t.finalMessages || [];
  if (isNoReply(t)) return "〔已读不回〕";
  if (!msgs.length) return "〔无输出〕";
  return msgs.map((m) => `${m.type === "text" ? "" : `[${m.type}]`}${m.text || ""}`).join(" ⁄ ");
}

export function traceStatus(t = {}) {
  if (t.error || traceGuards(t).some((g) => /failed|error/i.test(g))) return { icon: "✗", color: "red", label: "失败" };
  if ((t.attempts || []).length > 1) return { icon: "↻", color: "yellow", label: "重试" };
  if (isNoReply(t)) return { icon: "◌", color: "red", label: "不回" };
  return { icon: "✓", color: "green", label: "完成" };
}

export function logColor(level, stage = "") {
  if (level === "error" || /error|failed/.test(stage)) return "red";
  if (level === "warn" || /retry|guard:fail|pseudo/.test(stage)) return "yellow";
  if (level === "ok" || /final|done|pass|saved/.test(stage)) return "green";
  if (/tool/.test(stage)) return "magenta";
  if (/attempt|model/.test(stage)) return "cyan";
  return "gray";
}

export function shortRunId(id = "") {
  const text = String(id || "");
  return text ? text.slice(-5) : "-----";
}

export function renderLogExtra(log = {}) {
  if (log.tool) return `${log.tool}${log.toolMs != null ? ` ${fmtMs(log.toolMs)}` : ""}`;
  if (Array.isArray(log.toolCalls) && log.toolCalls.length) return `tools=${log.toolCalls.join(",")}`;
  if (Array.isArray(log.messages) && log.messages.length) return log.messages.map((m) => m.text || m.type).join(" / ");
  if (log.noReply) return "noReply";
  if (log.reason) return String(log.reason);
  if (log.error) return String(log.error);
  return log.preview || log.output || "";
}

export function unwrapToolEnvelope(value) {
  let text = safeString(value).trim();
  for (let i = 0; i < 5; i++) {
    if (!text) return "";
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") {
        text = parsed.trim();
        continue;
      }
      if (typeof parsed.text === "string") {
        text = parsed.text.trim();
        continue;
      }
      if (typeof parsed.output === "string") {
        text = parsed.output.trim();
        continue;
      }
      if (parsed.type === "text" && typeof parsed.content === "string") {
        text = parsed.content.trim();
        continue;
      }
      return JSON.stringify(parsed, null, 2);
    } catch {
      return text;
    }
  }
  return text;
}

export function tryParseJsonText(value) {
  const text = safeString(value).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function summarizeToolResult(name = "", content = "", full = false) {
  const unwrapped = unwrapToolEnvelope(content);
  const parsed = tryParseJsonText(unwrapped);
  if (name === "submit_message_plan" && parsed) {
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    if (!messages.length && parsed.noReply) return "noReply: true";
    return messages.map((m, i) => {
      const body = m.type === "sticker" ? (m.stickerLabel || m.text || "[sticker]") : (m.text || "");
      return `messages[${i}] ${m.type || "?"}: ${body} delay=${fmtDelay(m.delayMs)} status=${m.sendStatus || ""}`;
    }).join("\n");
  }
  if (name === "update_inner_state" && parsed?.ok && parsed?.data?.innerState) {
    return `innerState: ${parsed.data.innerState}${parsed.data.journalCount != null ? `\njournalCount: ${parsed.data.journalCount}` : ""}`;
  }
  if (name === "save_conversation_memory" && parsed?.ok && parsed?.data) {
    const d = parsed.data;
    return [
      d.activeTopic ? `activeTopic: ${d.activeTopic}` : "",
      d.relationshipMood ? `relationshipMood: ${d.relationshipMood}` : "",
      Array.isArray(d.continuityNotes) && d.continuityNotes.length ? `notes: ${d.continuityNotes.join(" / ")}` : "",
      Array.isArray(d.openLoops) && d.openLoops.length ? `openLoops: ${d.openLoops.join(" / ")}` : "",
    ].filter(Boolean).join("\n") || JSON.stringify(d, null, 2);
  }
  if (parsed && !full) {
    if (parsed.ok === false) return `error: ${parsed.error || JSON.stringify(parsed)}`;
    if (parsed.ok === true && parsed.data) return JSON.stringify(parsed.data);
  }
  return full ? unwrapped : oneLine(unwrapped);
}

function pushLine(rows, text, { color = "white", dim = false, wrap = "wrap" } = {}) {
  rows.push({ text, color, dim, wrap });
}

function pushMultiline(rows, text, options = {}) {
  const lines = splitDisplayLines(text, { maxLine: options.maxLine || 180 });
  for (const line of lines) pushLine(rows, line, options);
}

export function buildTranscriptRows(t = {}, { full = false, compact = false } = {}) {
  const rows = [];
  if (!t) return rows;
  const status = traceStatus(t);
  const wrap = full ? "wrap" : "truncate-end";

  pushLine(rows, `${status.icon} ${status.label}  ${fmtTime(t.createdAt)} ${t.mode || ""} ${t.provider || ""}/${t.model || ""} ${fmtMs(t.durationMs)} run:${shortRunId(t.runId || t.id)}`, { color: status.color });
  pushLine(rows, `◆ User  ${t.inputType || "text"}`, { color: "cyan" });
  if (full) pushMultiline(rows, safeString(t.userText || ""), { color: "white", wrap: "wrap" });
  else pushLine(rows, `  ${oneLine(t.userText || "")}`, { color: "white", wrap: "wrap" });

  if (!compact && t.conversationContext) {
    const ctx = t.conversationContext;
    pushLine(rows, `◇ Context  topic=${ctx.activeTopic || "-"} mood=${ctx.relationshipMood || "-"} recent=${ctx.recentMessages?.length || 0}`, { color: "gray", dim: true });
  }

  for (const attempt of t.attempts || []) {
    const guard = attempt.localGuard;
    const ok = guard ? guard.ok : !attempt.error;
    pushLine(rows, `● Attempt #${attempt.attempt} ${ok ? "✓" : "!"}${!ok ? ` ${guard?.reason || attempt.error || ""}` : ""}`, { color: ok ? "green" : "yellow" });
    let openTool = "";
    for (const [idx, item] of (attempt.items || []).entries()) {
      const type = item.type || "";
      const name = item.name || "";
      if (type === "tool_call_item") {
        openTool = name;
        pushLine(rows, `  ╭─ Tool ${name || "(unknown)"}`, { color: "magenta" });
        continue;
      }
      if (type === "tool_call_output_item") {
        const label = name || openTool || "(tool)";
        pushLine(rows, `  ╰─ Result ${label}`, { color: "magenta" });
        const summary = summarizeToolResult(label, item.content || item.output || "", full);
        if (full) pushMultiline(rows, summary, { color: "gray", dim: true, wrap: "wrap", maxLine: 170 });
        else pushLine(rows, `     ${oneLine(summary)}`, { color: "gray", dim: true, wrap: "wrap" });
        openTool = "";
        continue;
      }
      if (type === "message_output_item") {
        const content = unwrapToolEnvelope(item.content || item.output || "");
        pushLine(rows, "  ✦ Assistant text", { color: "blue" });
        if (full) pushMultiline(rows, content, { color: "gray", dim: true, wrap: "wrap", maxLine: 170 });
        else pushLine(rows, `     ${oneLine(content)}`, { color: "gray", dim: true, wrap: "wrap" });
        continue;
      }
      if (type === "reasoning_item") {
        const reasoning = visibleReasoningText(item.content);
        pushLine(rows, `  ◇ Reasoning${reasoning ? "" : "（接口未返回可见正文）"}`, { color: "gray", dim: true, wrap });
        if (reasoning && full) {
          pushMultiline(rows, reasoning, { color: "gray", dim: true, wrap: "wrap", maxLine: 170 });
        } else if (reasoning) {
          pushLine(rows, `     ${clip(oneLine(reasoning), 260)}`, { color: "gray", dim: true, wrap: "wrap" });
        }
      }
      if (full && type && !["tool_call_item", "tool_call_output_item", "message_output_item", "reasoning_item"].includes(type)) {
        pushLine(rows, `  · ${idx} ${type} ${clip(oneLine(item.content || item.output || ""), 220)}`, { color: "gray", dim: true, wrap });
      }
    }
    if (attempt.finalOutput) {
      pushLine(rows, "  ↳ finalOutput", { color: "gray", dim: true });
      if (full) pushMultiline(rows, safeString(attempt.finalOutput), { color: "gray", dim: true, wrap: "wrap", maxLine: 170 });
      else pushLine(rows, `     ${oneLine(attempt.finalOutput)}`, { color: "gray", dim: true, wrap: "wrap" });
    }
    if (guard) pushLine(rows, `  ${guard.ok ? "✓" : "!"} Guard ${guard.ok ? "pass" : safeString(guard.reason || guard.error || guard)}`, { color: guard.ok ? "green" : "yellow" });
  }

  const finalMsgs = t.finalMessages || [];
  if (isNoReply(t)) {
    pushLine(rows, "● Final  已读不回", { color: "red" });
  } else if (finalMsgs.length) {
    pushLine(rows, `● Final  发送 ${finalMsgs.length} 条`, { color: "green" });
    finalMsgs.forEach((m, i) => pushLine(rows, `  ${i + 1}. ${m.type} ${m.text || ""}  delay=${fmtDelay(m.delayMs)} status=${m.sendStatus || ""}`, { color: "green", wrap: "wrap" }));
  } else {
    pushLine(rows, "● Final  无输出", { color: "red" });
  }
  return rows;
}

export function buildLogRows(logs = [], { full = false } = {}) {
  const rows = [];
  for (const log of logs) {
    const color = logColor(log.level, log.stage);
    const head = `${fmtTime(log.at || log.now)} ${String(log.stage || "log").padEnd(16).slice(0, 16)} #${shortRunId(log.runId)} ${fmtMs(log.elapsedMs).padStart(6)} ${log.message || ""}`;
    const extra = renderLogExtra(log);
    pushLine(rows, extra && !full ? `${head} │ ${oneLine(extra)}` : head, { color, wrap: "wrap" });
    if (extra && full) pushMultiline(rows, `  ${safeString(extra)}`, { color: "gray", dim: true, wrap: "wrap", maxLine: 180 });
  }
  return rows;
}

const TRACE_TOP_LEVEL_FIELDS = new Set([
  "id",
  "createdAt",
  "kind",
  "runId",
  "provider",
  "model",
  "mode",
  "inputType",
  "userText",
  "plan",
  "currentTime",
  "inputReceiptContext",
  "behaviorBrief",
  "conversationContext",
  "runtimeEvents",
  "attempts",
  "finalOutput",
  "finalPlan",
  "finalMessages",
  "guardEvents",
  "durationMs",
  "error",
]);

function inspectorLine(rows, text, color = "white", dim = false) {
  pushLine(rows, text, { color, dim, wrap: "wrap" });
}

function inspectorSection(rows, title, meta = "", color = "cyan") {
  if (rows.length) inspectorLine(rows, "", "gray", true);
  inspectorLine(rows, `◆ ${title}${meta ? `  ${meta}` : ""}`, color);
}

function inspectorMultiline(rows, prefix, value, {
  color = "white",
  dim = false,
  maxLine = 170,
} = {}) {
  const lines = splitDisplayLines(value, { maxLine });
  lines.forEach((line, index) => {
    inspectorLine(
      rows,
      `${index === 0 ? prefix : " ".repeat(prefix.length)}${line}`,
      color,
      dim,
    );
  });
}

function inspectorObject(rows, prefix, value, { full = false, color = "gray" } = {}) {
  if (value == null || value === "") {
    inspectorLine(rows, `${prefix}—`, "gray", true);
    return;
  }
  if (!full || typeof value !== "object") {
    inspectorLine(rows, `${prefix}${clip(oneLine(value), 220)}`, color);
    return;
  }
  inspectorMultiline(rows, prefix, safeString(value), {
    color,
    dim: color === "gray",
    maxLine: 170,
  });
}

function formatTraceMessage(message = {}) {
  const sender = message.sender === "me" || message.role === "user" ? "我" : "对方";
  const type = message.type && message.type !== "text" ? `[${message.type}]` : "";
  const body = message.text || message.transcript || message.content || "";
  const age = message.ageText ? ` · 距决策 ${message.ageText}` : "";
  return `${fmtTime(message.createdAt || message.time)} ${sender}  ${type}${oneLine(body)}${age}`;
}

function runtimeEventExtra(event = {}) {
  const ignored = new Set([
    "runId",
    "seq",
    "at",
    "elapsedMs",
    "provider",
    "model",
    "mode",
    "inputType",
    "userText",
    "stage",
    "level",
    "message",
    "preview",
    "output",
    "input",
  ]);
  return Object.fromEntries(
    Object.entries(event).filter(([key, value]) => (
      !ignored.has(key) && value !== "" && value != null
    )),
  );
}

function attemptExtra(attempt = {}) {
  const ignored = new Set([
    "attempt",
    "finalOutput",
    "submittedToolOutput",
    "normalizedFinalOutput",
    "outputGuardrails",
    "items",
    "localGuard",
  ]);
  return Object.fromEntries(
    Object.entries(attempt).filter(([key]) => !ignored.has(key)),
  );
}

export function buildTraceInspectorRows(t = {}, { full = false } = {}) {
  if (!t || !Object.keys(t).length) {
    return [{ text: "没有可显示的 trace", color: "gray", dim: true, wrap: "wrap" }];
  }

  const rows = [];
  const status = traceStatus(t);
  const attempts = Array.isArray(t.attempts) ? t.attempts : [];
  const runtimeEvents = Array.isArray(t.runtimeEvents) ? t.runtimeEvents : [];
  const context = t.conversationContext || {};
  const finalMessages = Array.isArray(t.finalMessages) ? t.finalMessages : [];
  const guardEvents = Array.isArray(t.guardEvents) ? t.guardEvents : [];

  inspectorLine(
    rows,
    `  结构化视图  ·  x 完整原始 JSON  ·  v ${full ? "收起细节" : "展开细节"}`,
    "gray",
    true,
  );
  inspectorLine(
    rows,
    `${status.icon} TRACE ${status.label}  ${fmtTime(t.createdAt)}  ${t.mode || "reply"}/${t.inputType || "text"}`,
    status.color,
  );
  inspectorLine(
    rows,
    `  ${t.provider || "?"} · ${t.model || "?"}   ${fmtMs(t.durationMs)}   ${attempts.length} 次尝试`,
    "white",
  );
  inspectorLine(
    rows,
    `  run ${t.runId || "—"}   trace ${t.id || "—"}`,
    "gray",
    true,
  );

  inspectorSection(rows, "User input");
  inspectorMultiline(rows, "  │ ", safeString(t.userText || ""), {
    color: "white",
    maxLine: 180,
  });
  const timeText =
    t.currentTime?.localDateTimeText ||
    context.currentTime?.localDateTimeText ||
    t.currentTime?.localTime ||
    "";
  const receipt = t.inputReceiptContext || null;
  if (timeText) inspectorLine(rows, `  ${receipt ? "├─" : "└─"} ${timeText}`, "gray", true);
  if (receipt?.kind === "received_user_messages") {
    inspectorLine(
      rows,
      `  ├─ 原始发送  ${fmtDateTime(receipt.messages?.[0]?.sentAt)} · ${receipt.messageCount || 0} 条`,
      "gray",
      true,
    );
    inspectorLine(
      rows,
      `  └─ 实际注意  ${fmtDateTime(receipt.noticedAt)} · 已经过 ${receipt.oldestAgeText || fmtMs(receipt.oldestAgeMs || 0)}`,
      receipt.delayed ? "yellow" : "gray",
      true,
    );
  } else if (receipt?.kind === "proactive_reassessment") {
    inspectorLine(rows, `  └─ 主动检查  ${fmtDateTime(receipt.noticedAt)} · 本轮无新用户消息`, "gray", true);
  }

  inspectorSection(rows, "Context");
  inspectorLine(rows, `  ├─ Topic         ${context.activeTopic || "—"}`, "white");
  inspectorLine(rows, `  ├─ Relationship  ${context.relationshipMood || "—"}`, "yellow");
  const transient = context.transientMood?.text || context.transientMood?.guidance;
  inspectorLine(rows, `  ├─ Mood          ${transient || "—"}`, "white");
  inspectorLine(
    rows,
    `  ├─ Memory        notes ${(context.continuityNotes || []).length} · open loops ${(context.openLoops || []).length}`,
    "gray",
  );
  inspectorLine(
    rows,
    `  └─ Conversation  recent ${(context.recentMessages || []).length} · turns ${(context.lastTurns || []).length}`,
    "gray",
  );

  if (full) {
    for (const note of context.continuityNotes || []) {
      const text = typeof note === "string" ? note : note.text || safeString(note);
      inspectorMultiline(rows, "     note  ", text, { color: "gray", dim: true });
    }
    for (const message of context.recentMessages || []) {
      inspectorLine(rows, `     ${formatTraceMessage(message)}`, "gray", true);
    }
    for (const loop of context.openLoops || []) {
      inspectorObject(rows, "     loop  ", loop, { full: true, color: "gray" });
    }
    const behaviorLength = safeString(t.behaviorBrief || "").length;
    if (behaviorLength) {
      inspectorLine(rows, `     behavior brief  ${behaviorLength} chars`, "gray", true);
      inspectorMultiline(rows, "       ", t.behaviorBrief, {
        color: "gray",
        dim: true,
        maxLine: 180,
      });
    }
    if (t.plan) inspectorObject(rows, "     plan  ", t.plan, { full: true, color: "gray" });
  } else if (t.behaviorBrief) {
    inspectorLine(
      rows,
      `     behavior brief  ${safeString(t.behaviorBrief).length} chars  ·  按 v 展开`,
      "gray",
      true,
    );
  }

  inspectorSection(
    rows,
    "Execution timeline",
    `${runtimeEvents.length} events`,
    "magenta",
  );
  if (!runtimeEvents.length) {
    inspectorLine(rows, "  └─ 没有运行事件", "gray", true);
  }
  runtimeEvents.forEach((event, index) => {
    const last = index === runtimeEvents.length - 1;
    const branch = last ? "└─" : "├─";
    const color = logColor(event.level, event.stage);
    const tool = event.tool ? `  ${event.tool}` : "";
    inspectorLine(
      rows,
      `  ${branch} ${fmtMs(event.elapsedMs).padStart(7)}  ${String(event.stage || "event").padEnd(16).slice(0, 16)} ${event.message || ""}${tool}`,
      color,
    );
    if (full) {
      if (event.input) {
        inspectorMultiline(rows, "  │    input   ", event.input, {
          color: "gray",
          dim: true,
        });
      }
      if (event.output) {
        inspectorMultiline(rows, "  │    output  ", event.output, {
          color: "gray",
          dim: true,
        });
      }
      const extra = runtimeEventExtra(event);
      if (Object.keys(extra).length) {
        inspectorObject(rows, "  │    meta    ", extra, {
          full: true,
          color: "gray",
        });
      }
    }
  });

  attempts.forEach((attempt, attemptIndex) => {
    const guard = attempt.localGuard;
    const passed = guard ? guard.ok : !attempt.error;
    inspectorSection(
      rows,
      `Model attempt #${attempt.attempt || attemptIndex + 1}`,
      passed ? "✓ accepted" : `! ${guard?.reason || attempt.error || "rejected"}`,
      passed ? "green" : "yellow",
    );
    const items = Array.isArray(attempt.items) ? attempt.items : [];
    let openTool = "";
    items.forEach((item, index) => {
      const last = index === items.length - 1;
      const branch = last ? "└─" : "├─";
      if (item.type === "tool_call_item") {
        openTool = item.name || "(unknown)";
        inspectorLine(rows, `  ${branch} Tool    ${openTool}`, "magenta");
        return;
      }
      if (item.type === "tool_call_output_item") {
        const name = item.name || openTool || "(tool)";
        inspectorLine(rows, `  ${branch} Result  ${name}`, "magenta");
        const summary = summarizeToolResult(
          name,
          item.content || item.output || "",
          full,
        );
        inspectorMultiline(rows, "  │    ", summary, {
          color: "gray",
          dim: true,
          maxLine: 180,
        });
        openTool = "";
        return;
      }
      if (item.type === "message_output_item") {
        inspectorLine(rows, `  ${branch} Assistant output`, "cyan");
        inspectorMultiline(
          rows,
          "  │    ",
          unwrapToolEnvelope(item.content || item.output || ""),
          { color: "gray", dim: true },
        );
        return;
      }
      if (item.type === "reasoning_item") {
        const content = visibleReasoningText(item.content);
        inspectorLine(rows, `  ${branch} Reasoning${content ? "" : "  接口未返回可见正文"}`, "gray", true);
        if (content && full) {
          inspectorMultiline(rows, "  │    ", content, {
            color: "gray",
            dim: true,
            maxLine: 180,
          });
        } else if (content) {
          inspectorLine(rows, `  │    ${clip(oneLine(content), 180)}`, "gray", true);
        }
        return;
      }
      inspectorLine(
        rows,
        `  ${branch} ${item.type || "item"}  ${clip(oneLine(item), full ? 500 : 140)}`,
        "gray",
        true,
      );
    });

    if (attempt.outputGuardrails?.length) {
      inspectorLine(
        rows,
        `  ├─ Guardrails  ${attempt.outputGuardrails.length}`,
        "yellow",
      );
      if (full) {
        attempt.outputGuardrails.forEach((item) => {
          inspectorObject(rows, "  │    ", item, { full: true, color: "gray" });
        });
      }
    }
    if (guard) {
      inspectorLine(
        rows,
        `  ├─ Local guard  ${guard.ok ? "pass" : safeString(guard.reason || guard.error || guard)}`,
        guard.ok ? "green" : "yellow",
      );
    }
    if (attempt.finalOutput) {
      inspectorLine(rows, "  └─ Attempt output", "cyan");
      inspectorMultiline(
        rows,
        "       ",
        full ? safeString(attempt.finalOutput) : clip(oneLine(attempt.finalOutput), 260),
        { color: "gray", dim: true },
      );
    }
    if (full) {
      if (attempt.submittedToolOutput) {
        inspectorObject(rows, "     submitted  ", attempt.submittedToolOutput, {
          full: true,
          color: "gray",
        });
      }
      if (attempt.normalizedFinalOutput) {
        inspectorObject(rows, "     normalized ", attempt.normalizedFinalOutput, {
          full: true,
          color: "gray",
        });
      }
      const extra = attemptExtra(attempt);
      if (Object.keys(extra).length) {
        inspectorObject(rows, "     extra      ", extra, {
          full: true,
          color: "gray",
        });
      }
    }
  });

  inspectorSection(rows, "Final result", "", isNoReply(t) ? "red" : "green");
  if (isNoReply(t)) {
    inspectorLine(rows, "  └─ 已读不回", "red");
  } else if (finalMessages.length) {
    finalMessages.forEach((message, index) => {
      const last = index === finalMessages.length - 1;
      inspectorLine(
        rows,
        `  ${last ? "└─" : "├─"} ${message.type || "text"}  ${message.text || ""}`,
        "green",
      );
      inspectorLine(
        rows,
        `  ${last ? "  " : "│ "}   delay ${fmtDelay(message.delayMs)} · ${message.sendStatus || "planned"}`,
        "gray",
        true,
      );
      if (full) {
        const extra = Object.fromEntries(
          Object.entries(message).filter(([key]) => (
            !["type", "text", "delayMs", "sendStatus"].includes(key)
          )),
        );
        if (Object.keys(extra).length) {
          inspectorObject(rows, "       meta  ", extra, { full: true, color: "gray" });
        }
      }
    });
  } else {
    inspectorLine(rows, "  └─ 无输出", "red");
  }

  if (guardEvents.length) {
    inspectorLine(rows, `  Guards  ${guardEvents.length}`, "yellow");
    guardEvents.forEach((event, index) => {
      inspectorLine(
        rows,
        `    ${index === guardEvents.length - 1 ? "└─" : "├─"} ${event.type || safeString(event)}`,
        "yellow",
      );
      if (full && typeof event === "object") {
        const detail = { ...event };
        delete detail.type;
        if (Object.keys(detail).length) {
          inspectorObject(rows, "       ", detail, { full: true, color: "gray" });
        }
      }
    });
  }

  if (full && t.finalPlan) {
    inspectorObject(rows, "  Final plan  ", t.finalPlan, { full: true, color: "gray" });
  }
  if (full && t.finalOutput) {
    inspectorObject(rows, "  Final output  ", t.finalOutput, {
      full: true,
      color: "gray",
    });
  }
  if (t.error) inspectorObject(rows, "  Error  ", t.error, { full: true, color: "red" });

  const otherFields = Object.fromEntries(
    Object.entries(t).filter(([key]) => !TRACE_TOP_LEVEL_FIELDS.has(key)),
  );
  if (Object.keys(otherFields).length) {
    inspectorSection(
      rows,
      "Other fields",
      `${Object.keys(otherFields).length} fields`,
      "yellow",
    );
    inspectorObject(rows, "  ", otherFields, {
      full,
      color: "gray",
    });
  }

  inspectorLine(rows, "", "gray", true);
  inspectorLine(
    rows,
    "  完整数据始终保留在此 trace 中；按 x 查看逐字段原始 JSON。",
    "gray",
    true,
  );
  return rows;
}

const PROACTIVE_REASON_TEXT = {
  agent_decision: "Agent 决定下次检查",
  awaiting_reply_decision: "等待当前对话决策",
  awaiting_retry_reply_decision: "等待重试对话决策",
  bootstrap: "服务启动后的首次检查",
  conversation_in_progress: "当前仍在对话或投递",
  disabled: "主动消息已关闭",
  reply_decision: "回复完成后重新安排",
  resume_reassess: "重启后重新评估",
  resume_saved_schedule: "恢复上次保存的计划",
  retry_reply_decision: "重试回复后重新安排",
  technical_circuit_open: "连续技术异常，已延长重试间隔",
  technical_retry: "技术异常后重试",
};

const PROACTIVE_EVENT_TEXT = {
  scheduled: "安排下次检查",
  paused: "暂停调度",
  skipped: "跳过本次检查",
  superseded: "被用户新消息打断",
  decision_started: "开始主动决策",
  decision_completed: "主动决策完成",
  decision_failed: "主动决策失败",
  delivery_enqueued: "主动消息已入队",
  delivery_started: "开始投递",
  delivery_delivered: "投递完成",
  delivery_failed: "投递失败",
  delivery_canceled: "投递已取消",
  message_deferred: "新消息暂存",
  message_still_deferred: "消息继续暂存",
  message_admitted: "新消息已进入判断",
  message_processing_started: "开始处理积累消息",
  message_retry_scheduled: "消息处理技术失败，已重试",
  message_processing_failed: "消息处理最终失败",
  attention_updated: "生活注意力已更新",
  attention_timing_shifted: "注意力时间随实际送达校正",
  attention_legacy_repaired: "旧注意力竞态已修复",
  attention_policy_migration: "等待消息进入新版注意力评估",
};

function fmtDateTime(iso) {
  if (!iso) return "—";
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return "—";
  return value.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function fmtRemaining(target, now = Date.now()) {
  const value = new Date(target || 0).getTime();
  if (!Number.isFinite(value)) return "";
  const diff = value - Number(now || Date.now());
  if (diff <= 0) return "已到期，等待执行";
  const minutes = Math.floor(diff / 60_000);
  if (minutes >= 24 * 60) return `还有 ${Math.floor(minutes / 1440)}天${Math.floor((minutes % 1440) / 60)}小时`;
  if (minutes >= 60) return `还有 ${Math.floor(minutes / 60)}小时${minutes % 60}分`;
  if (minutes >= 1) return `还有 ${minutes}分`;
  return `还有 ${Math.max(1, Math.ceil(diff / 1000))}秒`;
}

function proactiveReason(reason = "") {
  return PROACTIVE_REASON_TEXT[reason] || String(reason || "未记录");
}

function proactiveEventColor(event = {}) {
  if (event.level === "error" || /failed/.test(event.type || "")) return "red";
  if (event.level === "warn" || /skipped|canceled|superseded|paused|deferred/.test(event.type || "")) return "yellow";
  if (/completed|delivered|enqueued|admitted|updated/.test(event.type || "")) return "green";
  if (/started/.test(event.type || "")) return "cyan";
  return "gray";
}

function notificationPolicyText(mode = "", recheckAfterMs = 0) {
  if (mode === "suppressed") return "普通通知暂不打断";
  const delay = Number(recheckAfterMs || 0);
  return delay > 0 ? `普通通知可打断 · ${fmtMs(delay)} 后再看` : "普通通知可及时进入注意";
}

function proactiveEventSummary(event = {}) {
  const payload = event.payload || {};
  switch (event.type) {
    case "scheduled":
      return `${proactiveReason(payload.reason)} → ${fmtDateTime(payload.nextAt)} (${fmtRemaining(payload.nextAt)})${
        payload.technicalFailureCount
          ? ` · 连续失败 ${payload.technicalFailureCount} 次${payload.circuitOpen ? " · 熔断中" : ""}`
          : ""
      }`;
    case "paused":
      return proactiveReason(payload.reason);
    case "skipped":
      return `${proactiveReason(payload.reason)}${payload.phase ? ` · ${payload.phase}` : ""}`;
    case "superseded":
      return `${proactiveReason(payload.reason)} · 取消 ${Number(payload.canceledDeliveries || 0)} 条待发消息`;
    case "decision_started":
      return `generation ${payload.generation ?? "—"}`;
    case "decision_completed":
      return `${payload.noReply
        ? `决定不发 · 下次 ${fmtMs(payload.nextCheckAfterMs)} 后检查`
        : `决定发送 ${Number(payload.messageCount || 0)} 条 · 下次 ${fmtMs(payload.nextCheckAfterMs)} 后检查`} · ${payload.attentionMode === "away" ? "暂不关注新消息" : "可能及时关注新消息"} · ${notificationPolicyText(payload.notificationMode, payload.incomingRecheckAfterMs)}`;
    case "decision_failed":
      return `${payload.error || "未知错误"}${
        payload.technicalFailureCount
          ? ` · 连续失败 ${payload.technicalFailureCount} 次 · ${fmtMs(payload.retryDelayMs)} 后重试${payload.circuitOpen ? " · 熔断中" : ""}`
          : ""
      }`;
    case "delivery_enqueued":
      return `${Number(payload.count || 0)} 条消息进入持久化队列`;
    case "delivery_started":
      return `${payload.messageType || "text"} ${clip(oneLine(payload.messageText), 90)} · 计划 ${fmtDateTime(payload.dueAt)}`;
    case "delivery_delivered":
      return `${payload.messageType || "text"} ${clip(oneLine(payload.messageText), 90)} · ${fmtDateTime(payload.deliveredAt)}`;
    case "delivery_failed":
      return payload.error || "未知错误";
    case "delivery_canceled":
      return `${payload.reason || "已取消"} · ${clip(oneLine(payload.messageText), 90)}`;
    case "message_deferred":
      return `${payload.messageId || "消息"} → ${fmtDateTime(payload.dueAt)} (${fmtRemaining(payload.dueAt)})${payload.notificationRecheck ? " · 新消息通知触发提前再看" : payload.notificationMode === "suppressed" ? " · 普通通知暂不打断" : " · 等待自然检查"}`;
    case "message_still_deferred":
      return `${payload.jobId || "任务"} → ${fmtDateTime(payload.dueAt)} (${fmtRemaining(payload.dueAt)})${payload.notificationRecheck ? " · 等待通知再看机会" : " · 等待自然检查"}`;
    case "message_admitted":
      return `${payload.messageId || "消息"} · job:${payload.jobId || "—"}`;
    case "message_processing_started":
      return `${Number(payload.messageCount || 0)} 条 · 已等待 ${fmtMs(payload.waitedMs || 0)}${payload.attentionReason === "attention_notification_recheck" ? " · 新消息通知触发本次查看" : payload.attentionReason === "attention_window_elapsed" ? " · 自然检查到期" : ""} · job:${payload.jobId || "—"}`;
    case "message_retry_scheduled":
      return `${payload.error || "未知技术错误"} · 第 ${Number(payload.attempts || 0)} / ${Number(payload.maxAttempts || 0)} 次 · ${fmtDateTime(payload.dueAt)} 重试 · job:${payload.jobId || "—"}`;
    case "message_processing_failed":
      return `${payload.error || "未知技术错误"} · 已用尽 ${Number(payload.attempts || 0)} 次处理机会 · job:${payload.jobId || "—"}`;
    case "attention_updated":
      return `${payload.evaluationKind === "system_reassessment" ? "系统评估（非人物行为证据） · " : ""}${payload.attentionMode === "away" ? "暂不关注新消息" : "可能及时关注新消息"}${payload.attentionTargetMode !== payload.attentionMode ? ` → ${fmtDateTime(payload.attentionTransitionAt)} 后${payload.attentionTargetMode === "away" ? "暂不关注" : "可能及时关注"}` : ""} · ${notificationPolicyText(payload.notificationMode, payload.incomingRecheckAfterMs)} · 下次检查 ${fmtDateTime(payload.attentionUntil)} · ${clip(oneLine(payload.lifeState), 90)}`;
    case "attention_timing_shifted":
      return `随最后一条实际送达顺延 ${fmtMs(payload.shiftMs || 0)} · 过渡 ${fmtDateTime(payload.attentionTransitionAt)} · 检查 ${fmtDateTime(payload.attentionUntil)}`;
    case "attention_legacy_repaired":
      return `释放 ${Number(payload.releasedJobs || 0)} 个错误暂存任务 · 最后送达 ${fmtDateTime(payload.lastDeliveredAt)}`;
    case "attention_policy_migration":
      return `释放 ${Number(payload.releasedJobs || 0)} 个等待任务，由人物重新决定通知再看策略`;
    default:
      return clip(oneLine(payload), 140);
  }
}

function proactiveDeliveryStatus(row = {}) {
  const map = {
    pending: { label: "待发送", icon: "○", color: "yellow" },
    delivering: { label: "投递中", icon: "●", color: "cyan" },
    delivered: { label: "已送达", icon: "✓", color: "green" },
    failed: { label: "失败", icon: "✗", color: "red" },
    canceled: { label: "已取消", icon: "×", color: "yellow" },
  };
  return map[row.status] || { label: row.status || "未知", icon: "·", color: "gray" };
}

export function buildProactiveRows(proactive = {}, { full = false, now = Date.now() } = {}) {
  const rows = [];
  const schedule = proactive.schedule || null;
  const events = Array.isArray(proactive.events) ? proactive.events : [];
  const deliveries = Array.isArray(proactive.deliveries) ? proactive.deliveries : [];
  const traces = Array.isArray(proactive.traces) ? proactive.traces : [];
  const life = proactive.life || null;
  const transitionMs = new Date(life?.attentionTransitionAt || "").getTime();
  const transitionReached = Number.isFinite(transitionMs) && transitionMs <= now;
  const effectiveAttentionMode = transitionReached
    ? (life?.attentionTargetMode || life?.attentionMode)
    : life?.attentionMode;

  rows.push({ text: "◆ 当前生活与消息注意力", color: "cyan" });
  if (!life) {
    rows.push({ text: "  尚未形成生活状态", color: "gray", dim: true });
  } else {
    rows.push({
      text: `  状态  ${effectiveAttentionMode === "away" ? "暂不关注新消息" : "可能及时关注新消息"}`,
      color: effectiveAttentionMode === "away" ? "yellow" : "green",
    });
    if (!transitionReached && life.attentionTargetMode && life.attentionTargetMode !== life.attentionMode) {
      rows.push({
        text: `  过渡  ${fmtDateTime(life.attentionTransitionAt)} → ${life.attentionTargetMode === "away" ? "暂不关注" : "可能及时关注"}`,
        color: "yellow",
      });
    }
    rows.push({ text: `  检查  ${fmtDateTime(life.attentionUntil)} · ${fmtRemaining(life.attentionUntil, now)}`, color: "white" });
    rows.push({
      text: `  通知策略  ${notificationPolicyText(life.notificationMode, life.incomingRecheckAfterMs)}`,
      color: life.notificationMode === "suppressed" ? "yellow" : "green",
    });
    if (life.lastLifeEvaluation?.evaluatedAt) {
      rows.push({
        text: `  更新源  ${life.lastLifeEvaluation.kind === "system_reassessment" ? "系统评估（非人物行为证据）" : "对话决策"} · ${fmtDateTime(life.lastLifeEvaluation.evaluatedAt)}`,
        color: "gray",
      });
    }
    if (life.lifeEpisode?.startedAt) {
      rows.push({ text: `  片段  ${fmtDateTime(life.lifeEpisode.startedAt)} 开始 · ${life.lifeEpisode.id || ""}`, color: "gray" });
      if (life.lifeEpisode.basis) {
        rows.push({ text: `  依据  ${clip(oneLine(life.lifeEpisode.basis), 160)} [${life.lifeEpisode.certainty || "inferred"}]`, color: "gray" });
      }
    }
    for (const episode of (life.lifeEpisodes || []).slice(-3)) {
      rows.push({
        text: `  已结束  ${fmtDateTime(episode.startedAt)} → ${fmtDateTime(episode.endedAt)} · ${clip(oneLine(episode.summary), 100)} [${episode.certainty || "inferred"}]`,
        color: "gray",
      });
    }
    rows.push({ text: `  轨迹  ${clip(oneLine(life.lifeState), 160)}`, color: "gray" });
  }

  rows.push({ text: "", color: "gray" });
  rows.push({ text: "◆ 当前调度", color: "cyan" });
  if (!schedule) {
    rows.push({ text: "  尚未建立主动消息计划", color: "gray", dim: true });
  } else {
    rows.push({
      text: schedule.nextAt
        ? `  状态  等待检查 · ${fmtDateTime(schedule.nextAt)} · ${fmtRemaining(schedule.nextAt, now)}`
        : "  状态  已暂停",
      color: schedule.nextAt ? "green" : "yellow",
    });
    rows.push({ text: `  原因  ${proactiveReason(schedule.reason)}`, color: "white" });
    if (schedule.technicalFailureCount) {
      rows.push({
        text: `  技术状态  连续失败 ${schedule.technicalFailureCount} 次${schedule.circuitOpen ? " · 熔断中" : ""}`,
        color: "red",
      });
    }
    rows.push({ text: `  更新  ${fmtDateTime(schedule.updatedAt)}`, color: "gray", dim: true });
  }

  const counts = deliveries.reduce((out, row) => {
    out[row.status] = (out[row.status] || 0) + 1;
    return out;
  }, {});
  rows.push({
    text: `  队列  待发 ${counts.pending || 0} · 投递中 ${counts.delivering || 0} · 已送达 ${counts.delivered || 0} · 失败 ${counts.failed || 0} · 取消 ${counts.canceled || 0}`,
    color: counts.failed ? "red" : counts.pending || counts.delivering ? "yellow" : "gray",
  });

  rows.push({ text: "", color: "gray" });
  rows.push({ text: `◆ 主动决策（新→旧 ${traces.length}）`, color: "magenta" });
  if (!traces.length) rows.push({ text: "  暂无 proactive trace", color: "gray", dim: true });
  for (const trace of traces) {
    const status = traceStatus(trace);
    rows.push({
      text: `  ${status.icon} ${fmtDateTime(trace.createdAt)}  ${traceSummary(trace)}  ${fmtMs(trace.durationMs || 0)}  trace:${shortRunId(trace.id || trace.runId)}`,
      color: status.color,
    });
  }

  rows.push({ text: "", color: "gray" });
  rows.push({ text: `◆ 生活、收信、调度与投递事件（新→旧 ${events.length}）`, color: "magenta" });
  if (!events.length) rows.push({ text: "  暂无持久化事件；新版本运行后会从这里开始记录。", color: "gray", dim: true });
  for (const event of events) {
    const color = proactiveEventColor(event);
    const label = PROACTIVE_EVENT_TEXT[event.type] || event.type || "event";
    rows.push({
      text: `  ${fmtDateTime(event.createdAt)}  ${label}  ${proactiveEventSummary(event)}`,
      color,
    });
    if (event.traceId || event.outboxId) {
      rows.push({
        text: `      trace:${event.traceId || "—"}  outbox:${event.outboxId || "—"}`,
        color: "gray",
        dim: true,
      });
    }
    if (full && event.payload && Object.keys(event.payload).length) {
      for (const line of splitDisplayLines(safeString(event.payload), { maxLine: 180 })) {
        rows.push({ text: `      ${line}`, color: "gray", dim: true });
      }
    }
  }

  rows.push({ text: "", color: "gray" });
  rows.push({ text: `◆ 主动消息投递记录（新→旧 ${deliveries.length}）`, color: "magenta" });
  if (!deliveries.length) rows.push({ text: "  暂无主动消息投递记录", color: "gray", dim: true });
  for (const delivery of deliveries) {
    const status = proactiveDeliveryStatus(delivery);
    const message = delivery.message || {};
    const text = message.text || message.transcript || message.type || "";
    const time = delivery.deliveredAt || delivery.dueAt || delivery.updatedAt;
    rows.push({
      text: `  ${status.icon} ${fmtDateTime(time)}  ${status.label}  ${message.type || "text"}  ${clip(oneLine(text), 120)}`,
      color: status.color,
    });
    rows.push({
      text: `      due:${fmtDateTime(delivery.dueAt)}  attempts:${delivery.attempts || 0}  outbox:${delivery.id || "—"}${delivery.error ? `  error:${delivery.error}` : ""}`,
      color: delivery.error ? "red" : "gray",
      dim: !delivery.error,
    });
    if (full) {
      for (const line of splitDisplayLines(safeString({ message, meta: delivery.meta }), { maxLine: 180 })) {
        rows.push({ text: `      ${line}`, color: "gray", dim: true });
      }
    }
  }
  return rows;
}

export function buildRawRows(t = {}) {
  return splitDisplayLines(JSON.stringify(t || {}, null, 2), { maxLine: 180 }).map((line, i) => ({ text: `${String(i + 1).padStart(4)} │ ${line}`, color: "white", dim: false, wrap: "wrap" }));
}
