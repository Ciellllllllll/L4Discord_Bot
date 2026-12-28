import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelType, DiscordAPIError } from "discord.js";
import { componentCardsPayload } from "../../core/componentCard.js";
import { createPinoCaptureLogger } from "../../test/pinoCapture.js";
import { buildModmailThreadSummaryEmbed } from "./modmailCards.js";
import { logModmailEvent } from "./modmailEventsLog.js";
import {
  createStaffThread,
  createTicketFromIntakeForm,
  handleModmailDmMessage,
} from "./modmailService.js";
import { relayUserPayloadToThread } from "./modmailThreadRelay.js";
import type { ModmailThreadRow } from "./modmailRepository.js";

test("handleModmailDmMessage notifies user when !send fails to deliver to staff thread", async () => {
  const userDmPayloads: unknown[] = [];
  const openTicket = {
    id: "11111111-1111-4111-8111-111111111111",
    guild_id: "guild-1",
    user_id: "user-1",
    channel_id: "parent-1",
    thread_id: "thread-1",
    status: "open",
    data: {},
    created_at: new Date("2026-01-01T00:00:00.000Z"),
  };

  const query = {
    selectAll: () => query,
    where: () => query,
    orderBy: () => query,
    executeTakeFirst: async () => openTicket,
  };

  const ctx = {
    ticketDb: { selectFrom: () => query },
    log: { warn: () => undefined },
    client: {
      guilds: {
        fetch: async () => ({
          channels: {
            fetch: async () => ({
              isTextBased: () => true,
              send: async () => {
                throw new Error("thread send failed");
              },
            }),
          },
        }),
      },
    },
  };

  const message = {
    author: {
      id: "user-1",
      bot: false,
      send: async (payload: unknown) => {
        userDmPayloads.push(payload);
      },
    },
    content: "!send スタッフへの返信です",
    attachments: new Map(),
  };

  const handled = await handleModmailDmMessage(ctx as never, message as never);

  assert.equal(handled, true);
  assert.equal(userDmPayloads.length, 1);
  assert.match(JSON.stringify(userDmPayloads[0]), /送信に失敗しました/);
});

test("createTicketFromIntakeForm preserves full 2000-char body in DB and staff thread within Discord V2 limits", async () => {
  const body2000 = `${"あ".repeat(1991)}末尾10文字です！`;
  assert.equal(body2000.length, 2000);

  let storedRow: Record<string, unknown> | null = null;
  const threadMessages: unknown[] = [];

  const selectQuery = (table: string) => {
    const q = {
      selectAll: () => q,
      select: () => q,
      where: () => q,
      orderBy: () => q,
      executeTakeFirst: async () => {
        if (table === "modmail_threads") {
          return storedRow;
        }
        if (table === "modmail_intakes") {
          return { guild_id: "guild-1", user_id: "user-1", status: "active" };
        }
        return undefined;
      },
    };
    return q;
  };

  const ticketDb = {
    selectFrom: (table: string) => selectQuery(table),
    insertInto: (table: string) => ({
      values: (val: Record<string, unknown>) => ({
        execute: async () => {
          if (table === "modmail_threads") {
            storedRow = { ...val, data: JSON.parse(String(val.data)) };
          }
          return [];
        },
        onConflict: () => ({ execute: async () => [] }),
      }),
    }),
    updateTable: (table: string) => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({
          where: () => ({ execute: async () => [] }),
          execute: async () => {
            if (table === "modmail_threads" && storedRow) {
              storedRow = {
                ...storedRow,
                ...patch,
                data: typeof patch.data === "string" ? JSON.parse(patch.data) : storedRow.data,
              };
            }
            return [];
          },
        }),
      }),
    }),
    deleteFrom: () => ({
      where: () => ({ execute: async () => [] }),
    }),
  };

  const fakeThread = {
    id: "thread-1",
    isTextBased: () => true,
    send: async (payload: unknown) => {
      threadMessages.push(payload);
      return { id: `msg-${threadMessages.length}` };
    },
  };

  const fakeParent = {
    id: "1234567890",
    type: ChannelType.GuildText,
    isTextBased: () => true,
    send: async () => ({
      startThread: async () => fakeThread,
      delete: async () => undefined,
    }),
  };

  const ctx = {
    config: {
      MOD_LOG_CHANNEL_ID: "1234567890",
      ADMIN_ROLE_ID: "",
    },
    ticketDb,
    log: { warn: () => undefined, error: () => undefined },
    client: {
      guilds: {
        fetch: async () => ({
          id: "guild-1",
          channels: {
            cache: new Map([["1234567890", fakeParent]]),
            fetch: async (id: string) => (id === "thread-1" ? fakeThread : fakeParent),
          },
        }),
      },
    },
  };

  const result = await createTicketFromIntakeForm(ctx as never, {
    guildId: "guild-1",
    userId: "user-1",
    title: "2000文字の相談テスト",
    body: body2000,
    attachments: [],
  });

  assert.equal(result.ok, true);
  const finalRow = storedRow as Record<string, unknown> | null;
  assert.ok(finalRow);
  const savedData = finalRow.data as { body?: string };
  assert.equal(savedData.body, body2000);

  // スタッフスレッドへ送られたサマリーカードとフォーム受付カードの両方に全文が含まれる。
  assert.equal(threadMessages.length, 2);
  for (const payload of threadMessages) {
    const serialized = JSON.stringify(payload);
    assert.ok(serialized.includes("末尾10文字です！"), "2000-char tail must not be truncated");
    const components = (payload as { components?: Array<{ components?: Array<{ content?: string }> }> }).components ?? [];
    const totalTextLen = components
      .flatMap((container) => container.components ?? [])
      .reduce((sum, item) => sum + (item.content?.length ?? 0), 0);
    assert.ok(totalTextLen <= 4000, `Components V2 text length ${totalTextLen} must be <= 4000`);
  }

  // サマリーカード単体も 2000 文字を切らず 4000 文字以内に収める。
  const summaryCard = buildModmailThreadSummaryEmbed(
    {
      id: "11111111-1111-4111-8111-111111111111",
      guild_id: "guild-1",
      user_id: "user-1",
      channel_id: "1234567890",
      thread_id: "thread-1",
      status: "open",
      data: { subject: "件名", body: body2000 },
      created_at: new Date("2026-01-01T00:00:00.000Z"),
    },
    { subject: "件名", body: body2000 },
  );
  const payload = componentCardsPayload([summaryCard]);
  assert.ok(JSON.stringify(payload).includes("末尾10文字です！"));
});

test("createTicketFromIntakeForm logs warning via pino without leaking DB detail on insert failure", async () => {
  const secretTitle = "秘密のタイトル";
  const secretBody = "秘密の相談本文";
  const dbError = Object.assign(new Error("insert failed"), {
    name: "DatabaseError",
    code: "23505",
    detail: `Failing row contains (${secretTitle}, ${secretBody})`,
  });
  const capture = createPinoCaptureLogger();

  const selectQuery = (table: string) => {
    const q = {
      selectAll: () => q,
      select: () => q,
      where: () => q,
      orderBy: () => q,
      executeTakeFirst: async () => {
        if (table === "modmail_intakes") {
          return { guild_id: "guild-1", user_id: "user-1", status: "active" };
        }
        return undefined;
      },
    };
    return q;
  };

  const ctx = {
    config: {
      MOD_LOG_CHANNEL_ID: "1234567890",
      ADMIN_ROLE_ID: "",
    },
    ticketDb: {
      selectFrom: (table: string) => selectQuery(table),
      insertInto: () => ({
        values: () => ({
          execute: async () => {
            throw dbError;
          },
        }),
      }),
    },
    log: capture.log,
    client: {
      guilds: {
        fetch: async () => ({ id: "guild-1" }),
      },
    },
  };

  const result = await createTicketFromIntakeForm(ctx as never, {
    guildId: "guild-1",
    userId: "user-1",
    title: secretTitle,
    body: secretBody,
    attachments: [],
  });

  assert.deepEqual(result, {
    ok: false,
    message: "チケット作成に失敗しました。時間をおいて再度お試しください。",
  });
  const rawOutput = capture.output();
  assert.ok(rawOutput.includes("modmail ticket skeleton insert failed"));
  assert.ok(rawOutput.includes("23505"));
  assert.ok(rawOutput.includes("guild-1"));
  assert.ok(rawOutput.includes("user-1"));
  assert.ok(!rawOutput.includes(secretTitle));
  assert.ok(!rawOutput.includes(secretBody));
});

test("createStaffThread logs stage warning via pino without leaking DiscordAPIError requestBody on summary send and forum create failures", async () => {
  const secretBody = "秘密のスタッフスレッド本文";
  const makeDiscordError = (message: string) =>
    new DiscordAPIError(
      { message, code: 50035 },
      50035,
      400,
      "POST",
      "https://discord.com/api/v10/channels/1234567890/messages",
      { body: { content: secretBody } },
    );

  const row: ModmailThreadRow = {
    id: "22222222-2222-4222-8222-222222222222",
    guild_id: "guild-1",
    user_id: "user-1",
    channel_id: "1234567890",
    thread_id: null,
    status: "open",
    data: { subject: "件名", body: secretBody },
    created_at: new Date("2026-01-01T00:00:00.000Z"),
  };

  // テキストチャンネルのサマリー送信失敗
  const summaryCapture = createPinoCaptureLogger();
  let deletedThread = false;
  const failingThread = {
    id: "thread-fail-1",
    isTextBased: () => true,
    send: async () => {
      throw makeDiscordError("Invalid Form Body on summary");
    },
    delete: async () => {
      deletedThread = true;
    },
  };
  const textParent = {
    id: "1234567890",
    type: ChannelType.GuildText,
    isTextBased: () => true,
    send: async () => ({
      startThread: async () => failingThread,
      delete: async () => undefined,
    }),
  };
  const textResult = await createStaffThread(
    { config: { MOD_LOG_CHANNEL_ID: "1234567890", ADMIN_ROLE_ID: "" }, log: summaryCapture.log } as never,
    { id: "guild-1", channels: { cache: new Map([["1234567890", textParent]]) } } as never,
    row,
  );
  assert.equal(textResult, null);
  assert.equal(deletedThread, true);
  const summaryLog = summaryCapture.output();
  assert.ok(summaryLog.includes("summary_send"));
  assert.ok(summaryLog.includes(row.id));
  assert.ok(summaryLog.includes("guild-1"));
  assert.ok(summaryLog.includes("50035"));
  assert.ok(!summaryLog.includes(secretBody));

  // フォーラムのスレッド作成失敗
  const forumCapture = createPinoCaptureLogger();
  const forumParent = {
    id: "1234567890",
    type: ChannelType.GuildForum,
    threads: {
      create: async () => {
        throw makeDiscordError("Invalid Form Body on forum");
      },
    },
  };
  const forumResult = await createStaffThread(
    { config: { MOD_LOG_CHANNEL_ID: "1234567890", ADMIN_ROLE_ID: "" }, log: forumCapture.log } as never,
    { id: "guild-1", channels: { cache: new Map([["1234567890", forumParent]]) } } as never,
    row,
  );
  assert.equal(forumResult, null);
  const forumLog = forumCapture.output();
  assert.ok(forumLog.includes("forum_thread_create"));
  assert.ok(forumLog.includes(row.id));
  assert.ok(forumLog.includes("guild-1"));
  assert.ok(forumLog.includes("50035"));
  assert.ok(!forumLog.includes(secretBody));
});

test("relayUserPayloadToThread logs warning via pino without leaking DiscordAPIError requestBody", async () => {
  const secretReply = "秘密のユーザー返信本文";
  const capture = createPinoCaptureLogger();
  const discordError = new DiscordAPIError(
    { message: "Invalid Form Body", code: 50035 },
    50035,
    400,
    "POST",
    "https://discord.com/api/v10/channels/thread-1/messages",
    { body: { content: secretReply } },
  );

  const row: ModmailThreadRow = {
    id: "33333333-3333-4333-8333-333333333333",
    guild_id: "guild-1",
    user_id: "user-1",
    channel_id: "parent-1",
    thread_id: "thread-1",
    status: "open",
    data: {},
    created_at: new Date("2026-01-01T00:00:00.000Z"),
  };

  const ctx = {
    ticketDb: {},
    log: capture.log,
    client: {
      guilds: {
        fetch: async () => ({
          channels: {
            fetch: async () => ({
              isTextBased: () => true,
              send: async () => {
                throw discordError;
              },
            }),
          },
        }),
      },
    },
  };

  const relayed = await relayUserPayloadToThread(ctx as never, row, "User Reply", secretReply, []);
  assert.equal(relayed, false);

  const rawOutput = capture.output();
  assert.ok(rawOutput.includes("relayUserPayloadToThread failed"));
  assert.ok(rawOutput.includes(row.id));
  assert.ok(rawOutput.includes("50035"));
  assert.ok(!rawOutput.includes(secretReply));
});

test("logModmailEvent logs warning via pino without leaking DB detail", async () => {
  const secretBody = "秘密のイベント本文";
  const capture = createPinoCaptureLogger();
  const dbError = Object.assign(new Error("insert event failed"), {
    name: "DatabaseError",
    code: "23514",
    detail: `Failing row contains (${secretBody})`,
  });

  const ctx = {
    log: capture.log,
    ticketDb: {
      insertInto: () => ({
        values: () => ({
          execute: async () => {
            throw dbError;
          },
        }),
      }),
    },
  };

  await logModmailEvent(ctx as never, "TICKET_CREATED", { content: secretBody });

  const rawOutput = capture.output();
  assert.ok(rawOutput.includes("modmail event log failed"));
  assert.ok(rawOutput.includes("TICKET_CREATED"));
  assert.ok(rawOutput.includes("23514"));
  assert.ok(!rawOutput.includes(secretBody));
});
