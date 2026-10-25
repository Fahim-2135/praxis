import { test } from "node:test";
import assert from "node:assert/strict";
import { approveAll, fresh, hold, HOLD_TTL_MS, isGoAhead, take, waiting } from "../src/held.mjs";

const HIT = { reason: "it deletes files", category: "deletion" };
const ME = { kind: "composer" };

test("a held command waits, and runs once after the person's ok", () => {
  let list = hold([], "rm -rf build", HIT, 1000);
  assert.equal(waiting(list, 1000).length, 1);
  assert.equal(take(list, "rm -rf build", 1000).ok, false);
  list = approveAll(list, 2000);
  const first = take(list, "rm -rf build", 2000);
  assert.equal(first.ok, true);
  assert.equal(take(first.list, "rm -rf build", 2000).ok, false);   // once only
});

test("only the exact command is let through", () => {
  const list = approveAll(hold([], "rm -rf build", HIT, 0), 0);
  assert.equal(take(list, "rm -rf build/*", 0).ok, false);
  assert.equal(take(list, "rm -rf build", 0).ok, true);
});

test("a repeat keeps one entry", () => {
  const list = hold(hold([], "taskkill /F /IM x.exe", HIT, 0), "taskkill /F /IM x.exe", HIT, 5);
  assert.equal(list.length, 1);
});

test("the go-ahead must be the person's own short reply", () => {
  for (const t of ["ok", "OK", "okay", "ok run them", "yes", "go ahead", "approve", "do it", "run them all", "ok!"])
    assert.equal(isGoAhead(t, ME), true, t);
  assert.equal(isGoAhead("ok", { kind: "bridge" }), true);
  assert.equal(isGoAhead("ok", { kind: "plugin", name: "x" }), false);
  assert.equal(isGoAhead("ok", { kind: "task-notification" }), false);
  assert.equal(isGoAhead("ok", undefined), false);
  for (const t of ["okay so now make the next short about mysteries", "no", "don't run it", "what are they?"])
    assert.equal(isGoAhead(t, ME), false, t);
});

test("old holds expire", () => {
  const list = hold([], "rm x", HIT, 0);
  assert.equal(fresh(list, HOLD_TTL_MS + 1).length, 0);
});
