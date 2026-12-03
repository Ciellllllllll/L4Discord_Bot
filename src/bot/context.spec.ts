import assert from "node:assert/strict";
import { test } from "node:test";
import { botLinkAppealToDetecterIncident } from "./appealDetecterWiring.js";
import { botCancelPendingModmailReplies } from "./appealModmailWiring.js";

test("bot layer cancels the pending modmail replies of the resolved appeal", async () => {
  const replies = [
    { id: "reply-1", appeal_id: "appeal-1", status: "Pending", guild_id: "guild-1" },
    { id: "reply-2", appeal_id: "appeal-2", status: "Pending", guild_id: "guild-1" },
  ];
  const filtered = (conditions: Array<[string, unknown]>) =>
    replies.filter((reply) => conditions.every(([column, value]) => reply[column as keyof typeof reply] === value));
  const ticketDb = {
    selectFrom: () => {
      const conditions: Array<[string, unknown]> = [];
      const query = {
        selectAll: () => query,
        where: (column: string, _operator: string, value: unknown) => { conditions.push([column, value]); return query; },
        execute: async () => filtered(conditions).map((reply) => ({ ...reply })),
      };
      return query;
    },
    updateTable: () => {
      const conditions: Array<[string, unknown]> = [];
      let patch = {};
      const query = {
        set: (next: object) => { patch = next; return query; },
        where: (column: string, _operator: string, value: unknown) => { conditions.push([column, value]); return query; },
        executeTakeFirst: async () => {
          const matched = filtered(conditions);
          for (const reply of matched) Object.assign(reply, patch);
          return { numUpdatedRows: BigInt(matched.length) };
        },
      };
      return query;
    },
    insertInto: () => ({ values: () => ({ execute: async () => undefined }) }),
  };
  const client = { guilds: { fetch: async () => null } };

  await botCancelPendingModmailReplies({ ticketDb, client, log: { warn: () => undefined } } as never, "appeal-1");

  assert.equal(replies[0]?.status, "CancelledByTicketClose");
  assert.equal((replies[0] as { cancel_reason?: string }).cancel_reason, "appeal_resolved");
  assert.equal(replies[1]?.status, "Pending");
});

test("bot layer links an appeal to the detecter incident it was made for", async () => {
  const updates: unknown[] = [];
  const db = {
    updateTable: (table: string) => ({
      set: (patch: unknown) => ({
        where: (...condition: unknown[]) => ({
          execute: async () => { updates.push({ table, patch, condition }); },
        }),
      }),
    }),
  };
  await botLinkAppealToDetecterIncident({ db } as never, "incident-1", "appeal-1");
  assert.deepEqual(updates, [{
    table: "detecter_incidents",
    patch: { appeal_ticket_id: "appeal-1" },
    condition: ["id", "=", "incident-1"],
  }]);
});
