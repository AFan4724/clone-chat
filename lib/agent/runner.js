import {
  Agent,
  Runner,
} from "@openai/agents";
import { buildConversationContextSnapshot } from "../conversation-state.js";
import { messageToModelText, newId, normalizeMessage } from "../session.js";
import {
  buildBehaviorFrequencyBrief,
  buildReplyTimingGuide,
  pickSticker,
  recallStyleExamples,
} from "../profile.js";
import { renderPrompt } from "../prompt-loader.js";
import { describeRuntimeError } from "../runtime-errors.js";
import {
  attachRecordTimeContext,
  formatElapsedTime,
  getCurrentTimeContext,
} from "../time-context.js";
import { appendAgentTrace, rememberAgentIssue } from "./state.js";
import { buildAgentModel, buildModelSettings, buildRunnerConfig, loadLlmSettings } from "./model.js";
import { createPersonaTools, prepareVoiceMessage } from "./tools.js";
import { loadInnerState, renderInnerStatePrompt } from "../inner-state.js";
import { readVoiceImitationGuide } from "../persona-context.js";

const TECHNICAL_MESSAGE_LIMIT = 12;
const TECHNICAL_DELAY_LIMIT_MS = 24 * 60 * 60_000;

export async function runPersonaAgentTurn({
  text,
  inputMessages = [],
  inputType = "text",
  mode = "reply",
  buildSystem,
  historyCap = 90,
  extraUserPrompt = "",
  attentionContext = {},
  onEvent = null,
} = {}) {
  const startedAt = Date.now();
  const userText = String(text || "").trim();
  const settings = loadLlmSettings();
  const runId = newId("run");
  const runtimeEvents = [];
  const emit = createAgentRunEmitter({
    onEvent,
    runtimeEvents,
    runId,
    startedAt,
    settings,
    mode,
    inputType,
    userText,
  });
  const plan = buildTurnPlan(userText, { mode, inputType });
  emit("start", "开始决策", {
    plan,
    preview: clipForPrompt(userText.replace(/\n/g, " / "), 160),
  });
  // DeepSeek/MiMo 均已实测支持原生 function calling(2026-07-05 端到端验证过完整工具循环);
  // LLM_AGENT_TOOLS=0 可退回旧的单发兼容模式。
  const toolsEnabled = String(process.env.LLM_AGENT_TOOLS ?? "1") !== "0";
  const sdkPrompt = buildSdkAgentPrompt(plan, { toolsEnabled });
  const system = buildSystem(userText, sdkPrompt);
  const currentTime = getCurrentTimeContext();
  const inputReceiptContext = buildInputReceiptContext({
    inputMessages,
    userText,
    inputType,
    mode,
    currentTime,
    attentionContext,
  });
  const behaviorBrief = buildBehaviorFrequencyBrief();
  const automaticStyleEvidence = mode === "reply" && userText
    ? recallStyleExamples(userText, 3)
    : "";
  const conversationContext = buildConversationContextSnapshot({
    limit: Math.max(12, Math.min(40, Number(historyCap) || 28)),
  });
  emit("context", "上下文已构建", {
    currentTime: currentTime?.localDateTimeText || "",
    inputOldestAgeMs: inputReceiptContext?.oldestAgeMs || 0,
    inputOldestAgeText: inputReceiptContext?.oldestAgeText || "",
    inputDelayed: Boolean(inputReceiptContext?.delayed),
    activeTopic: conversationContext?.activeTopic || "",
    relationshipMood: conversationContext?.relationshipMood || "",
    recentMessages: conversationContext?.recentMessages?.length || 0,
    lastTurns: conversationContext?.lastTurns?.length || 0,
    openLoops: conversationContext?.openLoops?.length || 0,
  });
  const trace = {
    kind: "openai_agents_sdk_turn",
    runId,
    provider: settings.provider,
    model: settings.model,
    requestPolicy: buildRequestPolicy(settings),
    mode,
    inputType,
    userText,
    plan,
    currentTime,
    inputReceiptContext,
    behaviorBrief,
    automaticStyleEvidence: clipForPrompt(automaticStyleEvidence, 2200),
    conversationContext: compactConversationContext(conversationContext),
    runtimeEvents,
    attempts: [],
  };

  const baseTools = toolsEnabled ? createPersonaTools() : [];
  const tools = instrumentTools(baseTools, emit);
  emit("tools", toolsEnabled ? "工具已加载" : "工具已禁用", {
    enabled: toolsEnabled,
    count: tools.length,
    names: tools.map((t) => t.name).slice(0, 40),
  });
  const agent = createPersonaAgent({ system, settings, tools });
  const runner = new Runner(buildRunnerConfig(settings));
  const input = buildAgentInput({
    userText,
    inputType,
    mode,
    plan,
    extraUserPrompt,
    conversationContext,
    currentTime,
    inputReceiptContext,
    behaviorBrief,
    automaticStyleEvidence,
  });
  const runContext = {
    userText,
    inputType,
    mode,
    plan,
    historyCap,
    currentTime,
    inputReceiptContext,
    behaviorBrief,
    automaticStyleEvidence,
    conversationContext,
  };

  let finalOutput = "";
  let finalPlan = null;
  let result = null;
  let guardRetry = false;
  let guardFailed = false;
  let lastGuardFailure = null;
  let lastBadOutput = "";
  let compatibilityContext = "";
  const outputNormalizationEvents = [];
  // mimo 靠重试消化思考模式的格式抖动;ollama 本地模型不花钱且更弱,同样给足重试额度
  const maxAttempts = ["mimo", "ollama"].includes(settings.provider) ? 5 : 2;
  emit("model:ready", "Agent 已创建,准备进入模型循环", {
    maxAttempts,
    maxTurns: toolsEnabled ? 12 : 1,
    modelSettings: sanitizeTraceContent(buildModelSettings(settings)),
    requestPolicy: buildRequestPolicy(settings),
  });
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptInput = attempt === 1
      ? input
      : `${input}${compatibilityContext ? `\n\n${compatibilityContext}` : ""}\n\n${renderPrompt("agent/retry-output.md", {
        reason: lastGuardFailure ? JSON.stringify(lastGuardFailure) : "unknown",
        lastOutput: clipForPrompt(lastBadOutput, 1800),
      })}`;
    try {
      emit("attempt:start", `尝试 #${attempt}: 发送模型`, {
        attempt,
        inputChars: attemptInput.length,
        maxTurns: toolsEnabled ? 12 : 1,
      });
      result = await runner.run(agent, attemptInput, {
        context: { ...runContext, attempt },
        maxTurns: toolsEnabled ? 12 : 1,
        toolNotFoundBehavior: "return_error_to_model",
      });
      const compactItems = compactRunItems(result.newItems);
      const rawFinalOutput = normalizeFinalOutput(result.finalOutput);
      const submittedToolOutput = extractSubmitMessagePlanOutput(result.newItems);
      finalOutput = normalizePlanJsonOutput(submittedToolOutput || rawFinalOutput);
      emit("attempt:items", `尝试 #${attempt}: 模型循环结束`, {
        attempt,
        itemCount: result.newItems?.length || 0,
        toolCalls: compactItems
          .filter((item) => item.type === "tool_call_item" && item.name)
          .map((item) => item.name)
          .slice(0, 20),
      });
      emit("model:output", `尝试 #${attempt}: 收到最终输出`, {
        attempt,
        outputChars: rawFinalOutput.length,
        usedSubmitTool: Boolean(submittedToolOutput),
        preview: clipForPrompt(rawFinalOutput.replace(/\s+/g, " "), 500),
      });
      if (finalOutput !== rawFinalOutput) {
        outputNormalizationEvents.push({
          type: submittedToolOutput ? "used_submit_message_plan_tool_output" : "stripped_non_json_wrapper",
          attempt,
          preview: clipForPrompt(rawFinalOutput, 240),
        });
        emit("output:normalize", submittedToolOutput ? "使用 submit_message_plan 工具输出" : "剥离非 JSON 包装", {
          attempt,
          normalizedPreview: clipForPrompt(finalOutput.replace(/\s+/g, " "), 400),
        });
      }
      trace.attempts.push({
        attempt,
        finalOutput: rawFinalOutput,
        submittedToolOutput: submittedToolOutput ? clipForPrompt(submittedToolOutput, 2000) : undefined,
        normalizedFinalOutput: finalOutput !== rawFinalOutput ? finalOutput : undefined,
        outputGuardrails: compactGuardrails(result.outputGuardrailResults),
        items: compactItems,
      });
      const localCheck = checkFinalOutput(finalOutput, userText, plan);
      trace.attempts[trace.attempts.length - 1].localGuard = localCheck;
      emit(localCheck.ok ? "guard:pass" : "guard:fail", localCheck.ok ? `尝试 #${attempt}: 本地校验通过` : `尝试 #${attempt}: 本地校验失败`, {
        attempt,
        guard: localCheck,
      });
      if (!localCheck.ok) {
        lastGuardFailure = localCheck;
        lastBadOutput = rawFinalOutput;
        const pseudoToolCall = parsePseudoToolCall(rawFinalOutput);
        if (pseudoToolCall && attempt < maxAttempts) {
          emit("tool:pseudo", "检测到文本伪工具调用,执行兼容层", {
            attempt,
            tool: pseudoToolCall.name,
            args: sanitizeTraceContent(pseudoToolCall.args || {}),
          });
          const toolOutput = await invokePseudoTool(tools, pseudoToolCall, runContext);
          trace.attempts[trace.attempts.length - 1].pseudoToolCall = {
            name: pseudoToolCall.name,
            args: pseudoToolCall.args,
            output: clipForPrompt(toolOutput, 2000),
          };
          compatibilityContext += renderPseudoToolObservation(pseudoToolCall, toolOutput);
          outputNormalizationEvents.push({ type: "mimo_text_tool_call_emulated", attempt, name: pseudoToolCall.name });
          guardRetry = true;
          emit("retry", "伪工具调用已写入兼容上下文,准备重试", { attempt, nextAttempt: attempt + 1 });
          continue;
        }
        if (attempt < maxAttempts) {
          guardRetry = true;
          emit("retry", "输出不合格,准备重试", { attempt, nextAttempt: attempt + 1, reason: localCheck.reason });
          continue;
        }
        guardFailed = true;
        emit("guard:failed", "已用尽重试次数,本轮失败", { attempt, reason: localCheck.reason });
        break;
      }
      finalPlan = parseAgentMessagePlan(finalOutput);
      emit("plan:parsed", "消息计划解析成功", {
        attempt,
        noReply: Boolean(finalPlan.noReply),
        messageCount: finalPlan.messages?.length || 0,
        lifeStateChars: finalPlan.lifeState.length,
        lifeTransition: finalPlan.lifeTransition,
        elapsedLifeEpisodes: finalPlan.elapsedLifeEpisodes.length,
        attentionMode: finalPlan.attentionMode,
        notificationMode: finalPlan.notificationMode,
        attentionStartsAfterMs: finalPlan.attentionStartsAfterMs,
        incomingRecheckAfterMs: finalPlan.incomingRecheckAfterMs,
      });
      break;
    } catch (err) {
      const errorDetails = describeRuntimeError(err);
      trace.attempts.push({
        attempt,
        error: String(err?.message || err),
        errorDetails,
        isGuard: false,
      });
      trace.error = String(err?.message || err);
      trace.errorDetails = errorDetails;
      emit("error", "Agent 运行异常", {
        attempt,
        error: String(err?.message || err),
        errorDetails,
        requestPolicy: buildRequestPolicy(settings),
      });
      appendAgentTrace({ ...trace, durationMs: Date.now() - startedAt });
      throw err;
    }
  }

  if (!finalPlan) {
    emit("final:failed", "Agent 连续多次没有给出合格输出", { finalOutput });
    appendAgentTrace({
      ...trace,
      finalOutput,
      guardEvents: [{ type: "no_code_fallback_agent_failed" }],
      durationMs: Date.now() - startedAt,
    });
    const error = new Error("Agent 连续多次没有给出合格输出；已拒绝使用代码硬编码 fallback，请查看 /api/agent/state 或 data/chat-runtime.db 的 agent_traces");
    error.code = "AGENT_PLAN_INVALID";
    error.retryable = true;
    throw error;
  }
  emit("materialize:start", "开始把计划转成真实消息", {
    messageCount: finalPlan.messages?.length || 0,
    noReply: Boolean(finalPlan.noReply),
  });
  const plannedMessages = await materializeAgentMessagePlan(finalPlan, userText);
  emit("materialize:done", "消息物料化完成", {
    messageCount: plannedMessages.length,
    messages: compactMessages(plannedMessages),
  });
  const guard = guardPersonaMessages(plannedMessages, userText, plan);
  emit("life-state:ready", "当前生活轨迹已形成，等待本轮决策被运行时接纳", {
    lifeStateChars: finalPlan.lifeState.length,
    lifeTransition: finalPlan.lifeTransition,
    elapsedLifeEpisodes: finalPlan.elapsedLifeEpisodes.length,
    attentionMode: finalPlan.attentionMode,
    notificationMode: finalPlan.notificationMode,
    attentionStartsAfterMs: finalPlan.attentionStartsAfterMs,
    incomingRecheckAfterMs: finalPlan.incomingRecheckAfterMs,
    nextCheckAfterMs: finalPlan.nextCheckAfterMs,
  });
  if (guardRetry) guard.events.push({ type: "sdk_guard_retry" });
  if (guardFailed) guard.events.push({ type: "sdk_guard_failed_no_code_fallback" });
  guard.events.push(...outputNormalizationEvents);
  if (!guard.messages.length) {
    if (finalPlan.noReply) {
      // 本轮明确决定不回复；记录 trace，但不创建投递消息。
      emit("final:noreply", "最终决定: 已读不回", {
        guardEvents: [...guard.events, { type: "no_reply_decision" }],
      });
      const traceId = appendAgentTrace({
        ...trace,
        finalOutput,
        finalPlan,
        finalMessages: [],
        guardEvents: [...guard.events, { type: "no_reply_decision" }],
        durationMs: Date.now() - startedAt,
      });
      emit("trace:saved", "决策 trace 已写入", { traceId });
      return {
        messages: [],
        noReply: true,
        traceId,
        plan: {
          ...plan,
          nextCheckAfterMs: finalPlan.nextCheckAfterMs,
          lifeState: finalPlan.lifeState,
          lifeTransition: finalPlan.lifeTransition,
          elapsedLifeEpisodes: finalPlan.elapsedLifeEpisodes,
          attentionMode: finalPlan.attentionMode,
          notificationMode: finalPlan.notificationMode,
          attentionStartsAfterMs: finalPlan.attentionStartsAfterMs,
          incomingRecheckAfterMs: finalPlan.incomingRecheckAfterMs,
          framework: "openai-agents-sdk",
          provider: settings.provider,
          model: settings.model,
        },
        rawResult: result,
      };
    }
    emit("final:empty", "Agent 有输出但消息规划为空", { guardEvents: guard.events });
    appendAgentTrace({
      ...trace,
      finalOutput,
      guardEvents: [...guard.events, { type: "message_planning_empty_no_code_fallback" }],
      durationMs: Date.now() - startedAt,
    });
    const error = new Error("Agent 有输出但消息规划为空；已拒绝使用代码硬编码 fallback，请查看 /api/agent/state 或 data/chat-runtime.db 的 agent_traces");
    error.code = "AGENT_PLAN_EMPTY";
    error.retryable = true;
    throw error;
  }

  if (guard.events.length) {
    rememberAgentIssue({ mode, userText, events: guard.events, final: compactMessages(guard.messages) });
  }

  emit("final:messages", `最终决定: 发送 ${guard.messages.length} 条消息`, {
    messages: compactMessages(guard.messages),
    guardEvents: guard.events,
  });
  const traceId = appendAgentTrace({
    ...trace,
    finalOutput,
    finalPlan,
    finalMessages: compactMessages(guard.messages),
    guardEvents: guard.events,
    durationMs: Date.now() - startedAt,
  });
  emit("trace:saved", "决策 trace 已写入", { traceId });

  return {
    messages: guard.messages,
    noReply: false,
    traceId,
    plan: {
      ...plan,
      nextCheckAfterMs: finalPlan.nextCheckAfterMs,
      lifeState: finalPlan.lifeState,
      lifeTransition: finalPlan.lifeTransition,
      elapsedLifeEpisodes: finalPlan.elapsedLifeEpisodes,
      attentionMode: finalPlan.attentionMode,
      notificationMode: finalPlan.notificationMode,
      attentionStartsAfterMs: finalPlan.attentionStartsAfterMs,
      incomingRecheckAfterMs: finalPlan.incomingRecheckAfterMs,
      framework: "openai-agents-sdk",
      provider: settings.provider,
      model: settings.model,
    },
    rawResult: result,
  };
}

function createAgentRunEmitter({
  onEvent,
  runtimeEvents,
  runId,
  startedAt,
  settings,
  mode,
  inputType,
  userText,
}) {
  let seq = 0;
  return function emit(stage, message, extra = {}) {
    const event = {
      runId,
      seq: ++seq,
      at: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      provider: settings?.provider || "",
      model: settings?.model || "",
      mode,
      inputType,
      userText: clipForPrompt(userText.replace(/\n/g, " / "), 180),
      stage,
      level: eventLevelForStage(stage),
      message,
      ...sanitizeTraceContent(extra || {}),
    };
    const compact = compactRuntimeEvent(event);
    runtimeEvents.push(compact);
    if (runtimeEvents.length > 160) runtimeEvents.splice(0, runtimeEvents.length - 160);
    if (typeof onEvent === "function") {
      try {
        onEvent(event);
      } catch {
        // 监控日志不能影响 Agent 正常运行
      }
    }
  };
}

function eventLevelForStage(stage = "") {
  if (/error|failed|fail/.test(stage)) return "error";
  if (/retry|guard:fail|empty|pseudo/.test(stage)) return "warn";
  if (/final|trace:saved|guard:pass|done|parsed/.test(stage)) return "ok";
  return "info";
}

function compactRuntimeEvent(event = {}) {
  const extra = { ...event };
  delete extra.plan;
  delete extra.modelSettings;
  return sanitizeTraceContent({
    ...extra,
    preview: clipForPrompt(extra.preview || "", 500),
    output: clipForPrompt(extra.output || "", 700),
    input: clipForPrompt(extra.input || "", 500),
  });
}

function instrumentTools(tools = [], emit = null) {
  if (typeof emit !== "function") return tools;
  return tools.map((item) => {
    if (!item || typeof item.invoke !== "function") return item;
    const originalInvoke = item.invoke.bind(item);
    return {
      ...item,
      invoke: async (...args) => {
        const startedAt = Date.now();
        const input = args.length > 1 ? args[1] : "";
        emit("tool:start", `调用工具 ${item.name}`, {
          tool: item.name,
          input: clipForPrompt(contentToText(input).replace(/\s+/g, " "), 500),
        });
        try {
          const output = await originalInvoke(...args);
          emit("tool:done", `工具完成 ${item.name}`, {
            tool: item.name,
            toolMs: Date.now() - startedAt,
            ok: !looksLikeToolFailure(output),
            output: clipForPrompt(contentToText(output).replace(/\s+/g, " "), 700),
          });
          return output;
        } catch (err) {
          emit("tool:error", `工具异常 ${item.name}`, {
            tool: item.name,
            toolMs: Date.now() - startedAt,
            error: String(err?.message || err),
          });
          throw err;
        }
      },
    };
  });
}

function looksLikeToolFailure(output) {
  try {
    const parsed = JSON.parse(contentToText(output));
    return parsed?.ok === false;
  } catch {
    return false;
  }
}

function createPersonaAgent({ system, settings, tools = createPersonaTools() }) {
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const modelSettings = buildModelSettings(settings);
  if (!hasTools) {
    modelSettings.parallelToolCalls = false;
    delete modelSettings.toolChoice;
  }
  return new Agent({
    name: "PersonaAgent",
    instructions: system,
    model: buildAgentModel(settings),
    modelSettings,
    tools,
    // 不使用 SDK hard tripwire 拦截最终输出，因为它会把 DeepSeek 的坏 JSON 原文吞掉，
    // 导致第二轮无法按原文修复。这里改成本地 soft guard：先拿 finalOutput，再校验并重跑。
    outputGuardrails: [],
    ...(hasTools ? { toolUseBehavior: { stopAtToolNames: ["submit_message_plan"] } } : {}),
    resetToolChoice: true,
  });
}

export function checkFinalOutput(output, userText, plan = {}) {
  const text = String(output || "").trim();
  if (!text) return { ok: false, reason: "empty" };
  try {
    const toolFailure = JSON.parse(text);
    if (toolFailure?.ok === false && String(toolFailure?.error || "").trim()) {
      return {
        ok: false,
        reason: "submit_message_plan_failed",
        error: String(toolFailure.error).trim(),
      };
    }
  } catch {}
  let parsed;
  try {
    parsed = parseAgentMessagePlan(text);
  } catch (err) {
    return { ok: false, reason: "invalid_message_plan_json", error: String(err.message || err) };
  }
  const validation = validateAgentMessagePlan(parsed, userText, plan);
  if (!validation.ok) return validation;
  if (/我是AI|作为AI|系统|任务|prompt|模型/.test(text)) {
    return { ok: false, reason: "assistant_meta_leak" };
  }
  return { ok: true };
}

export function buildTurnPlan(userText, { mode = "reply", inputType = "text" } = {}) {
  const intent = inferIntent({ mode });
  return {
    framework: "openai-agents-sdk",
    mode,
    inputType,
    intent,
    maxMessages: TECHNICAL_MESSAGE_LIMIT,
  };
}

function buildSdkAgentPrompt(plan, { toolsEnabled = true } = {}) {
  const attentionContinuityRule = renderPrompt("agent/attention-continuity.md");
  if (!toolsEnabled) {
    return [
      "# Chat Completions 兼容模式",
      "",
      "你正在作为 PersonaAgent 处理聊天消息。",
      "当前 provider 不使用 OpenAI Responses API 工具循环，所以本轮不要调用工具、不要输出 <tool_call>、不要输出 <function=...>、不要假装调用 submit_message_plan。",
      "你必须直接输出最终消息计划 JSON，格式严格为:",
      `{"messages":[{"type":"text","text":"消息内容","stickerLabel":"","delaySeconds":12,"sendStatus":"typing","duration":0,"voiceIntent":{}}],"noReply":false,"nextCheckAfterMs":3600000,"lifeState":"按当前时间推断的生活节奏与可联系性，不编造具体外部事件","lifeTransition":"continue","elapsedLifeEpisodes":[],"attentionMode":"reachable","notificationMode":"interruptible","attentionStartsAfterMs":0,"incomingRecheckAfterMs":0}`,
      "",
      "要求:",
      "- 回不回本身也是你的决定。明确不回时输出空 messages 和 noReply=true；模型或工具失败不能当成沉默。",
      "- nextCheckAfterMs 每轮必填，范围 60000 到 604800000，表示目标注意力状态生效后，隔多久才可能再次看手机并重新判断；不是睡眠时长。",
      "- lifeState 每轮必填：根据当前真实时间、上一版快照、历史活跃时段和实际经过时间，重新描述当前生活节奏与可联系性；它是内部推断，不能编造具体外部事件。",
      "- lifeTransition 每轮必填：仍是同一段生活就填 continue；只有时间和上下文支持进入新片段时才填 transition，不能每轮随机切换。",
      "- elapsedLifeEpisodes 每轮必填：没有跨片段变化时填 []。空白时间里若推断出已经结束的生活片段，按 ISO 时间、依据和 certainty 记录；用户本轮的询问不能反向证明人物经历过对应事件。",
      "- attentionMode 每轮必填：reachable 表示当前区间内新消息可能及时被注意；away 表示新消息先保存，等待自然检查或通知触发的提前再看。它只描述注意力，不代表固定生活原因。",
      "- notificationMode 每轮必填：interruptible 表示普通消息通知可能使 away 提前重新查看；suppressed 表示普通通知不打断，只等待自然检查。准备休息不自动等于 suppressed。",
      attentionContinuityRule,
      "- 先理解【连续对话上下文】和【事实边界提醒】，再决定回复。",
      "- 是否具体、是否简短、是否追问、是否 voice/sticker/text，都由你根据用户原话、上下文、行为频率和当下情绪自己判断。",
      "- delaySeconds 的单位是秒：第一条是从现在到送达的等待，后续每条是距上一条送达的等待，由当前状态和真实节奏决定。",
      "- 如果输出 sticker，给出 stickerLabel 即可，系统会从真实表情索引里挑资源。",
      "- 如果输出 voice，给出最终语音转写文本、sendStatus=recording、duration 可填 0 让系统估算。",
      "- 不要解释，不要 markdown，不要代码块，不要说“我想好了”。",
    ].join("\n");
  }
  return renderPrompt("agent/persona-agent.md", {
    intent: plan.intent,
    attentionContinuityRule,
    contentRule: "是否具体、是否简短、是否追问，都由你根据连续上下文和工具结果自己决定；不要让代码规则替你判断。",
    voiceRule: "是否 voice/sticker/text 由你根据用户原话、上下文、习惯工具和当下情绪自己判断；代码只校验格式，不替你决定消息类型。",
  });
}

function buildAgentInput({
  userText,
  inputType,
  mode,
  plan,
  extraUserPrompt,
  conversationContext,
  currentTime,
  inputReceiptContext,
  behaviorBrief,
  automaticStyleEvidence,
}) {
  return renderPrompt("agent/turn-input.md", {
    modeLine: mode === "proactive"
      ? "你现在重新判断是否主动联系我。"
      : "你现在处理此前发来的、此刻才真正注意到的消息；它可能刚发，也可能已经等待了一段时间。",
    inputType,
    intent: plan.intent,
    innerState: renderInnerStatePrompt(),
    voiceImitationGuide: clipForPrompt(readVoiceImitationGuide() || "没有单独的语音模仿说明；只在人物语音配置有效时选择语音。", 5000),
    replyTimingGuide: buildReplyTimingGuide(),
    currentLocalDateTime: currentTime?.localDateTimeText || "",
    currentTimezone: currentTime?.timezone || "",
    currentUtcOffset: currentTime?.utcOffset || "",
    currentTimeJson: clipForPrompt(JSON.stringify(currentTime || {}, null, 2), 1200),
    inputReceiptContext: clipForPrompt(JSON.stringify(inputReceiptContext || {}, null, 2), 3200),
    behaviorBrief: clipForPrompt(behaviorBrief, 4500),
    automaticStyleEvidence: clipForPrompt(
      automaticStyleEvidence || "本轮没有自动匹配样例；需要更多历史证据时按需调用检索工具。",
      2200,
    ),
    conversationContext: clipForPrompt(JSON.stringify(conversationContext || {}, null, 2), 8000),
    undeliveredBlock: renderUndeliveredBlock(conversationContext),
    contentLine: extraUserPrompt ? `任务:${extraUserPrompt}` : `这批消息原文:${userText}`,
  });
}

export function buildInputReceiptContext({
  inputMessages = [],
  userText = "",
  inputType = "text",
  mode = "reply",
  currentTime = getCurrentTimeContext(),
  attentionContext = {},
} = {}) {
  const noticedAt = String(currentTime?.isoUtc || new Date().toISOString());
  if (mode === "proactive") {
    return {
      kind: "system_reassessment",
      noticedAt,
      evidence: {
        newUserMessage: false,
        personaLookedAtPhone: false,
        personaLifeChanged: false,
      },
      note: "本轮由系统定时评估触发，没有新的用户消息。",
    };
  }
  const normalized = (Array.isArray(inputMessages) ? inputMessages : [inputMessages])
    .filter(Boolean)
    .map((raw) => normalizeMessage(raw));
  const source = normalized.length
    ? normalized
    : [normalizeMessage({
        sender: "me",
        type: inputType === "voice" ? "voice" : "text",
        text: userText,
        createdAt: noticedAt,
        time: noticedAt,
      })];
  const noticedMs = new Date(noticedAt).getTime();
  const messages = source.map((message) => {
    const timed = attachRecordTimeContext({
      id: message.id,
      sender: message.sender,
      type: message.type,
      text: messageToModelText(message),
      createdAt: message.createdAt,
      time: message.time || message.createdAt,
    });
    const sentAt = String(timed.createdAt || timed.time || "");
    const sentMs = new Date(sentAt).getTime();
    const ageMs = Number.isFinite(noticedMs) && Number.isFinite(sentMs)
      ? Math.max(0, noticedMs - sentMs)
      : 0;
    return {
      ...timed,
      sentAt,
      noticedAt,
      ageMs,
      ageText: formatElapsedTime(ageMs),
    };
  });
  const oldestAgeMs = Math.max(0, ...messages.map((message) => Number(message.ageMs) || 0));
  const attentionReason = String(attentionContext?.reason || "").trim();
  const noticeSource = {
    attention_notification_recheck: "notification_recheck",
    attention_window_elapsed: "natural_check",
    attention_reachable: "reachable_notification",
    attention_currently_noticing: "conversation_continuation",
    attention_policy_migration: "recovered_policy",
  }[attentionReason] || "message_arrival";
  const noticeInstruction = noticeSource === "notification_recheck"
    ? "上一版状态允许普通消息通知提前带来一次重新查看，本轮只证明人物到此刻才注意到这些消息；它不证明此前一直醒着、一直在线或已经看过消息。"
    : noticeSource === "natural_check"
      ? "这些消息一直保存到自然检查时间才被注意到；不要把等待期间自动解释成睡眠、忙碌或故意忽略。"
      : noticeSource === "conversation_continuation"
        ? "这些消息到达时人物仍在处理当前连续互动，不应把它们机械地隔到下一次生活检查。"
        : "这些消息此刻才进入人物注意；消息送达、通知出现、真正注意和决定回复是不同事件。";
  return {
    kind: "received_user_messages",
    noticedAt,
    messageCount: messages.length,
    oldestAgeMs,
    oldestAgeText: formatElapsedTime(oldestAgeMs),
    delayed: oldestAgeMs >= 60_000,
    delayAcknowledgement: "optional",
    attentionReason,
    noticeSource,
    notificationAt: String(attentionContext?.notificationAt || ""),
    notificationMode: String(attentionContext?.notificationMode || ""),
    noticeInstruction,
    instruction: oldestAgeMs >= 60_000
      ? "这些消息是在发送一段时间后才被人物注意到的。sentAt、noticedAt 和 ageMs 是内部时间事实；消息里的临时状态不能自动视为现在仍成立，处理时间也不能伪装成发送时间。"
      : "这些消息刚刚被人物注意到。仍以各自 sentAt 为事实时间。",
    messages,
  };
}

// 未送达消息不能只埋在 conversationContext JSON 里:那段会被截长,而且模型容易扫过去。
// 单独渲染为紧邻用户消息的区块，确保每轮先处理这些内容。
function renderUndeliveredBlock(conversationContext = {}) {
  const pending = conversationContext?.undeliveredHerMessages;
  const list = Array.isArray(pending?.messages) ? pending.messages : [];
  if (!list.length) return "";
  const lines = list.map((m, i) => {
    const eta = Number.isFinite(Number(m.secondsUntilDelivery)) ? `,约${m.secondsUntilDelivery}秒后送达` : "";
    return `${i + 1}. [${m.type || "text"}] ${m.text || ""}${eta}`;
  });
  return [
    "【还有消息尚未送达】",
    "你上一轮已经决定要发的这些消息,因为发送延迟尚未送达;用户刚发的话是在完全没看到这些内容的前提下说的:",
    ...lines,
    "提交本轮计划之前,你必须先对它们做出明确决定,二选一:",
    "- 它们送达后依然自然 → 让它们照常先到,你的新消息接在后面;别再把同样的意思说一遍。",
    "- 用户刚发的话让它们变得答非所问、尴尬或过时 → 先调用 withdraw_undelivered_messages 撤回,再把该说的重新组织进本轮消息。",
    "不要忽略这些消息,也不要默认用户已经看过。",
  ].join("\n");
}

function inferIntent({ mode }) {
  if (mode === "proactive") return "主动消息，具体内容由 Agent 自行判断";
  return "由 Agent 根据用户原话、连续上下文和工具结果自行判断";
}

export function guardPersonaMessages(messages, userText, plan = {}, observations = {}, habits = {}) {
  const events = [];
  let out = Array.isArray(messages) ? messages.map((m) => ({ ...m, meta: { ...(m.meta || {}) } })) : [];
  return { messages: out, events };
}

function normalizeFinalOutput(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "object") {
    if (typeof value.output === "string") return value.output.trim();
    if (typeof value.text === "string") return value.text.trim();
    return JSON.stringify(value);
  }
  return String(value).trim();
}

function parsePseudoToolCall(output = "") {
  const text = String(output || "").trim();
  if (!text || (!text.includes("<tool_call") && !text.includes("<function="))) return null;
  const name = /<function=([a-zA-Z0-9_:-]+)>/.exec(text)?.[1] || "";
  if (!name) return null;
  const args = {};
  const re = /<parameter=([a-zA-Z0-9_:-]+)>([\s\S]*?)(?=<parameter=|<\/tool_call>|$)/g;
  for (const match of text.matchAll(re)) {
    const key = match[1];
    const value = String(match[2] || "").replace(/<\/parameter>/g, "").trim();
    args[key] = coercePseudoToolValue(value);
  }
  return { name, args };
}

function coercePseudoToolValue(value = "") {
  const text = String(value || "").trim();
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^(true|false)$/i.test(text)) return /^true$/i.test(text);
  return text;
}

async function invokePseudoTool(tools = [], call = {}, runContext = {}) {
  const tool = tools.find((item) => item.name === call.name);
  if (!tool) return JSON.stringify({ ok: false, error: `未知工具: ${call.name}` });
  try {
    return await tool.invoke({ context: runContext }, JSON.stringify(call.args || {}), {});
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err?.message || err) });
  }
}

function renderPseudoToolObservation(call = {}, output = "") {
  return [
    "",
    "【兼容模式工具结果】",
    `你刚才用文本写了 <tool_call>，系统已替你执行工具 ${call.name}。`,
    "以后不要输出 <tool_call> 标签；如果不能原生调用工具，就直接输出最终 messages JSON。",
    `工具参数: ${JSON.stringify(call.args || {})}`,
    "工具返回:",
    clipForPrompt(output, 2600),
  ].join("\n");
}

function extractSubmitMessagePlanOutput(items = []) {
  for (const item of [...(items || [])].reverse()) {
    const raw = item.rawItem || item.item || item;
    const name = raw.name || item.name;
    const type = item.type || raw.type || "";
    if (name !== "submit_message_plan" || !String(type).includes("output")) continue;
    const text = contentToText(raw.output ?? raw.content ?? item.output ?? item.content);
    const unwrapped = unwrapToolTextEnvelope(text);
    if (unwrapped) return unwrapped;
  }
  return "";
}

function contentToText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(contentToText).filter(Boolean).join("\n").trim();
  if (typeof value === "object") {
    if (typeof value.text === "string") return value.text.trim();
    if (typeof value.output === "string") return value.output.trim();
    if (typeof value.content === "string") return value.content.trim();
    return JSON.stringify(value);
  }
  return String(value).trim();
}

function unwrapToolTextEnvelope(value) {
  let text = String(value || "").trim();
  for (let i = 0; i < 4; i++) {
    if (!text) return "";
    try {
      const parsed = JSON.parse(text);
      if (parsed?.messages || parsed?.data?.messages || parsed?.ok === true) return JSON.stringify(parsed);
      if (typeof parsed?.text === "string") {
        text = parsed.text.trim();
        continue;
      }
      if (typeof parsed?.output === "string") {
        text = parsed.output.trim();
        continue;
      }
      return JSON.stringify(parsed);
    } catch {
      return text;
    }
  }
  return text;
}

function extractJson(text) {
  let s = String(text || "").trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first >= 0 && last > first) return s.slice(first, last + 1);
  return s;
}

function normalizePlanJsonOutput(text) {
  return extractJson(text);
}

export function parseAgentMessagePlan(text) {
  let parsed = typeof text === "object" && text !== null ? text : JSON.parse(extractJson(text));
  if (parsed?.ok === true && parsed?.data) parsed = parsed.data;
  if (parsed?.data?.messages && !parsed.messages) parsed = parsed.data;
  const rawMessages = Array.isArray(parsed) ? parsed : parsed.messages;
  if (!Array.isArray(rawMessages)) throw new Error("messages 必须是数组");
  const messages = rawMessages.map(normalizeParsedMessageDelay);
  return {
    messages,
    noReply: !Array.isArray(parsed) && parsed.noReply === true && !messages.length,
    nextCheckAfterMs: !Array.isArray(parsed) && Number.isFinite(Number(parsed.nextCheckAfterMs))
      ? Number(parsed.nextCheckAfterMs)
      : 0,
    lifeState: !Array.isArray(parsed) ? String(parsed.lifeState || "").trim() : "",
    lifeTransition: !Array.isArray(parsed) ? String(parsed.lifeTransition || "").trim().toLowerCase() : "",
    elapsedLifeEpisodes: !Array.isArray(parsed) && Array.isArray(parsed.elapsedLifeEpisodes)
      ? parsed.elapsedLifeEpisodes
      : null,
    attentionMode: !Array.isArray(parsed) ? String(parsed.attentionMode || "").trim().toLowerCase() : "",
    notificationMode: !Array.isArray(parsed) ? String(parsed.notificationMode || "").trim().toLowerCase() : "",
    attentionStartsAfterMs: !Array.isArray(parsed) && Number.isFinite(Number(parsed.attentionStartsAfterMs))
      ? Number(parsed.attentionStartsAfterMs)
      : -1,
    incomingRecheckAfterMs: !Array.isArray(parsed) && Number.isFinite(Number(parsed.incomingRecheckAfterMs))
      ? Number(parsed.incomingRecheckAfterMs)
      : -1,
  };
}

function normalizeParsedMessageDelay(message = {}) {
  const out = { ...message };
  if (!Number.isFinite(Number(out.delayMs)) && Number.isFinite(Number(out.delaySeconds))) {
    out.delayMs = Math.round(Number(out.delaySeconds) * 1000);
  }
  delete out.delaySeconds;
  return out;
}

export function validateAgentMessagePlan(planObj, _userText, turnPlan = {}) {
  const messages = planObj?.messages;
  const lifeState = String(planObj?.lifeState || "").trim();
  if (!lifeState || lifeState.length > 600) {
    return { ok: false, reason: "life_state_missing_or_too_long" };
  }
  if (!["reachable", "away"].includes(String(planObj?.attentionMode || "").trim().toLowerCase())) {
    return { ok: false, reason: "attention_mode_missing_or_invalid" };
  }
  if (!["interruptible", "suppressed"].includes(String(planObj?.notificationMode || "").trim().toLowerCase())) {
    return { ok: false, reason: "notification_mode_missing_or_invalid" };
  }
  if (!["continue", "transition"].includes(String(planObj?.lifeTransition || "").trim().toLowerCase())) {
    return { ok: false, reason: "life_transition_missing_or_invalid" };
  }
  if (!Array.isArray(planObj?.elapsedLifeEpisodes) || planObj.elapsedLifeEpisodes.length > 6) {
    return { ok: false, reason: "elapsed_life_episodes_missing_or_invalid" };
  }
  if (planObj.elapsedLifeEpisodes.length && planObj.lifeTransition !== "transition") {
    return { ok: false, reason: "elapsed_life_episodes_require_transition" };
  }
  let previousLifeEpisodeEnd = -Infinity;
  const currentLife = planObj.elapsedLifeEpisodes.length ? loadInnerState() : null;
  const earliestLifeEpisodeStart = new Date(
    currentLife?.lifeEpisode?.updatedAt || currentLife?.lifeUpdatedAt || "",
  ).getTime();
  const latestLifeEpisodeEnd = Date.now();
  for (let i = 0; i < planObj.elapsedLifeEpisodes.length; i++) {
    const episode = planObj.elapsedLifeEpisodes[i] || {};
    const startedAt = new Date(episode.startedAt || "").getTime();
    const endedAt = new Date(episode.endedAt || "").getTime();
    if (
      !String(episode.summary || "").trim()
      || !String(episode.basis || "").trim()
      || !["inferred", "uncertain"].includes(String(episode.certainty || "").trim())
      || !Number.isFinite(startedAt)
      || !Number.isFinite(endedAt)
      || endedAt <= startedAt
      || startedAt < previousLifeEpisodeEnd
      || (Number.isFinite(earliestLifeEpisodeStart) && startedAt < earliestLifeEpisodeStart)
      || endedAt > latestLifeEpisodeEnd
    ) {
      return { ok: false, reason: "elapsed_life_episode_invalid", index: i };
    }
    previousLifeEpisodeEnd = endedAt;
  }
  if (
    !Number.isFinite(Number(planObj?.attentionStartsAfterMs))
    || Number(planObj.attentionStartsAfterMs) < 0
    || Number(planObj.attentionStartsAfterMs) > 24 * 60 * 60_000
  ) {
    return { ok: false, reason: "attention_start_missing_or_out_of_range" };
  }
  if (
    !Number.isFinite(Number(planObj?.incomingRecheckAfterMs))
    || Number(planObj.incomingRecheckAfterMs) < 0
    || Number(planObj.incomingRecheckAfterMs) > 7 * 24 * 60 * 60_000
  ) {
    return { ok: false, reason: "incoming_recheck_missing_or_out_of_range" };
  }
  if (
    planObj.attentionMode === "away"
    && planObj.notificationMode === "interruptible"
    && Number(planObj.incomingRecheckAfterMs) <= 0
  ) {
    return { ok: false, reason: "interruptible_away_requires_notification_recheck" };
  }
  if (planObj.notificationMode === "suppressed" && Number(planObj.incomingRecheckAfterMs) !== 0) {
    return { ok: false, reason: "suppressed_notifications_require_zero_recheck" };
  }
  if (
    (
      !Number.isFinite(Number(planObj?.nextCheckAfterMs))
      || Number(planObj.nextCheckAfterMs) < 60_000
      || Number(planObj.nextCheckAfterMs) > 7 * 24 * 60 * 60_000
    )
  ) {
    return { ok: false, reason: "next_check_missing_or_out_of_range" };
  }
  if (
    planObj.attentionMode === "away"
    && planObj.notificationMode === "interruptible"
    && Number(planObj.incomingRecheckAfterMs) >= Number(planObj.nextCheckAfterMs)
  ) {
    return { ok: false, reason: "notification_recheck_must_precede_natural_check" };
  }
  if (!Array.isArray(messages) || !messages.length) {
    // 已读不回:明确 noReply 的空计划是合法输出,不算失败
    if (planObj?.noReply === true) return { ok: true };
    return { ok: false, reason: "messages_empty" };
  }
  if (messages.length > Number(turnPlan.maxMessages || TECHNICAL_MESSAGE_LIMIT)) return { ok: false, reason: "too_many_messages", count: messages.length };
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] || {};
    if (!["text", "voice", "sticker"].includes(m.type)) return { ok: false, reason: "invalid_type", index: i, type: m.type };
    if (!Number.isFinite(Number(m.delayMs))) return { ok: false, reason: "missing_delayMs", index: i };
    if (Number(m.delayMs) < 0 || Number(m.delayMs) > TECHNICAL_DELAY_LIMIT_MS) return { ok: false, reason: "delayMs_out_of_range", index: i, delayMs: m.delayMs };
    if (m.type === "text") {
      if (String(m.text || "").trim() === "") return { ok: false, reason: "text_empty", index: i };
      if (m.sendStatus !== "typing") return { ok: false, reason: "invalid_sendStatus_for_text", index: i };
    }
    if (m.type === "voice") {
      if (String(m.text || "").trim() === "") return { ok: false, reason: "voice_text_empty", index: i };
      if (m.sendStatus !== "recording") return { ok: false, reason: "invalid_sendStatus_for_voice", index: i };
      if (m.duration !== undefined && !Number.isFinite(Number(m.duration))) return { ok: false, reason: "voice_duration_invalid", index: i };
    }
    if (m.type === "sticker") {
      if (String(m.stickerLabel || m.stickerId || m.mediaUrl || m.mediaSrc || "").trim() === "") return { ok: false, reason: "sticker_resource_hint_missing", index: i };
      if (m.sendStatus !== "sending") return { ok: false, reason: "invalid_sendStatus_for_sticker", index: i };
    }
  }
  return { ok: true };
}

async function materializeAgentMessagePlan(planObj, userText) {
  const out = [];
  for (const decision of planObj.messages) {
    const type = String(decision.type || "").trim();
    const delayMs = Number(decision.delayMs);
    const sendStatus = String(decision.sendStatus || "").trim();
    if (type === "sticker") {
      const label = String(decision.stickerLabel || "日常").trim();
      const identity = String(decision.stickerId || decision.mediaSrc || decision.mediaUrl || "").trim();
      const picked = pickSticker(`${userText} ${decision.text || ""} [表情:${label}]`, label, identity);
      if (!picked) throw new Error(`Agent 选择了不可用表情: ${identity || label}`);
      out.push(normalizeMessage({
        id: newId("h"),
        role: "persona",
        type: "sticker",
        text: picked.text || `[表情:${label}]`,
        mediaUrl: picked.mediaUrl || "",
        mediaSrc: picked.mediaSrc || "",
        source: "ai",
        meta: {
          ...(picked.meta || { semantic: label }),
          delayMs,
          sendStatus,
          agentDecision: sanitizeDecision(decision),
        },
      }));
      continue;
    }
    if (type === "voice") {
      const text = String(decision.text || "").trim();
      const prepared = String(decision.mediaUrl || "").trim()
        ? {
          voiceToolId: String(decision.voiceToolId || ""),
          mediaUrl: String(decision.mediaUrl || ""),
          mediaSrc: String(decision.mediaSrc || ""),
          duration: Number(decision.duration || 0),
        }
        : await prepareVoiceMessage({
          text,
          duration: Number(decision.duration || 0),
          voiceIntent: decision.voiceIntent || {},
        });
      if (prepared.fallbackToText) {
        out.push(normalizeMessage({
          id: newId("h"),
          role: "persona",
          type: "text",
          text,
          source: "ai",
          meta: {
            delayMs,
            sendStatus: "typing",
            voiceFallback: prepared.fallbackReason,
            technicalError: prepared.technicalError,
            agentDecision: sanitizeDecision(decision),
          },
        }));
        continue;
      }
      out.push(normalizeMessage({
        id: newId("h"),
        role: "persona",
        type: "voice",
        text,
        transcript: text,
        mediaUrl: String(prepared.mediaUrl || ""),
        mediaSrc: String(prepared.mediaSrc || ""),
        duration: Number(prepared.duration || decision.duration || 0),
        source: "ai",
        meta: {
          delayMs,
          sendStatus,
          voiceToolId: prepared.voiceToolId,
          voicePresentation: prepared.presentation || decision.voiceIntent || {},
          agentDecision: sanitizeDecision(decision),
        },
      }));
      continue;
    }
    out.push(normalizeMessage({
      id: newId("h"),
      role: "persona",
      type: "text",
      text: String(decision.text || "").trim(),
      source: "ai",
      meta: { delayMs, sendStatus, agentDecision: sanitizeDecision(decision) },
    }));
  }
  return out;
}

function sanitizeDecision(decision) {
  const out = { ...decision };
  delete out.reasoning;
  delete out.providerData;
  return out;
}

function compactGuardrails(items = []) {
  return items.map((r) => ({ name: r.guardrail?.name, output: r.output }));
}

function compactRunItems(items = []) {
  return items.map((item) => {
    const raw = item.rawItem || item.item || {};
    return {
      type: item.type,
      agent: item.agent?.name,
      name: raw.name || item.name,
      role: raw.role,
      content: item.type === "reasoning_item"
        ? reasoningTextFromRunItem(raw, item)
        : compactContent(raw.content || raw.output || item.output),
    };
  }).slice(0, 40);
}

export function extractReasoningText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value.map((item) => extractReasoningText(item)).filter(Boolean).join("\n\n");
  }
  if (typeof value !== "object") return "";
  if (typeof value.text === "string") return value.text.trim();
  if (typeof value.reasoning_content === "string") return value.reasoning_content.trim();
  for (const key of ["rawContent", "content", "summary", "output"]) {
    const text = extractReasoningText(value[key]);
    if (text) return text;
  }
  return "";
}

function reasoningTextFromRunItem(raw = {}, item = {}) {
  return (
    extractReasoningText(raw.rawContent)
    || extractReasoningText(raw.content)
    || extractReasoningText(raw.summary)
    || extractReasoningText(item.output)
    || extractReasoningText(item.content)
  );
}

function compactContent(value) {
  if (value == null) return undefined;
  const safe = sanitizeTraceContent(value);
  const s = typeof safe === "string" ? safe : JSON.stringify(safe);
  return s.length > 500 ? s.slice(0, 500) + "…" : s;
}

function sanitizeTraceContent(value) {
  if (value == null) return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeTraceContent(item));
  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (/reasoning|providerData|api[_-]?key|token|secret|password/i.test(key)) continue;
      out[key] = sanitizeTraceContent(val);
    }
    return out;
  }
  return value;
}

function buildRequestPolicy(settings = {}) {
  return {
    apiMode: String(settings.apiMode || ""),
    baseURL: safeServiceUrl(settings.baseURL),
    timeoutMs: Number(settings.requestTimeoutMs || 0),
    maxRetries: Number(settings.requestMaxRetries || 0),
  };
}

function safeServiceUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function compactMessages(messages) {
  return (messages || []).map((m) => ({
    sender: m.sender,
    type: m.type,
    text: messageToModelText(m),
    delayMs: m.meta?.delayMs,
    sendStatus: m.meta?.sendStatus,
    guard: m.meta?.guard,
  }));
}

function compactConversationContext(context = {}) {
  return {
    currentTime: context.currentTime,
    activeTopic: context.activeTopic,
    relationshipMood: context.relationshipMood,
    transientMood: context.transientMood,
    continuityNotes: context.continuityNotes,
    temporalPolicy: context.temporalPolicy,
    // 保留在 trace 中，便于确认人物当时是否知道仍有消息未送达。
    undeliveredHerMessages: context.undeliveredHerMessages || null,
    recentMessages: (context.recentMessages || []).slice(-10),
    lastTurns: (context.lastTurns || []).slice(-3),
    openLoops: context.openLoops,
  };
}

function clipForPrompt(value, max = 1000) {
  const text = String(value || "").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}
