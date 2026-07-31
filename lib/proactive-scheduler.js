export const PROACTIVE_MIN_DELAY_MS = 60_000;
export const PROACTIVE_MAX_DELAY_MS = 7 * 24 * 60 * 60_000;
export const PROACTIVE_BUSY_DELAY_MS = 2 * 60_000;
export const PROACTIVE_RETRY_DELAY_MS = 10 * 60_000;
export const PROACTIVE_RETRY_MAX_DELAY_MS = 6 * 60 * 60_000;
export const PROACTIVE_CIRCUIT_OPEN_AFTER = 4;
const MAX_TIMER_DELAY_MS = 2_147_483_000;

export function normalizeProactiveDelayMs(value) {
  const delayMs = Number(value);
  if (!Number.isFinite(delayMs)) return PROACTIVE_MIN_DELAY_MS;
  return Math.max(PROACTIVE_MIN_DELAY_MS, Math.min(PROACTIVE_MAX_DELAY_MS, delayMs));
}

export function computeProactiveRetryState(previousFailureCount = 0) {
  const failureCount = Math.max(0, Math.floor(Number(previousFailureCount) || 0)) + 1;
  const exponent = Math.min(20, failureCount - 1);
  const retryDelayMs = Math.min(
    PROACTIVE_RETRY_MAX_DELAY_MS,
    PROACTIVE_RETRY_DELAY_MS * (2 ** exponent),
  );
  return {
    failureCount,
    retryDelayMs,
    circuitOpen: failureCount >= PROACTIVE_CIRCUIT_OPEN_AFTER,
  };
}

export function createProactiveScheduler({
  enabled = () => true,
  personaId = () => "default",
  loadSchedule = () => null,
  saveSchedule = () => {},
  pendingWork = () => ({}),
  decide,
  accept = async () => {},
  deliver = async () => {},
  cancelPendingDeliveries = () => {},
  onReady = () => {},
  onError = () => {},
  onEvent = () => {},
  now = () => Date.now(),
  setTimer = (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  if (typeof decide !== "function") throw new Error("proactive scheduler 需要 decide");

  let timer = null;
  let active = false;
  let generation = 0;

  function emit(type, payload = {}, level = "info") {
    try {
      onEvent({
        type,
        level,
        createdAt: new Date(now()).toISOString(),
        ...payload,
      });
    } catch {
      // 监控记录失败不能影响主动消息调度。
    }
  }

  function clearScheduledTimer() {
    if (timer) clearTimer(timer);
    timer = null;
  }

  function pause(reason = "paused") {
    clearScheduledTimer();
    const schedule = {
      personaId: personaId(),
      nextAt: null,
      reason,
      updatedAt: new Date(now()).toISOString(),
    };
    saveSchedule(schedule);
    emit("paused", { reason, schedule });
    return schedule;
  }

  function schedule(delayMs, reason = "agent_decision", technicalState = {}) {
    clearScheduledTimer();
    if (!enabled()) return null;
    const safeDelayMs = normalizeProactiveDelayMs(delayMs);
    const failureCount = Math.max(0, Math.floor(Number(technicalState.failureCount) || 0));
    const scheduleState = {
      personaId: personaId(),
      nextAt: new Date(now() + safeDelayMs).toISOString(),
      reason,
      updatedAt: new Date(now()).toISOString(),
      technicalFailureCount: failureCount,
      circuitOpen: Boolean(technicalState.circuitOpen),
      lastTechnicalError: String(technicalState.lastError || "").slice(0, 500),
    };
    saveSchedule(scheduleState);
    emit("scheduled", {
      reason,
      delayMs: safeDelayMs,
      nextAt: scheduleState.nextAt,
      technicalFailureCount: failureCount,
      circuitOpen: scheduleState.circuitOpen,
      schedule: scheduleState,
    });
    timer = setTimer(() => {
      timer = null;
      void runNow().catch(() => {});
    }, Math.min(safeDelayMs, MAX_TIMER_DELAY_MS));
    return scheduleState;
  }

  function restore() {
    if (!enabled()) {
      clearScheduledTimer();
      emit("skipped", { reason: "disabled" });
      return null;
    }
    const saved = loadSchedule();
    if (!saved?.nextAt) {
      const pending = pendingWork();
      if (pending.replyQueued || pending.replyRunning) return pause("awaiting_reply_decision");
      return schedule(PROACTIVE_MIN_DELAY_MS, "bootstrap");
    }
    const remaining = new Date(saved.nextAt).getTime() - now();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      return schedule(PROACTIVE_MIN_DELAY_MS, "resume_reassess", {
        failureCount: saved.technicalFailureCount,
        circuitOpen: saved.circuitOpen,
        lastError: saved.lastTechnicalError,
      });
    }
    return schedule(remaining, "resume_saved_schedule", {
      failureCount: saved.technicalFailureCount,
      circuitOpen: saved.circuitOpen,
      lastError: saved.lastTechnicalError,
    });
  }

  function supersede({
    pauseReason = "awaiting_reply_decision",
    cancelReason = "superseded_by_new_user_message",
  } = {}) {
    generation++;
    const canceled = cancelPendingDeliveries(cancelReason);
    emit("superseded", {
      reason: cancelReason,
      pauseReason,
      canceledDeliveries: Array.isArray(canceled) ? canceled.length : Number(canceled || 0),
    });
    return pause(pauseReason);
  }

  async function runNow() {
    if (active || !enabled()) {
      const reason = active ? "active" : "disabled";
      emit("skipped", { reason });
      return { skipped: reason };
    }
    const pending = pendingWork();
    if (
      pending.replyQueued
      || pending.replyRunning
      || pending.deliveryPending
      || pending.deliveryDelivering
    ) {
      emit("skipped", { reason: "conversation_in_progress", pending });
      schedule(PROACTIVE_BUSY_DELAY_MS, "conversation_in_progress");
      return { skipped: "conversation_in_progress" };
    }

    active = true;
    const startedGeneration = generation;
    emit("decision_started", { generation: startedGeneration });
    try {
      const result = await decide();
      if (startedGeneration !== generation) {
        emit("skipped", {
          reason: "superseded",
          phase: "after_decision",
          traceId: result?.traceId || "",
        });
        return { skipped: "superseded" };
      }
      const messageCount = Array.isArray(result?.messages) ? result.messages.length : 0;
      let deliveries = [];
      if (!result?.noReply && messageCount) {
        deliveries = await deliver(result);
        emit("delivery_enqueued", {
          traceId: result?.traceId || "",
          count: Array.isArray(deliveries) ? deliveries.length : messageCount,
          deliveries: Array.isArray(deliveries)
            ? deliveries.map((row) => ({
              outboxId: row.id,
              messageId: row.messageId,
              dueAt: row.dueAt,
              type: row.message?.type || "text",
            }))
            : [],
        });
      }
      if (startedGeneration !== generation) {
        emit("skipped", {
          reason: "superseded",
          phase: "after_delivery",
          traceId: result?.traceId || "",
        });
        return { skipped: "superseded" };
      }
      const accepted = await accept(result, { deliveries });
      if (startedGeneration !== generation) {
        emit("skipped", {
          reason: "superseded",
          phase: "after_accept",
          traceId: result?.traceId || "",
        });
        return { skipped: "superseded" };
      }
      emit("decision_completed", {
        traceId: result?.traceId || "",
        noReply: Boolean(result?.noReply),
        messageCount,
        nextCheckAfterMs: result?.plan?.nextCheckAfterMs,
        attentionMode: result?.plan?.attentionMode,
        notificationMode: result?.plan?.notificationMode,
        attentionStartsAfterMs: result?.plan?.attentionStartsAfterMs,
        incomingRecheckAfterMs: result?.plan?.incomingRecheckAfterMs,
        attentionUntil: accepted?.attentionUntil || "",
      });
      const acceptedUntilMs = new Date(accepted?.attentionUntil || "").getTime();
      const nextDelayMs = Number.isFinite(acceptedUntilMs)
        ? Math.max(PROACTIVE_MIN_DELAY_MS, acceptedUntilMs - now())
        : result?.plan?.nextCheckAfterMs;
      schedule(nextDelayMs, "agent_decision");
      onReady(result);
      return {
        delivered: !result?.noReply && Array.isArray(result?.messages) ? result.messages.length : 0,
        noReply: Boolean(result?.noReply),
      };
    } catch (error) {
      cancelPendingDeliveries("decision_failed_after_delivery");
      const saved = loadSchedule();
      const retry = computeProactiveRetryState(saved?.technicalFailureCount);
      emit("decision_failed", {
        error: String(error?.message || error),
        technicalFailureCount: retry.failureCount,
        retryDelayMs: retry.retryDelayMs,
        circuitOpen: retry.circuitOpen,
      }, "error");
      schedule(retry.retryDelayMs, retry.circuitOpen ? "technical_circuit_open" : "technical_retry", {
        failureCount: retry.failureCount,
        circuitOpen: retry.circuitOpen,
        lastError: error?.message || error,
      });
      onError(error);
      throw error;
    } finally {
      active = false;
    }
  }

  function inspect() {
    return {
      active,
      generation,
      hasTimer: Boolean(timer),
      schedule: loadSchedule(),
    };
  }

  return {
    clear: clearScheduledTimer,
    inspect,
    pause,
    restore,
    runNow,
    schedule,
    supersede,
  };
}
