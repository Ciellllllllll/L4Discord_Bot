import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttachmentBuilder } from "discord.js";
import type { Selectable } from "kysely";
import type { AppealsRow } from "../../core/db/types.js";
import type { AttachmentMeta } from "../../core/discordAttachments.js";
import {
  notifyAppealUserResult,
  relayUserPayloadToAppealHoldThread,
  sendAppealReviewMessage,
} from "./appealService.js";

const GUILD_ID = "guild-1";
const USER_ID = "user-1";
const HOLD_THREAD_ID = "hold-thread-1";

function asFake<T>(value: object): T {
  return value as never;
}

function createAppealRow(overrides: Partial<Selectable<AppealsRow>> = {}): Selectable<AppealsRow> {
  return {
    id: "appeal-1",
    code: "AP-TEST01",
    guild_id: GUILD_ID,
    user_id: USER_ID,
    punishment_type: "timeout",
    punishment_reason: "処罰理由",
    timeout_start: 1,
    timeout_end: 2,
    status: "hold",
    appeal_reason: "申請理由",
    detecter_incident_id: null,
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-01T00:00:00.000Z"),
    reviewer_id: null,
    review_note: null,
    review_message_id: null,
    hold_thread_id: HOLD_THREAD_ID,
    ...overrides,
  };
}

function createHoldRelayHarness(options: {
  guild?: "ok" | "null" | "reject";
  thread?: "ok" | "null" | "nonText" | "reject";
  sendImpl?: (payload: unknown, callIndex: number) => Promise<void>;
} = {}) {
  const sentPayloads: Array<{ content?: string; files?: AttachmentBuilder[]; allowedMentions?: unknown }> = [];
  const warns: string[] = [];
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

  const ctx = asFake<Parameters<typeof relayUserPayloadToAppealHoldThread>[0]>({
    log: {
      warn: (_meta: unknown, message: string) => {
        warns.push(message);
      },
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
                if (channelId !== HOLD_THREAD_ID) {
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

  return { ctx, sentPayloads, warns, fetchedGuildIds, fetchedChannelIds };
}

test("relayUserPayloadToAppealHoldThread delivers reply card to hold thread and returns true", async () => {
  const harness = createHoldRelayHarness();

  const relayed = await relayUserPayloadToAppealHoldThread(
    harness.ctx,
    createAppealRow(),
    "User Reply",
    "保留スレッドへの追加説明",
    [],
  );

  assert.equal(relayed, true);
  assert.deepEqual(harness.fetchedGuildIds, [GUILD_ID]);
  assert.deepEqual(harness.fetchedChannelIds, [HOLD_THREAD_ID]);
  assert.equal(harness.sentPayloads.length, 1);

  assert.deepEqual(harness.sentPayloads[0]?.allowedMentions, { parse: [] });
  const serialized = JSON.stringify(harness.sentPayloads[0]);
  assert.ok(serialized.includes("User Reply"));
  assert.ok(serialized.includes("保留スレッドへの追加説明"));
});

test("relayUserPayloadToAppealHoldThread forwards downloaded attachment file name and content", async (t) => {
  const attachmentUrl = "https://cdn.discordapp.com/attachments/1/2/evidence.txt";
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.equal(String(url), attachmentUrl);
    return new Response(Buffer.from("appeal-proof"), { status: 200 });
  });

  const harness = createHoldRelayHarness();
  const attach: AttachmentMeta[] = [
    {
      id: "att-1",
      name: "evidence.txt",
      url: attachmentUrl,
      content_type: "text/plain",
      size: 12,
    },
  ];

  const relayed = await relayUserPayloadToAppealHoldThread(
    harness.ctx,
    createAppealRow(),
    "User Reply Attachment",
    "証拠ファイル付き",
    attach,
  );

  assert.equal(relayed, true);
  assert.equal(harness.sentPayloads.length, 2);
  const files = harness.sentPayloads[1]?.files;
  assert.ok(Array.isArray(files));
  assert.equal(files.length, 1);
  assert.equal(files[0]?.name, "evidence.txt");
  assert.equal(Buffer.isBuffer(files[0]?.attachment), true);
  assert.equal((files[0]?.attachment as Buffer).toString("utf8"), "appeal-proof");
});

test("relayUserPayloadToAppealHoldThread notifies the hold thread when attachment download fails", async (t) => {
  const failedUrl = "https://cdn.discordapp.com/attachments/1/2/missing.jpg";
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.equal(String(url), failedUrl);
    return new Response("server error", { status: 500 });
  });

  const harness = createHoldRelayHarness();
  const attach: AttachmentMeta[] = [
    {
      id: "att-2",
      name: "missing.jpg",
      url: failedUrl,
      content_type: "image/jpeg",
      size: 200,
    },
  ];

  const relayed = await relayUserPayloadToAppealHoldThread(
    harness.ctx,
    createAppealRow(),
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

test("relayUserPayloadToAppealHoldThread returns false when hold thread is missing, unavailable, or send fails", async () => {
  const noThreadId = createHoldRelayHarness();
  assert.equal(
    await relayUserPayloadToAppealHoldThread(
      noThreadId.ctx,
      createAppealRow({ hold_thread_id: null }),
      "User Reply",
      "本文",
      [],
    ),
    false,
  );
  assert.deepEqual(noThreadId.fetchedGuildIds, []);

  const noGuild = createHoldRelayHarness({ guild: "reject" });
  assert.equal(
    await relayUserPayloadToAppealHoldThread(noGuild.ctx, createAppealRow(), "User Reply", "本文", []),
    false,
  );

  const rejectedThread = createHoldRelayHarness({ thread: "reject" });
  assert.equal(
    await relayUserPayloadToAppealHoldThread(rejectedThread.ctx, createAppealRow(), "User Reply", "本文", []),
    false,
  );

  const nonTextThread = createHoldRelayHarness({ thread: "nonText" });
  assert.equal(
    await relayUserPayloadToAppealHoldThread(nonTextThread.ctx, createAppealRow(), "User Reply", "本文", []),
    false,
  );

  const sendFailed = createHoldRelayHarness({
    sendImpl: async () => {
      throw new Error("send failed");
    },
  });
  assert.equal(
    await relayUserPayloadToAppealHoldThread(sendFailed.ctx, createAppealRow(), "User Reply", "本文", []),
    false,
  );
  assert.equal(sendFailed.warns.length, 1);
  assert.ok(sendFailed.warns[0]?.includes("appeal hold relay failed"));
});

// 現状の固定であり望ましい動作ではない。確実な送信を入れるときに変える。
test("relayUserPayloadToAppealHoldThread still returns true when sending attachments fails after the main message succeeds", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(Buffer.from("proof"), { status: 200 }));

  let sendAttempts = 0;
  const harness = createHoldRelayHarness({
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
      name: "evidence.txt",
      url: "https://cdn.discordapp.com/attachments/1/2/evidence.txt",
      content_type: "text/plain",
      size: 5,
    },
  ];

  const relayed = await relayUserPayloadToAppealHoldThread(
    harness.ctx,
    createAppealRow(),
    "User Reply Attachment",
    "添付付きの異議補足",
    attach,
  );

  assert.equal(relayed, true);
  assert.equal(sendAttempts, 2);
  assert.equal(harness.sentPayloads.length, 1);
  assert.ok(JSON.stringify(harness.sentPayloads[0]).includes("添付付きの異議補足"));
});

test("sendAppealReviewMessage returns null and logs warning when review destination is not configured or unavailable", async () => {
  const requester = { tag: "user#0001", displayName: "User", userId: USER_ID, guildId: GUILD_ID };

  const unconfiguredWarns: string[] = [];
  const unconfigured = await sendAppealReviewMessage(
    asFake<Parameters<typeof sendAppealReviewMessage>[0]>({
      config: { APPEAL_REVIEW_CHANNEL_ID: "", MOD_LOG_CHANNEL_ID: "", LOGGER_CHANNEL_ID: "" },
      log: { warn: (_meta: unknown, msg: string) => unconfiguredWarns.push(msg) },
      client: { channels: { cache: new Map(), fetch: async () => null } },
    }),
    createAppealRow(),
    requester,
  );
  assert.equal(unconfigured, null);
  assert.equal(unconfiguredWarns.length, 1);

  const missingChannelWarns: string[] = [];
  const missingChannel = await sendAppealReviewMessage(
    asFake<Parameters<typeof sendAppealReviewMessage>[0]>({
      config: { APPEAL_REVIEW_CHANNEL_ID: "999999999999999999" },
      log: { warn: (_meta: unknown, msg: string) => missingChannelWarns.push(msg) },
      client: {
        channels: {
          cache: new Map(),
          fetch: async (id: string) => {
            assert.equal(id, "999999999999999999");
            return null;
          },
        },
      },
    }),
    createAppealRow(),
    requester,
  );
  assert.equal(missingChannel, null);
  assert.equal(missingChannelWarns.length, 1);
});

test("notifyAppealUserResult sends result DM to appeal.user_id and tolerates lookup or DM failures", async () => {
  const fetchedUserIds: string[] = [];
  const dmPayloads: unknown[] = [];
  const successCtx = asFake<Parameters<typeof notifyAppealUserResult>[0]>({
    client: {
      users: {
        fetch: async (userId: string) => {
          fetchedUserIds.push(userId);
          if (userId !== USER_ID) {
            throw new Error(`unexpected userId: ${userId}`);
          }
          return {
            send: async (payload: unknown) => {
              dmPayloads.push(payload);
            },
          };
        },
      },
    },
  });

  await notifyAppealUserResult(successCtx, createAppealRow(), "approved", "処罰を解除しました");
  assert.deepEqual(fetchedUserIds, [USER_ID]);
  assert.equal(dmPayloads.length, 1);
  const serializedDm = JSON.stringify(dmPayloads[0]);
  assert.ok(serializedDm.includes("AP-TEST01"));
  assert.ok(serializedDm.includes("approved"));
  assert.ok(serializedDm.includes("処罰を解除しました"));

  const fetchFailedCtx = asFake<Parameters<typeof notifyAppealUserResult>[0]>({
    client: {
      users: {
        fetch: async () => {
          throw new Error("unknown user");
        },
      },
    },
  });
  await assert.doesNotReject(() =>
    notifyAppealUserResult(fetchFailedCtx, createAppealRow(), "rejected", "却下理由"),
  );

  let dmAttempted = false;
  const dmFailedCtx = asFake<Parameters<typeof notifyAppealUserResult>[0]>({
    client: {
      users: {
        fetch: async (userId: string) => {
          if (userId !== USER_ID) {
            throw new Error(`unexpected userId: ${userId}`);
          }
          return {
            send: async () => {
              dmAttempted = true;
              throw new Error("Cannot send messages to this user");
            },
          };
        },
      },
    },
  });
  await assert.doesNotReject(() =>
    notifyAppealUserResult(dmFailedCtx, createAppealRow(), "approved", "承認理由"),
  );
  assert.equal(dmAttempted, true);
});
