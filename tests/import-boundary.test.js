import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("运行核心不依赖来源专属导入器", () => {
  const files = [
    path.join(ROOT, "server.js"),
    path.join(ROOT, ".env.example"),
    ...javascriptFiles(path.join(ROOT, "lib")),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, /scripts[\\/](?:import|local-importers)/i, path.relative(ROOT, file));
  }
});

test("向量生成与语义检索不在 Web 主线程执行", () => {
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const memory = fs.readFileSync(path.join(ROOT, "lib", "memory.js"), "utf8");
  const worker = fs.readFileSync(path.join(ROOT, "lib", "vector-memory-worker.js"), "utf8");

  assert.match(server, /from "\.\/lib\/vector-memory-client\.js"/);
  assert.match(memory, /from "\.\/vector-memory-client\.js"/);
  assert.doesNotMatch(server, /from "\.\/lib\/vector-memory\.js"/);
  assert.doesNotMatch(memory, /from "\.\/vector-memory\.js"/);
  assert.match(worker, /from "\.\/vector-memory\.js"/);
});

test("网络监听默认仅本机并允许显式局域网配置", () => {
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const envExample = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");

  assert.match(server, /process\.env\.HOST \|\| "127\.0\.0\.1"/);
  assert.match(server, /app\.listen\(port, host,/);
  assert.match(envExample, /^HOST=127\.0\.0\.1$/m);
});

function javascriptFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) return javascriptFiles(target);
    return entry.isFile() && entry.name.endsWith(".js") ? [target] : [];
  });
}
