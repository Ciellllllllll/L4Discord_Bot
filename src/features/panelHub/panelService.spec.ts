import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileReactionRoleEntriesOnly } from "../reactionRoles/reactionRoleService.js";
import { reconcilePanelsForGuild, resetPanelMessagesAndReconcile } from "./panelService.js";

test("panel reconciliation rejects when the target guild cannot be fetched", async () => {
  const ctx = {
    client: { guilds: { fetch: async () => null } },
  };

  await assert.rejects(
    () => reconcilePanelsForGuild(ctx as never, "guild-1"),
    /target guild unavailable for panel reconciliation: guild-1/,
  );
});

test("reaction-role entry reconciliation returns each failed entry for startup aggregation", async () => {
  const warnings: Array<Record<string, unknown>> = [];
  const ctx = {
    db: {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            execute: async () => [{
              entry_id: "entry-1",
              channel_id: "channel-1",
              message_id: "",
              title: "Title",
              description: "Description",
              roles_json: JSON.stringify([{ roleId: "123456789012345678", label: "Role" }]),
            }],
          }),
        }),
      }),
    },
    client: { user: { id: "bot-1" } },
    log: { warn: (bindings: Record<string, unknown>) => warnings.push(bindings) },
  };
  const guild = {
    id: "guild-1",
    channels: { cache: new Map(), fetch: async () => null },
  };

  const failures = await reconcileReactionRoleEntriesOnly(ctx as never, guild as never);

  assert.deepEqual(failures, ["reaction_role_entry:entry-1"]);
  assert.deepEqual(warnings[0], {
    entryId: "entry-1",
    guildId: "guild-1",
    panelKind: "reaction_role_admin",
    err: warnings[0]?.err,
  });
});

test("panel reset reads tracked rows in bulk and updates, inserts and deletes them", async () => {
  // VC は投稿先の変更、問い合わせは新規、自動モデレーションは設置対象外になった状態を作る。
  const panelRows = [
    { id: "row-vc", panel_kind: "vc_creator", channel_id: "9", message_id: "message-vc" },
    { id: "row-automod", panel_kind: "automod_panel", channel_id: "8", message_id: "message-automod" },
  ];
  const settings = { panel_channels: { vc_channel_id: "10", modmail_channel_id: "11" } };
  let panelSelectCount = 0;
  const updated: Array<Record<string, unknown>> = [];
  const inserted: Array<Record<string, unknown>> = [];
  const deletedIds: unknown[] = [];

  // Kysely の呼び出しのうち、この処理が使う形だけをまねる。
  const db = {
    selectFrom: (table: string) => {
      const query = {
        selectAll: () => query,
        where: () => query,
        execute: async () => {
          assert.equal(table, "panel_messages");
          panelSelectCount += 1;
          return panelRows;
        },
        executeTakeFirst: async () => {
          assert.equal(table, "guild_settings");
          return { data: settings };
        },
      };
      return query;
    },
    updateTable: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (_column: string, _operator: string, id: string) => ({
          execute: async () => { updated.push({ id, ...values }); },
        }),
      }),
    }),
    insertInto: () => ({
      values: (values: Record<string, unknown>) => ({
        execute: async () => { inserted.push(values); },
      }),
    }),
    deleteFrom: () => ({
      where: (_column: string, _operator: string, id: string) => ({
        execute: async () => { deletedIds.push(id); },
      }),
    }),
  };

  // 古い投稿の削除を記録する。2回目のサーバー取得は失敗させ、後続の再設置へ進ませない。
  const deletedMessages: string[] = [];
  const guild = {
    channels: {
      fetch: async (channelId: string) => ({
        isTextBased: () => true,
        messages: {
          fetch: async (messageId: string) => ({
            author: { id: "bot-1" },
            delete: async () => { deletedMessages.push(`${channelId}:${messageId}`); },
          }),
        },
      }),
    },
  };
  const guildResponses = [guild, null];
  const client = {
    user: { id: "bot-1" },
    guilds: { fetch: async () => guildResponses.shift() },
  };

  await assert.rejects(
    () => resetPanelMessagesAndReconcile({ db, client } as never, "guild-1"),
    /target guild unavailable/,
  );

  assert.equal(panelSelectCount, 2);
  assert.deepEqual(deletedMessages, ["9:message-vc", "8:message-automod"]);
  assert.deepEqual(
    updated.map((row) => [row.id, row.channel_id, row.message_id]),
    [["row-vc", "10", ""]],
  );
  assert.deepEqual(
    inserted.map((row) => [row.panel_kind, row.channel_id, row.message_id]),
    [["user_contact_panel", "11", ""]],
  );
  assert.deepEqual(deletedIds, ["row-automod"]);
});

console.log("panelService.spec.ts: all assertions passed");
