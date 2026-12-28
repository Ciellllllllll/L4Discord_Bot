import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttachmentBuilder } from "discord.js";
import type { AttachmentMeta } from "../../core/discordAttachments.js";
import type { ModmailThreadRow } from "./modmailRepository.js";
import { relayUserPayloadToThread } from "./modmailThreadRelay.js";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";
const GUILD_ID = "guild-1";
const THREAD_ID = "thread-1";

type RelayCtx = Parameters<typeof relayUserPayloadToThread>[0];

function asFake<T>(value: object): T {
  return value as never;
}

function createTicketRow(overrides: Partial<ModmailThreadRow> = {}): ModmailThreadRow {
  return {
    id: TICKET_ID,
    guild_id: GUILD_ID,
    user_id: "user-1",
    channel_id: "parent-1",
    thread_id: THREAD_ID,
    status: "open",
    data: {},
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function createRelayHarness(options: {
  guild?: "ok" | "null" | "reject";
  thread?: "ok" | "null" | "nonText" | "reject";
  sendImpl?: (payload: unknown, callIndex: number) => Promise<void>;
} = {}) {
  const sentPayloads: Array<{ content?: string; files?: AttachmentBuilder[]; allowedMentions?: unknown }> = [];
  const loggedEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const fetchedGuildIds: string[] = [];
  const fetchedChannelIds: string[] = [];

  const threadObj =
    options.thread === "nonText"
      ? { isTextBased: () => false }
      : {
          isTextBased: () => true,
          send: async (payload: { content?: string; files?: AttachmentBuilder[]; allowedMentions?: unknown }) => {
            const callIndex = sentPayloads.length;
            if (options.sendImpl) {
              await options.sendImpl(payload, callIndex);
            }
            sentPayloads.push(payload);
            return { id: `msg-${sentPayloads.length}` };
          },
        };

  const ctx = asFake<RelayCtx>({
    log: { warn: () => undefined },
    ticketDb: {
      insertInto: (table: string) => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            if (table === "modmail_events") {
              loggedEvents.push({
                eventType: String(value.event_type),
                payload: JSON.parse(String(value.payload)) as Record<string, unknown>,
              });
            }
            return [];
          },
        }),
      }),
    },
    client: {
      guilds: {
        fetch: async (guildId: string) => {
          fetchedGuildIds.push(guildId);
          if (guildId !== GUILD_ID) {
            throw new Error(`unexpected guildId: ${guildId}`);
          }
          if (options.guild === "null") {
            return null;
          }
          if (options.guild === "reject") {
            throw new Error("guild fetch failed");
          }
          return {
            channels: {
              fetch: async (channelId: string) => {
                fetchedChannelIds.push(channelId);
                if (channelId !== THREAD_ID) {
                  throw new Error(`unexpected channelId: ${channelId}`);
                }
                if (options.thread === "null") {
                  return null;
                }
                if (options.thread === "reject") {
                  throw new Error("thread fetch failed");
                }
                return threadObj;
              },
            },
          };
        },
      },
    },
  });

  return { ctx, sentPayloads, loggedEvents, fetchedGuildIds, fetchedChannelIds };
}

test("relayUserPayloadToThread sends user reply content to the staff thread and logs the event", async () => {
  const harness = createRelayHarness();
  const row = createTicketRow();

  const relayed = await relayUserPayloadToThread(
    harness.ctx,
    row,
    "User Reply",
    "追加の相談内容です",
    [],
    { isFirstTicketMessage: true },
  );

  assert.equal(relayed, true);
  assert.deepEqual(harness.fetchedGuildIds, [GUILD_ID]);
  assert.deepEqual(harness.fetchedChannelIds, [THREAD_ID]);
  assert.equal(harness.sentPayloads.length, 1);

  assert.deepEqual(harness.sentPayloads[0]?.allowedMentions, { parse: [] });
  const serialized = JSON.stringify(harness.sentPayloads[0]);
  assert.ok(serialized.includes("User Reply"));
  assert.ok(serialized.includes("このメッセージでチケットが作成されました。"));
  assert.ok(serialized.includes("追加の相談内容です"));

  assert.deepEqual(harness.loggedEvents, [
    {
      eventType: "USER_REPLY_RELAY",
      payload: { ticket_id: TICKET_ID, guild_id: GUILD_ID, kind: "User Reply" },
    },
  ]);
});

test("relayUserPayloadToThread uses fallback text and logs USER_DM_RECEIVED for !send replies", async () => {
  const harness = createRelayHarness();
  const row = createTicketRow();

  const relayed = await relayUserPayloadToThread(
    harness.ctx,
    row,
    "User DM 受信",
    "   ",
    [],
  );

  assert.equal(relayed, true);
  assert.equal(harness.sentPayloads.length, 1);
  assert.ok(JSON.stringify(harness.sentPayloads[0]).includes("(本文なし)"));
  assert.deepEqual(harness.loggedEvents, [
    {
      eventType: "USER_DM_RECEIVED",
      payload: {
        ticket_id: TICKET_ID,
        guild_id: GUILD_ID,
        user_id: "user-1",
        thread_id: THREAD_ID,
        source: "user_send_command",
      },
    },
  ]);
});

test("relayUserPayloadToThread forwards downloaded attachment file name and content to the staff thread", async (t) => {
  const attachmentUrl = "https://cdn.discordapp.com/attachments/1/2/proof.txt";
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.equal(String(url), attachmentUrl);
    return new Response(Buffer.from("proof-content"), { status: 200 });
  });

  const harness = createRelayHarness();
  const attach: AttachmentMeta[] = [
    {
      id: "att-1",
      name: "proof.txt",
      url: attachmentUrl,
      content_type: "text/plain",
      size: 13,
    },
  ];

  const relayed = await relayUserPayloadToThread(
    harness.ctx,
    createTicketRow(),
    "User Reply Attachment",
    "添付付きの相談",
    attach,
  );

  assert.equal(relayed, true);
  assert.equal(harness.sentPayloads.length, 2);
  const files = harness.sentPayloads[1]?.files;
  assert.ok(Array.isArray(files));
  assert.equal(files.length, 1);
  assert.equal(files[0]?.name, "proof.txt");
  assert.equal(Buffer.isBuffer(files[0]?.attachment), true);
  assert.equal((files[0]?.attachment as Buffer).toString("utf8"), "proof-content");
});

test("relayUserPayloadToThread notifies the staff thread when attachment download fails", async (t) => {
  const failedUrl = "https://cdn.discordapp.com/attachments/1/2/missing.png";
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.equal(String(url), failedUrl);
    return new Response("not found", { status: 404 });
  });

  const harness = createRelayHarness();
  const attach: AttachmentMeta[] = [
    {
      id: "att-2",
      name: "missing.png",
      url: failedUrl,
      content_type: "image/png",
      size: 100,
    },
  ];

  const relayed = await relayUserPayloadToThread(
    harness.ctx,
    createTicketRow(),
    "User Reply Attachment",
    "添付取得失敗テスト",
    attach,
  );

  assert.equal(relayed, true);
  assert.equal(harness.sentPayloads.length, 2);
  const notice = harness.sentPayloads[1]?.content ?? "";
  assert.ok(notice.includes("添付の一部転送に失敗しました。"));
  assert.ok(notice.includes(failedUrl));
});

test("relayUserPayloadToThread returns false when thread_id, guild, or text thread is unavailable or fetch throws", async () => {
  const noThreadId = createRelayHarness();
  assert.equal(
    await relayUserPayloadToThread(
      noThreadId.ctx,
      createTicketRow({ thread_id: null }),
      "User Reply",
      "本文",
      [],
    ),
    false,
  );
  assert.deepEqual(noThreadId.fetchedGuildIds, []);

  const missingGuild = createRelayHarness({ guild: "reject" });
  assert.equal(
    await relayUserPayloadToThread(missingGuild.ctx, createTicketRow(), "User Reply", "本文", []),
    false,
  );
  assert.deepEqual(missingGuild.fetchedChannelIds, []);

  const missingThread = createRelayHarness({ thread: "null" });
  assert.equal(
    await relayUserPayloadToThread(missingThread.ctx, createTicketRow(), "User Reply", "本文", []),
    false,
  );

  const rejectedThread = createRelayHarness({ thread: "reject" });
  assert.equal(
    await relayUserPayloadToThread(rejectedThread.ctx, createTicketRow(), "User Reply", "本文", []),
    false,
  );

  const nonTextThread = createRelayHarness({ thread: "nonText" });
  assert.equal(
    await relayUserPayloadToThread(nonTextThread.ctx, createTicketRow(), "User Reply", "本文", []),
    false,
  );
});

// 現状の固定であり望ましい動作ではない。確実な送信を入れるときに変える。
test("relayUserPayloadToThread still returns true when sending attachments fails after the main message succeeds", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(Buffer.from("file-data"), { status: 200 }));

  let sendAttempts = 0;
  const harness = createRelayHarness({
    sendImpl: async (_payload, callIndex) => {
      sendAttempts += 1;
      if (callIndex === 1) {
        throw new Error("attachment send failed");
      }
    },
  });
  const attach: AttachmentMeta[] = [
    {
      id: "att-1",
      name: "proof.txt",
      url: "https://cdn.discordapp.com/attachments/1/2/proof.txt",
      content_type: "text/plain",
      size: 9,
    },
  ];

  const relayed = await relayUserPayloadToThread(
    harness.ctx,
    createTicketRow(),
    "User Reply Attachment",
    "添付付きの返信",
    attach,
  );

  assert.equal(relayed, true);
  assert.equal(sendAttempts, 2);
  assert.equal(harness.sentPayloads.length, 1);
  assert.ok(JSON.stringify(harness.sentPayloads[0]).includes("添付付きの返信"));
});
