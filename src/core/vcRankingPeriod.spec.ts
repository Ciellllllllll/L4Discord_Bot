import assert from "node:assert/strict";
import { test } from "node:test";
import {
  vcRankingPeriodStartIso,
  zonedWallTimeToUtcMs,
  zonedYmdFromUtcMs,
} from "./vcRankingPeriod.js";
import type { VcRankingPeriodKey } from "./vcRankingPeriod.js";

type PeriodCase = {
  name: string;
  timeZone: string;
  nowIso: string;
  expected: Record<VcRankingPeriodKey, string | null>;
};

function periodStarts(
  day: string,
  week: string,
  month: string,
): Record<VcRankingPeriodKey, string | null> {
  return { day, week, month, all: null };
}

const PERIOD_KEYS: VcRankingPeriodKey[] = ["day", "week", "month", "all"];

const PERIOD_CASES: PeriodCase[] = [
  {
    name: "Asia/Tokyo regular day",
    timeZone: "Asia/Tokyo",
    nowIso: "2026-03-08T12:00:00.000Z",
    expected: periodStarts(
      "2026-03-07T15:00:00.000Z",
      "2026-03-01T15:00:00.000Z",
      "2026-02-28T15:00:00.000Z",
    ),
  },
  {
    name: "Asia/Tokyo Sunday night before week rollover",
    timeZone: "Asia/Tokyo",
    nowIso: "2026-03-08T14:59:59.999Z",
    expected: periodStarts(
      "2026-03-07T15:00:00.000Z",
      "2026-03-01T15:00:00.000Z",
      "2026-02-28T15:00:00.000Z",
    ),
  },
  {
    name: "Asia/Tokyo Monday midnight after week rollover",
    timeZone: "Asia/Tokyo",
    nowIso: "2026-03-08T15:00:00.000Z",
    expected: periodStarts(
      "2026-03-08T15:00:00.000Z",
      "2026-03-08T15:00:00.000Z",
      "2026-02-28T15:00:00.000Z",
    ),
  },
  {
    name: "Asia/Tokyo month end before rollover",
    timeZone: "Asia/Tokyo",
    nowIso: "2026-03-31T14:59:59.999Z",
    expected: periodStarts(
      "2026-03-30T15:00:00.000Z",
      "2026-03-29T15:00:00.000Z",
      "2026-02-28T15:00:00.000Z",
    ),
  },
  {
    name: "Asia/Tokyo month start after rollover",
    timeZone: "Asia/Tokyo",
    nowIso: "2026-03-31T15:00:00.000Z",
    expected: periodStarts(
      "2026-03-31T15:00:00.000Z",
      "2026-03-29T15:00:00.000Z",
      "2026-03-31T15:00:00.000Z",
    ),
  },
  {
    name: "Asia/Tokyo New Year midnight",
    timeZone: "Asia/Tokyo",
    nowIso: "2026-12-31T15:00:00.000Z",
    expected: periodStarts(
      "2026-12-31T15:00:00.000Z",
      "2026-12-27T15:00:00.000Z",
      "2026-12-31T15:00:00.000Z",
    ),
  },
  {
    name: "UTC regular day",
    timeZone: "UTC",
    nowIso: "2026-03-08T12:34:56.789Z",
    expected: periodStarts(
      "2026-03-08T00:00:00.000Z",
      "2026-03-02T00:00:00.000Z",
      "2026-03-01T00:00:00.000Z",
    ),
  },
  {
    name: "America/New_York evening before spring DST change",
    timeZone: "America/New_York",
    nowIso: "2026-03-08T04:59:59.999Z",
    expected: periodStarts(
      "2026-03-07T05:00:00.000Z",
      "2026-03-02T05:00:00.000Z",
      "2026-03-01T05:00:00.000Z",
    ),
  },
  {
    name: "America/New_York before spring DST jump",
    timeZone: "America/New_York",
    nowIso: "2026-03-08T06:59:59.999Z",
    expected: periodStarts(
      "2026-03-08T05:00:00.000Z",
      "2026-03-02T05:00:00.000Z",
      "2026-03-01T05:00:00.000Z",
    ),
  },
  {
    name: "America/New_York after spring DST jump",
    timeZone: "America/New_York",
    nowIso: "2026-03-08T07:00:00.000Z",
    expected: periodStarts(
      "2026-03-08T05:00:00.000Z",
      "2026-03-02T05:00:00.000Z",
      "2026-03-01T05:00:00.000Z",
    ),
  },
  {
    name: "America/New_York Sunday night before week rollover in EDT",
    timeZone: "America/New_York",
    nowIso: "2026-03-09T03:59:59.999Z",
    expected: periodStarts(
      "2026-03-08T05:00:00.000Z",
      "2026-03-02T05:00:00.000Z",
      "2026-03-01T05:00:00.000Z",
    ),
  },
  {
    name: "America/New_York Monday midnight after week rollover in EDT",
    timeZone: "America/New_York",
    nowIso: "2026-03-09T04:00:00.000Z",
    expected: periodStarts(
      "2026-03-09T04:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
      "2026-03-01T05:00:00.000Z",
    ),
  },
  {
    name: "America/New_York month end before rollover in EDT",
    timeZone: "America/New_York",
    nowIso: "2026-04-01T03:59:59.999Z",
    expected: periodStarts(
      "2026-03-31T04:00:00.000Z",
      "2026-03-30T04:00:00.000Z",
      "2026-03-01T05:00:00.000Z",
    ),
  },
  {
    name: "America/New_York month start after rollover in EDT",
    timeZone: "America/New_York",
    nowIso: "2026-04-01T04:00:00.000Z",
    expected: periodStarts(
      "2026-04-01T04:00:00.000Z",
      "2026-03-30T04:00:00.000Z",
      "2026-04-01T04:00:00.000Z",
    ),
  },
  {
    name: "America/New_York first fall DST overlap",
    timeZone: "America/New_York",
    nowIso: "2026-11-01T05:30:00.000Z",
    expected: periodStarts(
      "2026-11-01T04:00:00.000Z",
      "2026-10-26T04:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
    ),
  },
  {
    name: "America/New_York second fall DST overlap",
    timeZone: "America/New_York",
    nowIso: "2026-11-01T06:30:00.000Z",
    expected: periodStarts(
      "2026-11-01T04:00:00.000Z",
      "2026-10-26T04:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
    ),
  },
  {
    name: "America/New_York Sunday night before week rollover in EST",
    timeZone: "America/New_York",
    nowIso: "2026-11-02T04:59:59.999Z",
    expected: periodStarts(
      "2026-11-01T04:00:00.000Z",
      "2026-10-26T04:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
    ),
  },
  {
    name: "America/New_York Monday midnight after week rollover in EST",
    timeZone: "America/New_York",
    nowIso: "2026-11-02T05:00:00.000Z",
    expected: periodStarts(
      "2026-11-02T05:00:00.000Z",
      "2026-11-02T05:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
    ),
  },
];

void test("vcRankingPeriodStartIso matches expected starts for all periods and time zones", () => {
  for (const periodCase of PERIOD_CASES) {
    const nowMs = Date.parse(periodCase.nowIso);
    for (const period of PERIOD_KEYS) {
      assert.equal(
        vcRankingPeriodStartIso(period, periodCase.timeZone, nowMs),
        periodCase.expected[period],
        `${periodCase.name} (${period})`,
      );
    }
  }
});

void test("vcRankingPeriodStartIso stays consistent across repeated cached calls", () => {
  const firstResults = PERIOD_CASES.map((periodCase) => {
    const nowMs = Date.parse(periodCase.nowIso);
    return PERIOD_KEYS.map((period) => vcRankingPeriodStartIso(period, periodCase.timeZone, nowMs));
  });

  // キャッシュに入った後の順序やタイムゾーンを変えた呼び出しでも結果が変わらないことを確認する。
  for (let round = 0; round < 3; round += 1) {
    for (let caseIndex = PERIOD_CASES.length - 1; caseIndex >= 0; caseIndex -= 1) {
      const periodCase = PERIOD_CASES[caseIndex];
      const nowMs = Date.parse(periodCase.nowIso);
      for (let periodIndex = 0; periodIndex < PERIOD_KEYS.length; periodIndex += 1) {
        const period = PERIOD_KEYS[periodIndex];
        assert.equal(
          vcRankingPeriodStartIso(period, periodCase.timeZone, nowMs),
          firstResults[caseIndex][periodIndex],
          `${periodCase.name} (${period}) round ${round}`,
        );
      }
    }
  }
});

void test("invalid time zones throw RangeError without poisoning the formatter cache", () => {
  const nowMs = Date.parse("2026-03-08T12:00:00.000Z");
  for (const period of ["day", "week", "month"] as const) {
    assert.throws(
      () => vcRankingPeriodStartIso(period, "Invalid/TimeZone", nowMs),
      RangeError,
    );
    assert.throws(
      () => vcRankingPeriodStartIso(period, "Invalid/TimeZone", nowMs),
      RangeError,
    );
  }
  assert.equal(vcRankingPeriodStartIso("all", "Invalid/TimeZone", nowMs), null);
  assert.equal(
    vcRankingPeriodStartIso("day", "Asia/Tokyo", nowMs),
    "2026-03-07T15:00:00.000Z",
  );
  assert.throws(
    () => zonedWallTimeToUtcMs("Invalid/TimeZone", 2026, 3, 8, 0, 0, 0),
    RangeError,
  );
  assert.throws(
    () => zonedWallTimeToUtcMs("Invalid/TimeZone", 2026, 3, 8, 0, 0, 0),
    RangeError,
  );
});

void test("zonedWallTimeToUtcMs resolves DST gaps and overlaps consistently", () => {
  assert.equal(
    zonedWallTimeToUtcMs("America/New_York", 2026, 3, 8, 1, 30, 0),
    Date.parse("2026-03-08T06:30:00.000Z"),
  );
  assert.equal(
    zonedWallTimeToUtcMs("America/New_York", 2026, 3, 8, 2, 30, 0),
    null,
  );
  assert.equal(
    zonedWallTimeToUtcMs("America/New_York", 2026, 3, 8, 3, 30, 0),
    Date.parse("2026-03-08T07:30:00.000Z"),
  );
  assert.equal(
    zonedWallTimeToUtcMs("America/New_York", 2026, 11, 1, 1, 30, 0),
    Date.parse("2026-11-01T05:30:00.000Z"),
  );
  assert.equal(
    zonedWallTimeToUtcMs("America/New_York", 2026, 11, 1, 2, 30, 0),
    Date.parse("2026-11-01T07:30:00.000Z"),
  );
  assert.equal(
    zonedWallTimeToUtcMs("Asia/Tokyo", 2027, 1, 1, 0, 0, 0),
    Date.parse("2026-12-31T15:00:00.000Z"),
  );
});

void test("zonedYmdFromUtcMs uses the time zone calendar date", () => {
  assert.deepEqual(
    zonedYmdFromUtcMs("Asia/Tokyo", Date.parse("2026-12-31T15:00:00.000Z")),
    { y: 2027, m: 1, d: 1 },
  );
  assert.deepEqual(
    zonedYmdFromUtcMs("America/New_York", Date.parse("2026-03-08T04:59:59.999Z")),
    { y: 2026, m: 3, d: 7 },
  );
  assert.deepEqual(
    zonedYmdFromUtcMs("America/New_York", Date.parse("2026-03-08T05:00:00.000Z")),
    { y: 2026, m: 3, d: 8 },
  );
  assert.deepEqual(
    zonedYmdFromUtcMs("UTC", Date.parse("2026-03-08T23:59:59.999Z")),
    { y: 2026, m: 3, d: 8 },
  );
});

void test("cached formatters remain correct after the cache reaches capacity", () => {
  const timeZone = "America/New_York";
  const nowMs = Date.parse("2026-11-01T05:30:00.000Z");
  const expected = vcRankingPeriodStartIso("week", timeZone, nowMs);
  const otherTimeZones = Intl.supportedValuesOf("timeZone")
    .filter((zone) => zone !== timeZone)
    .slice(0, 100);

  for (const zone of otherTimeZones) {
    vcRankingPeriodStartIso("week", zone, nowMs);
  }

  assert.equal(vcRankingPeriodStartIso("week", timeZone, nowMs), expected);
});
