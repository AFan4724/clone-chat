import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { createConversationVectorWriter } from "../lib/vector-memory.js";

test("sqlite-vec 已有主键会先删除再写入，不依赖无效的 INSERT OR REPLACE", () => {
  const db = new Database(":memory:");
  sqliteVec.load(db);
  db.exec(`
    CREATE VIRTUAL TABLE conversation_event_vectors
      USING vec0(event_seq INTEGER PRIMARY KEY, embedding FLOAT[512]);
  `);
  const writer = createConversationVectorWriter(db);
  const first = Buffer.from(Float32Array.from({ length: 512 }, (_, index) => index === 0 ? 1 : 0).buffer);
  const second = Buffer.from(Float32Array.from({ length: 512 }, (_, index) => index === 1 ? 1 : 0).buffer);

  writer.replace(7, first);
  assert.doesNotThrow(() => writer.replace(7, second));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_event_vectors").get().n, 1);

  writer.remove(7);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_event_vectors").get().n, 0);
  db.close();
});
