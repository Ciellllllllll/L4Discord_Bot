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
  };
  return { selectFrom: () => query, insertInto: () => insert };
}

// messageCreate を1回流し、削除された回数と、ぱっちぃが実行した SQL を返す。
async function emitMessage(
  content: string,
  settings: { automod?: unknown; guild?: unknown },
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
  const ctx = {
    client,
    config: { GUILD_ID },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (meta: { err: unknown }) => errors.push(meta.err),
    },
    db: fakeDb(settings.guild ? { data: settings.guild } : undefined),
    automodDb: fakeDb(settings.automod ? { data: settings.automod } : undefined),
    ticketDb: fakeDb(),
    mainPgPool: pool,
    messageLogPgPool: pool,
    messageAttachmentPgPool: pool,
    vcTimePgPool: pool,
  };
  const lifecycle = { setJapaneseWorker: async () => undefined, shutdown: async () => undefined };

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
