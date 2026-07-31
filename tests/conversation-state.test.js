import assert from "node:assert/strict";
import test from "node:test";
import {
  buildActiveTopicContext,
  buildOpenLoopContexts,
  buildRelationshipMoodContext,
  buildTransientMoodContext,
  selectContinuityNotesForContext,
} from "../lib/conversation-state.js";

test("旧版混合关系情绪降级为历史摘要", () => {
  const context = buildRelationshipMoodContext({
    relationshipMood: "她烦躁地拒绝回应",
  });
  assert.equal(context.relationshipMood, "");
  assert.equal(context.legacyRelationshipMood.summary, "她烦躁地拒绝回应");
  assert.match(context.legacyRelationshipMood.guidance, /不能.*直接当作当前情绪/);
});

test("新版稳定关系立场可以继续进入上下文", () => {
  const context = buildRelationshipMoodContext({
    relationshipMood: "不考虑复合，但可以正常礼貌交流",
    relationshipMoodUpdatedAt: "2026-07-13T00:00:00.000Z",
  });
  assert.equal(context.relationshipMood, "不考虑复合，但可以正常礼貌交流");
  assert.equal(context.legacyRelationshipMood, undefined);
});

test("旧版无时间短期备注不会继续注入当前情绪", () => {
  const notes = selectContinuityNotesForContext([
    "继续已读不回",
    "她现在更烦",
  ], "2026-07-13T00:00:00.000Z");
  assert.deepEqual(notes, []);
});

test("短期备注在 72 小时后退出上下文", () => {
  const notes = selectContinuityNotesForContext([
    { text: "用户纠正了称呼", createdAt: "2026-07-12T20:00:00.000Z" },
    { text: "三天前的即时烦躁", createdAt: "2026-07-09T00:00:00.000Z" },
  ], "2026-07-13T00:00:00.000Z");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, "用户纠正了称呼");
  assert.equal(notes[0].relevance, "recent");
});

test("短期情绪展示经过时间但不强制自动缓和", () => {
  const mood = buildTransientMoodContext({
    text: "刚被连续催促，有点烦",
    trigger: "对方连续发了多条在吗",
    updatedAt: "2026-07-10T00:00:00.000Z",
  }, "2026-07-13T00:00:00.000Z");
  assert.equal(mood.ageHours, 72);
  assert.match(mood.guidance, /不等于自动原谅或亲近/);
  assert.match(mood.guidance, /不等于必须维持同样强度/);
});

test("超过时效的短期情绪不再作为当前情绪注入", () => {
  const mood = buildTransientMoodContext({
    text: "三天前有点烦",
    trigger: "当时发生了一次争执",
    updatedAt: "2026-07-09T00:00:00.000Z",
  }, "2026-07-13T00:00:01.000Z");

  assert.equal(mood.text, "");
  assert.equal(mood.expiredMood.text, "三天前有点烦");
  assert.match(mood.guidance, /已经过期/);
});

test("当前话题必须带时间并在过期后降级为历史线索", () => {
  const recent = buildActiveTopicContext({
    activeTopic: "继续讨论上次的问题",
    activeTopicUpdatedAt: "2026-07-12T12:00:00.000Z",
  }, "2026-07-13T00:00:00.000Z");
  const expired = buildActiveTopicContext({
    activeTopic: "三天前的临时话题",
    activeTopicUpdatedAt: "2026-07-09T00:00:00.000Z",
  }, "2026-07-13T00:00:01.000Z");

  assert.equal(recent.activeTopic, "继续讨论上次的问题");
  assert.equal(expired.activeTopic, "");
  assert.equal(expired.legacyActiveTopic.text, "三天前的临时话题");
});

test("未收尾事项携带年龄和重新确认级别", () => {
  const loops = buildOpenLoopContexts([
    { text: "是否已经处理好", createdAt: "2026-07-12T20:00:00.000Z", status: "open" },
    { text: "前几天的临时状态", createdAt: "2026-07-10T00:00:00.000Z", status: "open" },
    { text: "已关闭", createdAt: "2026-07-12T20:00:00.000Z", status: "closed" },
  ], "2026-07-13T00:00:00.000Z");

  assert.equal(loops.length, 2);
  assert.equal(loops[0].relevance, "current");
  assert.equal(loops[1].relevance, "reassess");
});
