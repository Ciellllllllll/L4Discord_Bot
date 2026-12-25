import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDueAt, parseRecurrenceInput } from "./reminderHubTypes.js";

test("parseRecurrenceInput rejects intervals that would break the next fire time", () => {
  assert.deepEqual(parseRecurrenceInput("3650d").value, { interval_sec: 3650 * 86400 });
  for (const text of ["3651d", "3000000d", "99999999999d", "9999999999999999999s"]) {
    assert.equal(parseRecurrenceInput(text).valid, false, text);
  }
});

test("parseDueAt rejects dates that cannot be compared as ISO strings in the database", () => {
  assert.equal(parseDueAt("9998-12-31T00:00:00.000Z")?.toISOString(), "9998-12-31T00:00:00.000Z");
  assert.ok(parseDueAt("+1d"));
  for (const text of ["+3000000d", "+99999999999d", "+010239-09-22T00:00:00.000Z", "明日"]) {
    assert.equal(parseDueAt(text), null, text);
  }
});
