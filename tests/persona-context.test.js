import test from "node:test";
import assert from "node:assert/strict";
import { getPersonaNames } from "../lib/persona-context.js";

test("聊天备注名与人物真实名称相互独立", () => {
  const previous = {
    PERSONA_NAME: process.env.PERSONA_NAME,
    PERSONA_DISPLAY_NAME: process.env.PERSONA_DISPLAY_NAME,
    HER_NAME: process.env.HER_NAME,
  };
  process.env.PERSONA_NAME = "人物真实名称";
  delete process.env.PERSONA_DISPLAY_NAME;
  process.env.HER_NAME = "她";

  try {
    const names = getPersonaNames();
    assert.equal(names.personaName, "人物真实名称");
    assert.equal(names.personaDisplayName, "她");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
