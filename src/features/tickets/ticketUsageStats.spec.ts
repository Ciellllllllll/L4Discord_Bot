import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type pino from "pino";
import { listTicketUsageSummaries, type TicketUsageDeps } from "./ticketUsageStats.js";

describe("listTicketUsageSummaries", () => {
  it("合算件数・最終利用日時・並び順・上限を守って集計する", async () => {
    const calledWith: Array<{ kind: string; guildId: string }> = [];
    const fakeTicketDb = { tag: "ticket-db" } as unknown as TicketUsageDeps["ticketDb"];
    const fakeLog = { warn: () => undefined } as unknown as pino.Logger;

    const ctx: TicketUsageDeps = {
      ticketDb: fakeTicketDb,
      log: fakeLog,
      ticketUsageQueries: {
        listModmailUsageCounts: async (ticketDb, guildId) => {
          assert.equal(ticketDb, fakeTicketDb);
          calledWith.push({ kind: "modmail", guildId });
          return [
            { user_id: "u-both", count: "2", last_at: "2026-01-10T00:00:00.000Z" },
            { user_id: "u-tie-old", count: "3", last_at: "2026-01-05T00:00:00.000Z" },
            { user_id: "u-only-mm", count: "1", last_at: null },
          ];
        },
        listAppealUsageCounts: async (ticketDb, guildId) => {
          assert.equal(ticketDb, fakeTicketDb);
          calledWith.push({ kind: "appeal", guildId });
          return [
            { user_id: "u-both", count: "1", last_at: "2026-01-12T00:00:00.000Z" },
            { user_id: "u-only-ap", count: "4", last_at: "2026-01-01T00:00:00.000Z" },
          ];
        },
      },
    };

    const allRows = await listTicketUsageSummaries(ctx, "g-1", 10);
    assert.deepEqual(calledWith, [
      { kind: "modmail", guildId: "g-1" },
      { kind: "appeal", guildId: "g-1" },
    ]);
    assert.deepEqual(allRows, [
      {
        userId: "u-only-ap",
        modmailCount: 0,
        appealCount: 4,
        totalCount: 4,
        lastUsedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        userId: "u-both",
        modmailCount: 2,
        appealCount: 1,
        totalCount: 3,
        lastUsedAt: "2026-01-12T00:00:00.000Z",
      },
      {
        userId: "u-tie-old",
        modmailCount: 3,
        appealCount: 0,
        totalCount: 3,
        lastUsedAt: "2026-01-05T00:00:00.000Z",
      },
      {
        userId: "u-only-mm",
        modmailCount: 1,
        appealCount: 0,
        totalCount: 1,
        lastUsedAt: null,
      },
    ]);

    const limitedRows = await listTicketUsageSummaries(ctx, "g-1", 2);
    assert.deepEqual(
      limitedRows.map((row) => row.userId),
      ["u-only-ap", "u-both"],
    );

    const minLimitRows = await listTicketUsageSummaries(ctx, "g-1", 0);
    assert.deepEqual(
      minLimitRows.map((row) => row.userId),
      ["u-only-ap"],
    );
  });
});
