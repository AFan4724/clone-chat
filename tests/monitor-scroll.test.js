import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("监控器使用 OpenTUI 原生滚动，不再维护自制滚轮解析器", () => {
  const source = fs.readFileSync(
    new URL("../scripts/monitor/app.js", import.meta.url),
    "utf8",
  );
  const storeSource = fs.readFileSync(
    new URL("../scripts/monitor/store.js", import.meta.url),
    "utf8",
  );
  const serverSource = fs.readFileSync(
    new URL("../server.js", import.meta.url),
    "utf8",
  );
  const packageJson = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );

  assert.match(source, /ScrollBoxRenderable/);
  assert.match(source, /FixedSpeedScroll/);
  assert.match(source, /DEFAULT_SCROLL_SPEED/);
  assert.doesNotMatch(source, /neo-blessed|ink-mouse|\\x1b\[</);
  assert.doesNotMatch(storeSource, /runtime-db|node:sqlite|\/api\/agent\/state|\/api\/history/);
  assert.match(storeSource, /bun:sqlite/);
  assert.match(storeSource, /readonly:\s*true/);
  assert.doesNotMatch(serverSource, /inner:\s*loadInnerState\(\)/);
  assert.equal(packageJson.scripts.monitor, "bun scripts/monitor.js");
  assert.ok(packageJson.dependencies["@opentui/core"]);
  assert.equal(packageJson.dependencies["neo-blessed"], undefined);
});
