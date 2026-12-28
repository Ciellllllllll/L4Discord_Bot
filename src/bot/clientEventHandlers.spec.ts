import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { registerClientEventHandlers } from "./clientEventHandlers.js";

const GUILD_ID = "100000000000000001";

// select の結果として常に同じ1行（または無し）を返し、書き込みは捨てる偽の Kysely。
function fakeDb(row?: unknown) {
  const insert = {
    values: () => insert,
    onConflict: () => insert,
    execute: async () => [],
  };
  const query = {
    selectAll: () => query,
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => row,
    execute: async () => [],
  };
  return { selectFrom: () => query, insertInto: () => insert };
}

// messageCreate を1回流し、削除された回数と、ぱっちぃが実行した SQL を返す。
async function emitMessage(
  content: string,
  settings: {
    automod?: unknown;
    guild?: unknown;
    failGuildSettings?: boolean;
    failMessageLogPool?: boolean;
    failStampTracking?: boolean;
  },
): Promise<{ deleted: number; pacchiSql: string[]; errors: unknown[] }> {
  const client = new EventEmitter();
  const pacchiSql: string[] = [];
  const errors: unknown[] = [];
  let deleted = 0;
  const pool = {
    query: async (sql: string) => {
      if (String(sql).includes("pacchi_")) {
        pacchiSql.push(sql);
        throw new Error("stop after pacchi was reached");
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const messageLogPool = settings.failMessageLogPool
    ? {
        query: async () => {
          throw new Error("message log db down");
        },
      }
    : pool;
  const baseDb = fakeDb(settings.guild ? { data: settings.guild } : undefined);
  const db = {
    selectFrom: (table: string) => {
      if (settings.failGuildSettings && table === "guild_settings") {
        const failQuery = {
          selectAll: () => failQuery,
          select: () => failQuery,
          where: () => failQuery,
          executeTakeFirst: async () => {
            throw new Error("guild_settings db down");
          },
        };
        return failQuery;
      }
      return baseDb.selectFrom();
    },
    insertInto: (table: string) => {
      if (settings.failStampTracking && table === "stamp_usage") {
        const failInsert = {
          values: () => failInsert,
          onConflict: () => failInsert,
          execute: async () => {
            throw new Error("stamp_usage db down");
          },
        };
        return failInsert;
      }
      return baseDb.insertInto();
    },
  };
  const ctx = {
    client,
    config: { GUILD_ID },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (meta: { err: unknown }) => errors.push(meta.err),
    },
    db,
    automodDb: fakeDb(settings.automod ? { data: settings.automod } : undefined),
    ticketDb: fakeDb(),
    mainPgPool: pool,
    messageLogPgPool: messageLogPool,
    messageAttachmentPgPool: pool,
    vcTimePgPool: pool,
  };
  const lifecycle = { isClosed: () => false, setJapaneseWorker: async () => undefined, shutdown: async () => undefined };

  const handle = await registerClientEventHandlers(ctx as never, lifecycle as never, {} as never);
  const botPermissions = { has: () => true };
  const message = {
    id: "300000000000000001",
    guildId: GUILD_ID,
    channelId: "200000000000000001",
    guild: { id: GUILD_ID, members: { me: { permissionsIn: () => botPermissions } } },
    author: { id: "400000000000000001", bot: false, tag: "user", toString: () => "@user" },
    member: { permissions: { has: () => false }, moderatable: false },
    channel: { id: "200000000000000001", isThread: () => false, isTextBased: () => false },
    attachments: new Map(),
    stickers: new Map(),
    embeds: [],
    content,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    delete: async () => {
      deleted += 1;
    },
  };

  try {
    client.emit("messageCreate", message);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await handle.shutdown();
  }
  return { deleted, pacchiSql, errors };
}

test("messageCreate deletes blocked invites before any auto reply can handle the message", async () => {
  const result = await emitMessage("ぱっちぃ https://discord.gg/example", {
    automod: { enabled: true, inviteBlock: true, spamBlock: false, modlogChannelId: "" },
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted, 1);
  assert.deepEqual(result.pacchiSql, []);
});

test("messageCreate applies the emoji restriction before any auto reply can handle the message", async () => {
  const result = await emitMessage("ぱっちぃ 😀", {
    automod: { enabled: false },
    guild: { emoji_restricted_user_ids: ["400000000000000001"] },
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted, 1);
  assert.deepEqual(result.pacchiSql, []);
});

test("messageCreate still passes allowed messages to auto replies", async () => {
  const result = await emitMessage("ぱっちぃ こんにちは", {
    automod: { enabled: true, inviteBlock: true, spamBlock: false, modlogChannelId: "" },
  });

  assert.equal(result.deleted, 0);
  assert.equal(result.pacchiSql.length > 0, true);
});

// 一括削除イベントを流し、message_logs へ記録できたメッセージ ID と、挿入を試みた回数を返す。
async function emitBulkDelete(
  messageIds: string[],
  options: { failMessageId?: string } = {},
): Promise<{ inserted: string[]; errors: unknown[]; expansionCalls: string[] }> {
  const client = new EventEmitter();
  const inserted: string[] = [];
  const errors: unknown[] = [];
  const expansionCalls: string[] = [];
  let insertAttempts = 0;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (String(sql).includes("INSERT INTO message_logs")) {
        insertAttempts += 1;
        const messageId = String(params?.[11]);
        if (messageId === options.failMessageId) {
          throw new Error("message log insert failed");
        }
        inserted.push(messageId);
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const ctx = {
    client,
    config: { GUILD_ID },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (meta: { err?: unknown }) => {
        if (meta.err) {
          errors.push(meta.err);
        }
      },
    },
    db: fakeDb(),
    ticketDb: fakeDb(),
    mainPgPool: pool,
    messageLogPgPool: pool,
    messageAttachmentPgPool: pool,
    vcTimePgPool: pool,
  };
  const lifecycle = { isClosed: () => false, setJapaneseWorker: async () => undefined, shutdown: async () => undefined };
  const utilitiesBundle = {
    expansions: {
      onDelete: async (message: { id: string }) => {
        expansionCalls.push(message.id);
      },
    },
  };
  const messages = new Map(messageIds.map((id) => [id, {
    id,
    guildId: GUILD_ID,
    channelId: "200000000000000001",
    guild: { id: GUILD_ID },
    author: {
      id: "400000000000000001",
      bot: false,
      tag: "user",
      username: "user",
      globalName: "user",
    },
    member: { displayName: "user" },
    content: `deleted ${id}`,
    embeds: [],
    attachments: new Map(),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  }]));

  const handle = await registerClientEventHandlers(
    ctx as never,
    lifecycle as never,
    utilitiesBundle as never,
  );
  try {
    client.emit("messageDeleteBulk", messages);
    const deadline = Date.now() + 5_000;
    const isComplete = () =>
      insertAttempts >= messageIds.length && (!options.failMessageId || errors.length > 0);
    while (!isComplete() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    await handle.shutdown();
  }
  return { inserted, errors, expansionCalls };
}

test("messageDeleteBulk records every deleted message in the message log", async () => {
  const result = await emitBulkDelete(["300000000000000001", "300000000000000002", "300000000000000003"]);

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.inserted, ["300000000000000001", "300000000000000002", "300000000000000003"]);
  assert.deepEqual(result.expansionCalls, ["300000000000000001", "300000000000000002", "300000000000000003"]);
});

test("messageDeleteBulk keeps recording remaining messages when one message fails", async () => {
  const result = await emitBulkDelete(["300000000000000001", "300000000000000002", "300000000000000003"], {
    failMessageId: "300000000000000002",
  });

  assert.equal(result.errors.length, 1);
  assert.deepEqual(result.inserted, ["300000000000000001", "300000000000000003"]);
});

test("messageCreate continues AutoMod and replies even when message log options, log insert, or stamp tracking fail", async () => {
  // 1. getMessageLogOptions が DB エラーでも AutoMod が違反を削除する。
  const onGuildSettingsFail = await emitMessage("ぱっちぃ https://discord.gg/example", {
    automod: { enabled: true, inviteBlock: true, spamBlock: false, modlogChannelId: "" },
    failGuildSettings: true,
  });
  assert.equal(onGuildSettingsFail.deleted, 1);
  assert.deepEqual(onGuildSettingsFail.pacchiSql, []);
  assert.equal(onGuildSettingsFail.errors.length >= 1, true);

  // 2. messageLogPgPool が DB エラーでも返信機能（ぱっちぃ）へ進む。
  const onMessageLogFail = await emitMessage("ぱっちぃ こんにちは", {
    automod: { enabled: true, inviteBlock: true, spamBlock: false, modlogChannelId: "" },
    failMessageLogPool: true,
  });
  assert.equal(onMessageLogFail.deleted, 0);
  assert.equal(onMessageLogFail.pacchiSql.length > 0, true);
  assert.equal(onMessageLogFail.errors.length >= 1, true);

  // 3. スタンプ集計が DB エラーでも後続の AutoMod が動く。
  const onStampFail = await emitMessage("ぱっちぃ <:test:123456789012345678> https://discord.gg/example", {
    automod: { enabled: true, inviteBlock: true, spamBlock: false, modlogChannelId: "" },
    failStampTracking: true,
  });
  assert.equal(onStampFail.deleted, 1);
  assert.deepEqual(onStampFail.pacchiSql, []);
  assert.equal(onStampFail.errors.length >= 1, true);
});
