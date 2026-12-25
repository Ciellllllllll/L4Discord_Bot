import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { dueToInput, parseDueAt, parseRecurrenceInput } from "./reminderHubTypes.js";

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

test("parseDueAt interprets timezone-less inputs as Asia/Tokyo regardless of process TZ and rejects invalid calendar dates", () => {
  // 日本時間として解釈されること。
  assert.equal(parseDueAt("2026-03-20 09:00")?.toISOString(), "2026-03-20T00:00:00.000Z");
  assert.equal(parseDueAt("2026-03-20")?.toISOString(), "2026-03-19T15:00:00.000Z");
  assert.equal(parseDueAt("2026-03-20T09:00:30")?.toISOString(), "2026-03-20T00:00:30.000Z");

  // 時差表記付きは従来通り解釈されること。
  assert.equal(parseDueAt("2026-03-20T00:00:00.000Z")?.toISOString(), "2026-03-20T00:00:00.000Z");
  assert.equal(parseDueAt("2026-03-20T09:00:00+09:00")?.toISOString(), "2026-03-20T00:00:00.000Z");

  // 編集画面の初期値（dueToInput）をそのまま再送信しても時刻がずれないこと。
  const storedIso = "2026-03-20T00:00:00.000Z";
  assert.equal(parseDueAt(dueToInput(storedIso))?.toISOString(), storedIso);

  // 存在しない日付は不正として扱うこと。
  for (const invalid of ["2026-02-30 09:00", "2026-02-29", "2026-04-31 12:00", "2026-02-30T09:00:00+09:00"]) {
    assert.equal(parseDueAt(invalid), null, invalid);
  }

  // プロセスの TZ が UTC でも Asia/Tokyo でも同じ UTC 時刻になること。
  const script = [
    "import { parseDueAt, dueToInput } from './src/features/reminders/reminderHubTypes.ts';",
    "const out = {",
    "  datetime: parseDueAt('2026-03-20 09:00')?.toISOString() ?? null,",
    "  dateOnly: parseDueAt('2026-03-20')?.toISOString() ?? null,",
    "  roundTrip: parseDueAt(dueToInput('2026-03-20T00:00:00.000Z'))?.toISOString() ?? null,",
    "};",
    "console.log(JSON.stringify(out));",
  ].join("\n");

  const runWithTz = (tz: string) =>
    JSON.parse(
      execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
        env: { ...process.env, TZ: tz },
        encoding: "utf8",
      }).trim(),
    );

  const utcResult = runWithTz("UTC");
  const jstResult = runWithTz("Asia/Tokyo");
  assert.deepEqual(utcResult, {
    datetime: "2026-03-20T00:00:00.000Z",
    dateOnly: "2026-03-19T15:00:00.000Z",
    roundTrip: "2026-03-20T00:00:00.000Z",
  });
  assert.deepEqual(jstResult, utcResult);
});
