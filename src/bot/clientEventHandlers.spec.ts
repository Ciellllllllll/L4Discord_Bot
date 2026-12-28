import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { registerClientEventHandlers } from "./clientEventHandlers.js";

const GUILD_ID = "100000000000000001";

// select の結果として常に同じ1行（または無し）を返し、書き込みは捨てる偽の Kysely。
function fakeDb(row?: unknown, failSelect = false) {
  const insert = {
    values: () => insert,
    onConflict: () => insert,
    execute: async () => [],
  };
  const query = {
    selectAll: () => query,
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => {
      if (failSelect) {
        throw new Error("db select down");
      }
      return row;
    },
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
  const lifecycle = { setJapaneseWorker: async () => undefined, shutdown: async () => undefined };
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

// messageUpdate の検査用に、投稿時と同じ形のメッセージを作る。
function createUpdateMessage(options: {
  content?: string;
  editedTimestamp?: number | null;
  partial?: boolean;
  messageId: string;
  authorId: string;
  onDelete: () => void;
}) {
  const message: {
    id: string;
    guildId: string;
    channelId: string;
    guild: { id: string; members: { me: { permissionsIn: () => { has: () => boolean } } } };
    author?: { id: string; bot: boolean; tag: string; toString: () => string };
    member: { permissions: { has: () => boolean }; moderatable: boolean };
    channel: { id: string; isThread: () => boolean; isTextBased: () => boolean; isDMBased: () => boolean };
    attachments: Map<string, unknown>;
    stickers: Map<string, unknown>;
    embeds: unknown[];
    content?: string;
    editedTimestamp: number | null;
    createdAt: Date;
    partial: boolean;
    delete: () => Promise<void>;
  } = {
    id: options.messageId,
    guildId: GUILD_ID,
    channelId: "200000000000000001",
    guild: { id: GUILD_ID, members: { me: { permissionsIn: () => ({ has: () => true }) } } },
    author: {
      id: options.authorId,
      bot: false,
      tag: "user",
      toString: () => "@user",
    },
    member: { permissions: { has: () => false }, moderatable: false },
    channel: { id: "200000000000000001", isThread: () => false, isTextBased: () => false, isDMBased: () => false },
    attachments: new Map(),
    stickers: new Map(),
    embeds: [],
    content: options.content ?? "",
    editedTimestamp: options.editedTimestamp ?? null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    partial: options.partial ?? false,
    delete: async () => {
      options.onDelete();
    },
  };
  if (message.partial) {
    delete message.author;
    delete message.content;
  }
  return message;
}

// messageUpdate を1回流し、削除回数・ログ・警告・記録した編集内容を返す。
async function emitMessageUpdate(settings: {
  oldContent?: string;
  newContent?: string;
  newEditedTimestamp?: number | null;
  newPartial?: boolean;
  fetchError?: unknown;
  automod?: unknown;
  guild?: unknown;
  authorId?: string;
  failMessageLogPool?: boolean;
  failAutomodSettings?: boolean;
}): Promise<{
  deleted: number;
  errors: unknown[];
  warns: { fields: Record<string, unknown>; message: string }[];
  loggedEdits: string[];
  events: string[];
}> {
  const client = new EventEmitter();
  const errors: unknown[] = [];
  const warns: { fields: Record<string, unknown>; message: string }[] = [];
  const loggedEdits: string[] = [];
  const events: string[] = [];
  let deleted = 0;
  const messageId = "300000000000000001";
  const authorId = settings.authorId ?? "400000000000000001";
  const recordDelete = () => {
    deleted += 1;
    events.push("delete");
  };
  const oldMessage = createUpdateMessage({
    content: settings.oldContent ?? "",
    messageId,
    authorId,
    onDelete: recordDelete,
  });
  const fullNewMessage = createUpdateMessage({
    content: settings.newContent ?? "",
    editedTimestamp: settings.newEditedTimestamp ?? null,
    messageId,
    authorId,
    onDelete: recordDelete,
  });
  const newMessage: Record<string, unknown> = settings.newPartial
    ? {
        id: messageId,
        guildId: GUILD_ID,
        channelId: "200000000000000001",
        editedTimestamp: settings.newEditedTimestamp ?? null,
        partial: true,
        fetch: async () => {
          if (settings.fetchError) {
            throw settings.fetchError;
          }
          return fullNewMessage;
        },
      }
    : fullNewMessage;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (String(sql).includes("INSERT INTO message_logs")) {
        if (settings.failMessageLogPool) {
          throw new Error("message log db down");
        }
        events.push("log");
        loggedEdits.push(String(params?.[5] ?? ""));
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
      warn: (fields: Record<string, unknown>, message?: string) => {
        warns.push({ fields: fields ?? {}, message: message ?? "" });
      },
      error: (meta: { err?: unknown }, message?: string) => {
        errors.push(meta.err ?? message);
      },
    },
    db: fakeDb(settings.guild ? { data: settings.guild } : undefined),
    automodDb: fakeDb(
      settings.automod ? { data: settings.automod } : undefined,
      settings.failAutomodSettings ?? false,
    ),
    ticketDb: fakeDb(),
    mainPgPool: pool,
    messageLogPgPool: pool,
    messageAttachmentPgPool: pool,
    vcTimePgPool: pool,
  };
  const lifecycle = { setJapaneseWorker: async () => undefined, shutdown: async () => undefined };
  const utilitiesBundle = {
    log: { warn: () => undefined },
    expansions: { onUpdate: async () => undefined },
    linkPreview: { hasLinks: () => false },
    leaveNotifierMessages: { hasLinks: () => false },
  };

  const handle = await registerClientEventHandlers(
    ctx as never,
    lifecycle as never,
    utilitiesBundle as never,
  );
  try {
    client.emit("messageUpdate", oldMessage, newMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await handle.shutdown();
  }
  return { deleted, errors, warns, loggedEdits, events };
}

const BLOCKING_INVITE_AUTOMOD = {
  enabled: true,
  inviteBlock: true,
  linkBlock: false,
  spamBlock: false,
  timeoutSec: 0,
  modlogChannelId: "",
};

test("messageUpdate deletes a message when an edit adds an invite link, after recording the edit", async () => {
  const result = await emitMessageUpdate({
    oldContent: "こんにちは",
    newContent: "こんにちは https://discord.gg/example",
    newEditedTimestamp: 1767225660000,
    automod: BLOCKING_INVITE_AUTOMOD,
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted, 1);
  assert.deepEqual(result.loggedEdits, ["こんにちは https://discord.gg/example"]);
  assert.deepEqual(result.events, ["log", "delete"]);
});

test("messageUpdate deletes a message when a restricted user adds an emoji by editing", async () => {
  const authorId = "400000000000000002";
  const result = await emitMessageUpdate({
    oldContent: "こんにちは",
    newContent: "こんにちは 😀",
    newEditedTimestamp: 1767225660000,
    authorId,
    automod: { enabled: false, spamBlock: false },
    guild: { emoji_restricted_user_ids: [authorId] },
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted, 1);
});

test("messageUpdate does not count edits toward spam detection", async () => {
  const authorId = "400000000000000003";
  const automod = {
    enabled: true,
    inviteBlock: true,
    linkBlock: true,
    spamBlock: true,
    spamThreshold: 2,
    spamWindowSec: 60,
    timeoutSec: 0,
    modlogChannelId: "",
  };

  for (let i = 1; i <= 3; i += 1) {
    const result = await emitMessageUpdate({
      oldContent: "こんにちは",
      newContent: `こんにちは ${i}`,
      newEditedTimestamp: 1767225660000 + i * 1000,
      authorId,
      automod,
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.deleted, 0);
  }
});

test("messageUpdate ignores embed-only updates even if the content contains an invite", async () => {
  const result = await emitMessageUpdate({
    oldContent: "https://discord.gg/example",
    newContent: "https://discord.gg/example",
    newEditedTimestamp: null,
    automod: BLOCKING_INVITE_AUTOMOD,
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted, 0);
});

test("messageUpdate fetches a partial edited message before moderation checks", async () => {
  const result = await emitMessageUpdate({
    oldContent: "こんにちは",
    newContent: "こんにちは https://discord.gg/example",
    newEditedTimestamp: 1767225660000,
    newPartial: true,
    automod: BLOCKING_INVITE_AUTOMOD,
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted, 1);
});

test("messageUpdate warns and skips moderation when a partial edited message cannot be fetched", async () => {
  const fetchError = new Error("Unknown Message");
  const result = await emitMessageUpdate({
    oldContent: "こんにちは",
    newContent: "こんにちは https://discord.gg/example",
    newEditedTimestamp: 1767225660000,
    newPartial: true,
    fetchError,
    automod: BLOCKING_INVITE_AUTOMOD,
  });

  assert.equal(result.deleted, 0);
  assert.deepEqual(result.errors, []);
  const moderationWarns = result.warns.filter((warn) => warn.message.includes("moderation check skipped"));
  assert.equal(moderationWarns.length, 1);
  assert.equal(moderationWarns[0]!.fields.err, fetchError);
  assert.equal(moderationWarns[0]!.fields.messageId, "300000000000000001");
  assert.match(moderationWarns[0]!.message, /partial/);
});

test("messageUpdate still runs moderation when recording the edit in the message log fails", async () => {
  const result = await emitMessageUpdate({
    oldContent: "こんにちは",
    newContent: "こんにちは https://discord.gg/example",
    newEditedTimestamp: 1767225660000,
    failMessageLogPool: true,
    automod: BLOCKING_INVITE_AUTOMOD,
  });

  assert.equal(result.deleted, 1);
  assert.equal(result.errors.length, 1);
});

test("messageUpdate still records the edit in the message log when AutoMod settings fail to load", async () => {
  const result = await emitMessageUpdate({
    oldContent: "こんにちは",
    newContent: "こんにちは https://discord.gg/example",
    newEditedTimestamp: 1767225660000,
    failAutomodSettings: true,
    automod: BLOCKING_INVITE_AUTOMOD,
  });

  assert.equal(result.deleted, 0);
  assert.deepEqual(result.loggedEdits, ["こんにちは https://discord.gg/example"]);
  assert.equal(result.errors.length, 1);
});
