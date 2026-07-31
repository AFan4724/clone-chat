const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export function getAppTimeZone() {
  const configured = String(process.env.APP_TIME_ZONE || "").trim();
  if (configured && isValidTimeZone(configured)) return configured;
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (resolved && isValidTimeZone(resolved)) return resolved;
  return "Asia/Shanghai";
}

export function getCurrentTimeContext(date = new Date(), timeZone = getAppTimeZone()) {
  return buildTimeContextFromDate(date, timeZone);
}

export function describeRecordTime(record = {}, timeZone = getAppTimeZone()) {
  if (Number.isFinite(Number(record.t)) && Number(record.t) > 0) {
    return buildTimeContextFromDate(new Date(Number(record.t) * 1000), timeZone, record);
  }
  if (record.createdAt) {
    const d = new Date(record.createdAt);
    if (Number.isFinite(d.getTime())) return buildTimeContextFromDate(d, timeZone, record);
  }
  const local = parseLocalDateTime(record.time);
  if (local) return buildTimeContextFromLocalParts(local, timeZone, record);
  return {
    isoUtc: "",
    timezone: timeZone,
    utcOffset: "",
    localDate: "",
    localTime: "",
    localDateTimeText: String(record.time || ""),
    hour: null,
    weekday: "",
  };
}

export function attachRecordTimeContext(record = {}) {
  const timeInfo = describeRecordTime(record);
  return {
    ...record,
    time: record.time || record.createdAt || "",
    createdAt: record.createdAt || "",
    t: record.t ?? null,
    localTimeText: timeInfo.localDateTimeText,
    hour: timeInfo.hour,
    weekday: timeInfo.weekday,
    timezone: timeInfo.timezone,
  };
}

export function formatRecordTimeForPrompt(record = {}) {
  const t = describeRecordTime(record);
  const raw = record.time || record.createdAt || "?";
  const local = t.localDateTimeText || raw;
  const hour = Number.isFinite(Number(t.hour)) ? `hour:${t.hour}` : "hour:?";
  const weekday = t.weekday || "weekday:?";
  const timezone = t.timezone || getAppTimeZone();
  return `${local} | 原始:${raw} | ${hour} | ${weekday} | ${timezone}`;
}

export function formatElapsedTime(value) {
  const ms = Math.max(0, Number(value) || 0);
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))} 秒`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟`;
  if (ms < 24 * 3_600_000) {
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  }
  const days = Math.floor(ms / (24 * 3_600_000));
  const hours = Math.floor((ms % (24 * 3_600_000)) / 3_600_000);
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

function buildTimeContextFromDate(date, timeZone, source = {}) {
  const parts = getZonedParts(date, timeZone);
  const utcOffset = formatOffset(computeOffsetMinutes(date, parts));
  return {
    isoUtc: date.toISOString(),
    timezone: timeZone,
    utcOffset,
    localDate: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`,
    localTime: `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`,
    localDateTimeText: `${Number(parts.year)}年${Number(parts.month)}月${Number(parts.day)}日 ${weekdayName(parts.weekday)} ${pad(parts.hour)}:${pad(parts.minute)}`,
    hour: Number(parts.hour),
    weekday: weekdayName(parts.weekday),
    sourceTime: source.time || "",
    sourceCreatedAt: source.createdAt || "",
    sourceTimestamp: source.t ?? null,
  };
}

function buildTimeContextFromLocalParts(parts, timeZone, source = {}) {
  const weekday = weekdayFromLocalDate(parts.year, parts.month, parts.day);
  return {
    isoUtc: source.createdAt || "",
    timezone: timeZone,
    utcOffset: "",
    localDate: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`,
    localTime: `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`,
    localDateTimeText: `${Number(parts.year)}年${Number(parts.month)}月${Number(parts.day)}日 ${weekday} ${pad(parts.hour)}:${pad(parts.minute)}`,
    hour: Number(parts.hour),
    weekday,
    sourceTime: source.time || "",
    sourceCreatedAt: source.createdAt || "",
    sourceTimestamp: source.t ?? null,
  };
}

function getZonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  }).formatToParts(date);
  const out = {};
  for (const p of parts) {
    if (p.type !== "literal") out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: weekdayFromLocalDate(Number(out.year), Number(out.month), Number(out.day)),
  };
}

function computeOffsetMinutes(date, parts) {
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((localAsUtc - date.getTime()) / 60000);
}

function parseLocalDateTime(value) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/.exec(String(value || "").trim());
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6] || 0),
  };
}

function weekdayFromLocalDate(year, month, day) {
  const d = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return WEEKDAYS[d.getUTCDay()];
}

function weekdayName(value) {
  if (typeof value === "string" && value.startsWith("星期")) return value;
  return WEEKDAYS[Number(value) || 0] || "";
}

function formatOffset(minutes) {
  const sign = minutes >= 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function pad(n) {
  return String(Number(n)).padStart(2, "0");
}

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}
