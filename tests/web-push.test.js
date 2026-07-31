import assert from "node:assert/strict";
import test from "node:test";
import forge from "node-forge";
import { normalizePushSubscription } from "../lib/runtime-db.js";
import {
  createPrivacyPushPayload,
  createTestPushPayload,
  describeWebPushError,
  isExpiredPushSubscriptionError,
  requiresPushResubscription,
} from "../lib/web-push-notifications.js";
import { createCertificateBundle } from "../scripts/setup-lan-ios.js";

test("锁屏通知载荷不包含人物名和消息正文", () => {
  const payload = createPrivacyPushPayload({
    id: "message_123",
    text: "这句话不能出现在通知里",
    transcript: "语音转写也不能出现",
    senderName: "私人备注名",
  });
  assert.equal(payload.title, "新消息");
  assert.equal(payload.body, "收到一条新消息");
  assert.equal(payload.messageId, "message_123");
  assert.match(payload.url, /message_123/);
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /这句话|语音转写|私人备注名/);
});

test("测试通知与真实消息通知文案分开", () => {
  const payload = createTestPushPayload();
  assert.equal(payload.title, "测试通知");
  assert.equal(payload.body, "通知连接正常");
  assert.equal(payload.url, "/chat-info.html");
  assert.match(payload.tag, /^test_/);
});

test("过期 Web Push 订阅会被识别", () => {
  assert.equal(isExpiredPushSubscriptionError({ statusCode: 404 }), true);
  assert.equal(isExpiredPushSubscriptionError({ statusCode: 410 }), true);
  assert.equal(isExpiredPushSubscriptionError({ statusCode: 500 }), false);
});

test("Apple 推送错误保留状态、原因并识别密钥错配", () => {
  const error = {
    statusCode: 403,
    body: JSON.stringify({ reason: "VapidPkHashMismatch" }),
    headers: { "apns-id": "test-apns-id" },
    message: "Received unexpected response code",
  };
  assert.deepEqual(describeWebPushError(error), {
    statusCode: 403,
    reason: "VapidPkHashMismatch",
    apnsId: "test-apns-id",
    message: "Received unexpected response code",
  });
  assert.equal(requiresPushResubscription(error), true);
  assert.equal(requiresPushResubscription({
    statusCode: 400,
    body: JSON.stringify({ reason: "BadUrgency" }),
  }), false);
});

test("Web Push 订阅边界校验 HTTPS 和设备 ID", () => {
  const normalized = normalizePushSubscription({
    endpoint: "https://push.example.test/abc",
    keys: { p256dh: "p256dh", auth: "auth" },
    deviceId: "device_ios_1",
  });
  assert.equal(normalized.deviceId, "device_ios_1");
  assert.throws(() => normalizePushSubscription({
    endpoint: "http://push.example.test/abc",
    keys: { p256dh: "p256dh", auth: "auth" },
  }), /HTTPS/);
});

test("局域网服务器证书由本地 CA 签发并包含目标 IP", () => {
  const { ca, leaf } = createCertificateBundle({ ips: ["192.0.2.10"] });
  assert.equal(ca.cert.verify(leaf.cert), true);
  const san = leaf.cert.getExtension("subjectAltName");
  assert.ok(san.altNames.some((item) => item.type === 7 && item.ip === "192.0.2.10"));
  assert.ok(leaf.cert.getExtension("extKeyUsage").serverAuth);
  assert.ok(forge.pki.certificateToPem(ca.cert).includes("BEGIN CERTIFICATE"));
});
