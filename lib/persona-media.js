import path from "node:path";
import { personaPrivatePath } from "./persona-context.js";

export const PERSONA_MEDIA_DIR = personaPrivatePath("media");

export function personaMediaUrl(src = "") {
  const value = String(src || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  const relative = normalizeMediaRelative(value);
  return relative ? `/persona-media/${relative.split("/").map(encodeURIComponent).join("/")}` : "";
}

export function resolvePersonaMediaPath(src = "") {
  const value = String(src || "").trim();
  if (!value || /^https?:\/\//i.test(value)) return "";
  const relative = normalizeMediaRelative(value);
  if (!relative) return "";
  const root = path.resolve(PERSONA_MEDIA_DIR);
  const target = path.resolve(root, ...relative.split("/"));
  return target.startsWith(`${root}${path.sep}`) ? target : "";
}

function normalizeMediaRelative(value) {
  let normalized = String(value || "").trim().replace(/\\/g, "/");
  if (normalized.startsWith("/persona-media/")) {
    normalized = normalized.slice("/persona-media/".length);
  } else {
    if (path.isAbsolute(value) || /^[a-z]:\//i.test(normalized)) return "";
    normalized = normalized.replace(/^\/+/, "");
    if (normalized.startsWith("persona-media/")) normalized = normalized.slice("persona-media/".length);
    if (normalized.startsWith("media/")) normalized = normalized.slice("media/".length);
  }
  const relative = path.posix.normalize(normalized);
  if (!relative || relative === "." || relative === ".." || relative.startsWith("../")) return "";
  return relative;
}
