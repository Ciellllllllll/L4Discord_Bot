import assert from "node:assert/strict";
import { test } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "../../core/db/types.js";
import { handleNologPrefixCommand, toggleMessageLogExcludedForChannel } from "./messageLogNolog.js";

function createFakeGuildSettingsDb(initialData?: Record<string, unknown>) {
  let row: { data: Record<string, unknown>; revision: number } | undefined = initialData
    ? { data: { ...initialData }, revision: 1 }
    : undefined;
  let writeCount = 0;

  const cloneData = (data: Record<string, unknown>): Record<string, unknown> =>
    JSON.parse(JSON.stringify(data)) as Record<string, unknown>;

  const selectFrom = () => {
    let selectMode: "all" | "revision" = "all";
    const query = {
      selectAll: () => {
        selectMode = "all";
        return query;
      },
      select: () => {
        selectMode = "revision";
        return query;
      },
      where: () => query,
      executeTakeFirst: async () => {
        if (!row) {
          return undefined;
        }
        const data = cloneData(row.data);
        return selectMode === "revision"
          ? { data, revision: row.revision }
          : { data };
      },
    };
    return query;
  };

  const insertInto = () => {
    let insertValues: { data?: unknown } = {};
    const insertQuery = {
      values: (values: { data?: unknown }) => {
        insertValues = values;
        return insertQuery;
      },
      onConflict: () => insertQuery,
      executeTakeFirst: async () => {
        if (row) {
          return { numInsertedOrUpdatedRows: 0 };
        }
        writeCount += 1;
        const parsed = typeof insertValues.data === "string"
          ? (JSON.parse(insertValues.data) as Record<string, unknown>)
          : ((insertValues.data as Record<string, unknown>) ?? {});
        row = { data: parsed, revision: 1 };
        return { numInsertedOrUpdatedRows: 1 };
      },
    };
    return insertQuery;
  };

  const updateTable = () => {
    let updateValues: { data?: unknown; revision?: number } = {};
    let expectedRevision: number | undefined;
    const updateQuery = {
      set: (values: { data?: unknown; revision?: number }) => {
        updateValues = values;
        return updateQuery;
      },
      where: (column: string, _operator: string, value: unknown) => {
        if (column === "revision") {
          expectedRevision = value as number;
        }
        return updateQuery;
      },
      executeTakeFirst: async () => {
        if (!row) {
          return { numUpdatedRows: 0 };
        }
        if (expectedRevision !== undefined && expectedRevision !== row.revision) {
          return { numUpdatedRows: 0 };
        }
        writeCount += 1;
        const parsed = typeof updateValues.data === "string"
          ? (JSON.parse(updateValues.data) as Record<string, unknown>)
          : ((updateValues.data as Record<string, unknown>) ?? {});
        row = { data: parsed, revision: updateValues.revision ?? row.revision };
        return { numUpdatedRows: 1 };
      },
    };
    return updateQuery;
  };

  const db = {
    selectFrom,
    insertInto,
    updateTable,
  } as unknown as Kysely<Database>;

  return {
    db,
    getData: () => row?.data,
    getWriteCount: () => writeCount,
  };
}

function makeNologFixtures(options: {
  guildId?: string | null;
  channelId?: string;
  hasMember?: boolean;
  isAdmin?: boolean;
  sendError?: Error;
  deleteError?: Error;
  initialData?: Record<string, unknown>;
} = {}) {
  const replies: unknown[] = [];
  const sentPayloads: Array<Record<string, unknown>> = [];
  const infoLogs: Array<{ fields: Record<string, unknown>; msg: string }> = [];
  const warnLogs: Array<{ fields: Record<string, unknown>; msg: string }> = [];
  let deleteCount = 0;

  const fakeDb = createFakeGuildSettingsDb(options.initialData);
  const member = options.hasMember === false
    ? null
    : {
      id: "user-1",
      guild: { ownerId: "guild-owner-1" },
      permissions: { has: () => options.isAdmin ?? true },
      roles: { cache: { has: () => false } },
    };

  const message = {
    guildId: options.guildId === undefined ? "guild-1" : options.guildId,
    channelId: options.channelId ?? "channel-1",
    author: { id: "user-1" },
    member,
    channel: {
      isTextBased: () => true,
      isDMBased: () => false,
      send: async (payload: Record<string, unknown>) => {
        if (options.sendError) {
          throw options.sendError;
        }
        sentPayloads.push(payload);
      },
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
    delete: async () => {
      deleteCount += 1;
      if (options.deleteError) {
        throw options.deleteError;
      }
    },
  };

  const ctx = {
    config: {
      OWNER_ID: "owner-1",
      ADMIN_ROLE_ID: "admin-role-1",
    },
    db: fakeDb.db,
    log: {
      debug: () => undefined,
      info: (fields: Record<string, unknown>, msg: string) => {
        infoLogs.push({ fields, msg });
      },
      warn: (fields: Record<string, unknown>, msg: string) => {
        warnLogs.push({ fields, msg });
      },
      error: () => undefined,
    },
  };

  return {
    message,
    ctx,
    replies,
    sentPayloads,
    infoLogs,
    warnLogs,
    getDeleteCount: () => deleteCount,
    getSavedData: fakeDb.getData,
    getWriteCount: fakeDb.getWriteCount,
  };
}

test("handleNologPrefixCommand denies non-admin caller without updating settings", async () => {
  const { message, ctx, replies, infoLogs, sentPayloads, getWriteCount } = makeNologFixtures({
    isAdmin: false,
  });

  const handled = await handleNologPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, ["このコマンドは管理者のみ使用できます。"]);
  assert.deepEqual(infoLogs, [
    { fields: { command: "nolog", userId: "user-1", outcome: "not_admin" }, msg: "prefix command" },
  ]);
  assert.equal(sentPayloads.length, 0);
  assert.equal(getWriteCount(), 0);
});

test("toggleMessageLogExcludedForChannel keeps both channels when two toggles run concurrently", async () => {
  const fakeDb = createFakeGuildSettingsDb({ message_log_excluded_channel_ids: ["channel-0"] });

  const [first, second] = await Promise.all([
    toggleMessageLogExcludedForChannel(fakeDb.db, "guild-1", "channel-1"),
    toggleMessageLogExcludedForChannel(fakeDb.db, "guild-1", "channel-2"),
  ]);

  assert.equal(first.nowExcluded, true);
  assert.equal(second.nowExcluded, true);
  const saved = fakeDb.getData();
  const ids = (saved?.message_log_excluded_channel_ids as string[]).slice().sort();
  assert.deepEqual(ids, ["channel-0", "channel-1", "channel-2"]);
});

test("handleNologPrefixCommand toggles exclusion, sends card with allowedMentions, and deletes message", async () => {
  const { message, ctx, replies, sentPayloads, infoLogs, getDeleteCount, getSavedData } =
    makeNologFixtures();

  const handled = await handleNologPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, []);
  assert.deepEqual(getSavedData(), { message_log_excluded_channel_ids: ["channel-1"] });
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0].allowedMentions, { users: ["user-1"] });
  assert.equal(getDeleteCount(), 1);
  assert.deepEqual(infoLogs, [
    { fields: { command: "nolog", userId: "user-1", channelId: "channel-1" }, msg: "prefix command" },
  ]);
});

test("handleNologPrefixCommand replies fallback message and logs warn when card send fails", async () => {
  const { message, ctx, replies, warnLogs, infoLogs, getDeleteCount, getSavedData } =
    makeNologFixtures({ sendError: new Error("Missing Permissions") });

  const handled = await handleNologPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(getSavedData(), { message_log_excluded_channel_ids: ["channel-1"] });
  assert.equal(getDeleteCount(), 0);
  assert.deepEqual(replies, ["埋め込みの送信に失敗しました。設定は反映済みの場合があります。"]);
  assert.equal(warnLogs.length, 1);
  assert.equal(warnLogs[0].msg, "nolog embed send failed");
  assert.deepEqual(infoLogs, [
    { fields: { command: "nolog", userId: "user-1", channelId: "channel-1" }, msg: "prefix command" },
  ]);
});

test("handleNologPrefixCommand logs warn and still succeeds when original message delete fails", async () => {
  const { message, ctx, replies, sentPayloads, warnLogs, infoLogs } = makeNologFixtures({
    deleteError: new Error("Unknown Message"),
  });

  const handled = await handleNologPrefixCommand(message as never, ctx as never);

  assert.equal(handled, true);
  assert.deepEqual(replies, []);
  assert.equal(sentPayloads.length, 1);
  assert.equal(warnLogs.length, 1);
  assert.equal(warnLogs[0].msg, "nolog command message delete failed");
  assert.deepEqual(infoLogs, [
    { fields: { command: "nolog", userId: "user-1", channelId: "channel-1" }, msg: "prefix command" },
  ]);
});
