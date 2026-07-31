import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.dirname(ROOT);
const PROMPTS_ROOT = path.join(PROJECT_ROOT, "prompts");
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

export function readPrompt(relativePath) {
  const file = resolvePromptPath(relativePath);
  return fs.readFileSync(file, "utf8").trim();
}

export function renderPrompt(relativePath, variables = {}) {
  return readPrompt(relativePath).replace(PLACEHOLDER_RE, (_match, key) => {
    const value = getVariable(variables, key);
    return value == null ? "" : String(value);
  }).trim();
}

export function promptPath(relativePath) {
  return resolvePromptPath(relativePath);
}

function resolvePromptPath(relativePath) {
  const normalized = String(relativePath || "").replace(/\\/g, "/");
  if (!normalized || path.isAbsolute(normalized) || normalized.includes("..")) {
    throw new Error(`非法 prompt 路径: ${relativePath}`);
  }
  const file = path.resolve(PROMPTS_ROOT, normalized);
  const rootWithSep = PROMPTS_ROOT.endsWith(path.sep) ? PROMPTS_ROOT : PROMPTS_ROOT + path.sep;
  if (file !== PROMPTS_ROOT && !file.startsWith(rootWithSep)) {
    throw new Error(`prompt 路径越界: ${relativePath}`);
  }
  if (!fs.existsSync(file)) {
    throw new Error(`prompt 文件不存在: ${path.relative(PROJECT_ROOT, file)}`);
  }
  return file;
}

function getVariable(source, dottedKey) {
  return String(dottedKey || "")
    .split(".")
    .reduce((value, key) => {
      if (value == null) return undefined;
      if (!Object.prototype.hasOwnProperty.call(Object(value), key)) return undefined;
      return value[key];
    }, source);
}
