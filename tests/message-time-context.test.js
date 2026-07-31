import assert from "node:assert/strict";
import test from "node:test";
import { buildInputReceiptContext } from "../lib/agent/runner.js";
import { buildRememberedUserMessage } from "../lib/conversation-state.js";
import { readPrompt } from "../lib/prompt-loader.js";
import { formatElapsedTime } from "../lib/time-context.js";

test("延迟消息同时保留原始发送时间、注意时间和经过时长", () => {
  const receipt = buildInputReceiptContext({
    inputMessages: [{
      id: "message-old",
      sender: "me",
      type: "text",
      text: "你还不睡觉吗",
      createdAt: "2026-07-30T00:31:45.000Z",
      time: "2026-07-30T00:31:45.000Z",
    }],
    userText: "你还不睡觉吗",
    mode: "reply",
    currentTime: {
      isoUtc: "2026-07-30T06:26:13.000Z",
      timezone: "Asia/Shanghai",
    },
  });

  assert.equal(receipt.delayed, true);
  assert.equal(receipt.messages[0].sentAt, "2026-07-30T00:31:45.000Z");
  assert.equal(receipt.messages[0].noticedAt, "2026-07-30T06:26:13.000Z");
  assert.equal(receipt.messages[0].ageMs, 21_268_000);
  assert.equal(receipt.delayAcknowledgement, "optional");
  assert.doesNotMatch(receipt.instruction, /必须承认/);
});

test("时间与注意力连续性规则保持通用且不强迫解释迟回", () => {
  const prompt = readPrompt("agent/attention-continuity.md");

  assert.match(prompt, /连续互动/);
  assert.match(prompt, /由人物的表达习惯和当前内容决定/);
  assert.match(prompt, /没有固定时长/);
  assert.match(prompt, /回复意愿和手机注意力是两条独立轴线/);
  assert.match(prompt, /非零 `attentionStartsAfterMs`/);
  assert.match(prompt, /不能用 `away` 代替拒绝继续交流/);
  assert.match(prompt, /不是刚发完消息后连续回应窗口的替代品/);
  assert.doesNotMatch(prompt, /\b\d+\s*(?:分钟|小时)\b/);
});

test("通知触发的重新查看不会被描述成此前一直在线", () => {
  const receipt = buildInputReceiptContext({
    inputMessages: [{
      id: "message-notification",
      sender: "me",
      type: "text",
      text: "睡了吗",
      createdAt: "2026-07-30T01:00:00.000Z",
    }],
    userText: "睡了吗",
    mode: "reply",
    currentTime: {
      isoUtc: "2026-07-30T01:15:00.000Z",
      timezone: "Asia/Shanghai",
    },
    attentionContext: {
      reason: "attention_notification_recheck",
      notificationAt: "2026-07-30T01:00:00.000Z",
      notificationMode: "interruptible",
    },
  });

  assert.equal(receipt.noticeSource, "notification_recheck");
  assert.equal(receipt.notificationMode, "interruptible");
  assert.match(receipt.noticeInstruction, /不证明此前一直醒着、一直在线/);
});

test("主动判断明确声明本轮没有新的用户消息", () => {
  const receipt = buildInputReceiptContext({
    mode: "proactive",
    currentTime: {
      isoUtc: "2026-07-30T08:31:50.000Z",
      timezone: "Asia/Shanghai",
    },
  });

  assert.equal(receipt.kind, "system_reassessment");
  assert.equal(receipt.evidence.newUserMessage, false);
  assert.equal(receipt.evidence.personaLookedAtPhone, false);
  assert.equal(receipt.evidence.personaLifeChanged, false);
  assert.match(receipt.note, /没有新的用户消息/);
});

test("lastTurns 保留用户原始发送时间而不是模型处理时间", () => {
  const remembered = buildRememberedUserMessage({
    userText: "你还不睡觉吗",
    userMessages: [{
      id: "message-old",
      sender: "me",
      type: "text",
      text: "你还不睡觉吗",
      createdAt: "2026-07-30T00:31:45.000Z",
      time: "2026-07-30T00:31:45.000Z",
    }],
    noticedAt: "2026-07-30T06:26:13.000Z",
  });

  assert.equal(remembered.createdAt, "2026-07-30T00:31:45.000Z");
  assert.equal(remembered.noticedAt, "2026-07-30T06:26:13.000Z");
  assert.equal(remembered.messageAgeMs, 21_268_000);
});

test("经过时间不会显示 60 分钟或 24 小时", () => {
  assert.equal(formatElapsedTime(59_999), "59 秒");
  assert.equal(formatElapsedTime(59 * 60_000 + 59_999), "59 分钟");
  assert.equal(formatElapsedTime(2 * 3_600_000 + 59 * 60_000 + 59_999), "2 小时 59 分钟");
  assert.equal(formatElapsedTime(24 * 3_600_000 - 1), "23 小时 59 分钟");
  assert.equal(formatElapsedTime(47 * 3_600_000 + 59 * 60_000), "1 天 23 小时");
});
