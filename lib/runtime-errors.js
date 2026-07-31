export function describeRuntimeError(error, { maxDepth = 4 } = {}) {
  return describeErrorValue(error, 0, Math.max(1, Number(maxDepth) || 4));
}

function describeErrorValue(error, depth, maxDepth) {
  if (error == null) return null;
  if (typeof error !== "object") return { message: String(error) };

  const out = {
    name: String(error.name || error.constructor?.name || "Error"),
    message: String(error.message || error),
  };
  for (const key of ["code", "errno", "type", "status", "statusCode", "syscall", "address"]) {
    const value = error[key];
    if (value !== undefined && value !== null && value !== "") out[key] = value;
  }
  if (depth + 1 < maxDepth && error.cause && error.cause !== error) {
    out.cause = describeErrorValue(error.cause, depth + 1, maxDepth);
  }
  if (depth + 1 < maxDepth && Array.isArray(error.errors)) {
    out.errors = error.errors
      .slice(0, 4)
      .map((item) => describeErrorValue(item, depth + 1, maxDepth));
  }
  return out;
}

export function isRequestAbortedError(error) {
  const details = describeRuntimeError(error);
  const haystack = flattenErrorText(details);
  return /request aborted|request\.aborted|aborted|ECONNRESET|UND_ERR_ABORTED/i.test(haystack);
}

export function isRetryableAgentDecisionError(error) {
  return error?.retryable === true
    || ["AGENT_PLAN_INVALID", "AGENT_PLAN_EMPTY"].includes(String(error?.code || ""));
}

function flattenErrorText(value) {
  if (value == null) return "";
  if (typeof value !== "object") return String(value);
  return Object.values(value).map(flattenErrorText).join(" ");
}
