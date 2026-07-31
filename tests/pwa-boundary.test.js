import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("PWA 清单支持主屏幕独立运行", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "public", "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.icons[0].src, "/app-icon-192.png");
  assert.equal(manifest.icons[0].type, "image/png");
  assert.deepEqual(readPngSize(path.join(root, "public", "app-icon-192.png")), [192, 192]);
  assert.deepEqual(readPngSize(path.join(root, "public", "app-icon-512.png")), [512, 512]);
  assert.deepEqual(readPngSize(path.join(root, "public", "app-icon-1024.png")), [1024, 1024]);
  assert.deepEqual(readPngSize(path.join(root, "public", "apple-touch-icon.png")), [180, 180]);
});

test("Service Worker 对每条 push 都展示可见通知并支持点击回聊", () => {
  const source = fs.readFileSync(path.join(root, "public", "sw.js"), "utf8");
  assert.match(source, /addEventListener\("push"/);
  assert.match(source, /showNotification/);
  assert.match(source, /收到一条新消息/);
  assert.match(source, /新消息/);
  assert.match(source, /\/app-icon-192\.png/);
  assert.match(source, /addEventListener\("notificationclick"/);
  assert.match(source, /openWindow/);
});

function readPngSize(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG");
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

test("服务端保留 3012 HTTP 并提供独立 HTTPS 推送入口", () => {
  const source = fs.readFileSync(path.join(root, "server.js"), "utf8");
  assert.match(source, /process\.env\.PORT/);
  assert.match(source, /process\.env\.HTTPS_PORT/);
  assert.match(source, /https\.createServer/);
  assert.match(source, /\/api\/push\/subscribe/);
  assert.match(source, /\/local-ca\.cer/);
});

test("通知设置页能自动重建失效或密钥错配的订阅", () => {
  const source = fs.readFileSync(path.join(root, "public", "chat-info.js"), "utf8");
  assert.match(source, /resubscribe_required/);
  assert.match(source, /installPushSubscription\(\{ force: true \}\)/);
  assert.match(source, /subscriptionUsesPublicKey/);
  assert.match(source, /\/sw\.js/);
});

test("iOS Safari 未安装时自动显示添加到主屏幕引导", () => {
  const appSource = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.match(appSource, /maybeShowInstallGuide/);
  assert.match(appSource, /isStandaloneApp\(\)/);
  assert.match(appSource, /isIosDevice\(\)/);
  assert.match(html, /添加到主屏幕/);
  assert.match(html, /分享/);
});
