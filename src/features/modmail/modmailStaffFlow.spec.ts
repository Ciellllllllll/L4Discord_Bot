import assert from "node:assert/strict";
import { test } from "node:test";
import { DiscordAPIError, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { createPinoCaptureLogger } from "../../test/pinoCapture.js";
import { MM_IDS } from "./modmailIds.js";
import { type ModmailReplyRow, REPLY_STATUS } from "./modmailRepliesDb.js";
import { approveModmailReply, closeModmailTicketFull, rejectModmailReply, routeModmailGuildThreadMessage } from "./modmailStaffFlow.js";

const REPLY_ID = "11111111-1111-4111-8111-111111111111";
const TICKET_ID = "22222222-2222-4222-8222-222222222222";
const APPEAL_ID = "33333333-3333-4333-8333-333333333333";
const STAFF_ID = "staff-1";
const USER_ID = "user-1";
const CONFIRM_MESSAGE_ID = "confirm-msg-1";

type RecordedUpdate = {
  table: string;
  patch: Record<string, unknown>;
  filters: Array<[string, string, unknown]>;
};

type RecordedEvent = {
  eventType: string;
  payload: Record<string, unknown>;
};

type ApprovalHarnessOptions = {
  mode: "appeal" | "ticket";
  updateResults?: bigint[];
  dmError?: Error;
};

// approveModmailReply の DB 更新・イベント記録・DM 送信・確認メッセージ編集を検証するテスト環境を組む。
function createApprovalHarness(options: ApprovalHarnessOptions) {
  const isAppeal = options.mode === "appeal";
  const targetId = isAppeal ? APPEAL_ID : TICKET_ID;
  const replyRow: ModmailReplyRow = {
    id: REPLY_ID,
    ticket_id: targetId,
    appeal_id: isAppeal ? APPEAL_ID : null,
    guild_id: "guild-1",
    user_id: USER_ID,
    thread_id: "thread-1",
    status: REPLY_STATUS.PENDING,
    source_message_id: "source-msg-1",
    confirm_message_id: CONFIRM_MESSAGE_ID,
    author_staff_id: "author-staff-1",
    approver_staff_id: null,
    content: "!reply 回答本文",
    fixed_reply_body: "回答本文",
    attachment_metadata: "[]",
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-01T00:00:00.000Z"),
    approved_at: null,
    rejected_at: null,
    sent_at: null,
    failed_at: null,
    cancelled_at: null,
    cancel_reason: null,
    failure_reason: null,
    close_reason: null,
  };

  const updates: RecordedUpdate[] = [];
  const events: RecordedEvent[] = [];
  const fetchedUserIds: string[] = [];
  const sentDmPayloads: unknown[] = [];
  const confirmEdits: Array<{ content: string; components: unknown[] }> = [];
  const updateQueue = [...(options.updateResults ?? [1n, 1n])];

  const ticketDb = {
    selectFrom: (table: string) => {
      const query = {
        selectAll: () => query,
        where: () => query,
        executeTakeFirst: async () => {
          if (table === "modmail_replies") {
            return replyRow;
          }
          if (isAppeal && table === "appeals") {
            return {
              id: APPEAL_ID,
              guild_id: "guild-1",
              user_id: USER_ID,
              status: "hold",
              hold_thread_id: "thread-1",
            };
          }
          if (!isAppeal && table === "modmail_threads") {
            return {
              id: TICKET_ID,
              guild_id: "guild-1",
              user_id: USER_ID,
              channel_id: "parent-1",
              thread_id: "thread-1",
              status: "open",
              data: {},
              created_at: new Date("2026-01-01T00:00:00.000Z"),
            };
          }
          return undefined;
        },
      };
      return query;
    },
    updateTable: (table: string) => ({
      set: (patch: Record<string, unknown>) => {
        const filters: Array<[string, string, unknown]> = [];
        const query = {
          where: (column: string, operator: string, value: unknown) => {
            filters.push([column, operator, value]);
            return query;
          },
          executeTakeFirst: async () => {
            updates.push({ table, patch, filters });
            const numUpdatedRows = updateQueue.shift() ?? 1n;
            return { numUpdatedRows };
          },
        };
        return query;
      },
    }),
    insertInto: (table: string) => ({
      values: (value: Record<string, unknown>) => ({
        execute: async () => {
          if (table === "modmail_events") {
            events.push({
              eventType: String(value.event_type),
              payload: JSON.parse(String(value.payload)) as Record<string, unknown>,
            });
          }
          return [];
        },
      }),
    }),
  };

  const ctx = {
    ticketDb,
    log: { warn: () => undefined },
    client: {
      users: {
        fetch: async (userId: string) => {
          fetchedUserIds.push(userId);
          return {
            send: async (payload: unknown) => {
              if (options.dmError) {
                throw options.dmError;
              }
              sentDmPayloads.push(payload);
            },
          };
        },
      },
    },
  };

  const confirmMessage = {
    id: CONFIRM_MESSAGE_ID,
    edit: async (payload: { content: string; components: unknown[] }) => {
      confirmEdits.push(payload);
    },
  };

  return {
    ctx,
    confirmMessage,
    targetId,
    updates,
    events,
    fetchedUserIds,
    sentDmPayloads,
    confirmEdits,
  };
}

for (const mode of ["appeal", "ticket"] as const) {
  test(`approveModmailReply (${mode}): approves, sends DM, updates confirm message, and logs events`, async () => {
    const harness = createApprovalHarness({ mode });
    const expectedTargetPayload =
      mode === "appeal" ? { appeal_id: APPEAL_ID } : { ticket_id: TICKET_ID };

    const result = await approveModmailReply(
      harness.ctx as never,
      REPLY_ID,
      STAFF_ID,
      harness.confirmMessage as never,
    );

    // 戻り値と DB の状態遷移（Pending -> Sending -> ApprovedSent）を確認する。
    assert.deepEqual(result, { ok: true, message: "送信しました。" });
    assert.equal(harness.updates.length, 2);
    assert.equal(harness.updates[0]?.table, "modmail_replies");
    assert.equal(harness.updates[0]?.patch.status, REPLY_STATUS.SENDING);
    assert.equal(harness.updates[0]?.patch.approver_staff_id, STAFF_ID);
    assert.ok(harness.updates[0]?.patch.approved_at);
    assert.equal(harness.updates[0]?.patch.sent_at, undefined);
    assert.deepEqual(harness.updates[0]?.filters, [
      ["id", "=", REPLY_ID],
      ["status", "=", REPLY_STATUS.PENDING],
    ]);
    assert.equal(harness.updates[1]?.patch.status, REPLY_STATUS.APPROVED_SENT);
    assert.ok(harness.updates[1]?.patch.sent_at);
    assert.deepEqual(harness.updates[1]?.filters, [
      ["id", "=", REPLY_ID],
      ["status", "=", REPLY_STATUS.SENDING],
    ]);

    // DM 送信先・本文・返信ボタンの対象 ID を確認する。
    assert.deepEqual(harness.fetchedUserIds, [USER_ID]);
    assert.equal(harness.sentDmPayloads.length, 1);
    const serializedDm = JSON.stringify(harness.sentDmPayloads[0]);
    assert.ok(serializedDm.includes("お問い合わせ返信"));
    assert.ok(serializedDm.includes("回答本文"));
    assert.ok(serializedDm.includes(`${MM_IDS.USER_REPLY_PREFIX}${harness.targetId}.${USER_ID}.`));

    // 確認メッセージ編集とイベント記録（キー名を含む）を確認する。
    assert.deepEqual(harness.confirmEdits, [{ content: "送信済み", components: [] }]);
    assert.deepEqual(harness.events, [
      { eventType: "REPLY_APPROVED", payload: { reply_id: REPLY_ID, ...expectedTargetPayload } },
      { eventType: "REPLY_SENT", payload: { reply_id: REPLY_ID, ...expectedTargetPayload } },
    ]);
  });

  test(`approveModmailReply (${mode}): marks FAILED, edits confirm message, and logs failure when DM fails`, async () => {
    const dmError = new Error("Cannot send messages to this user");
    const harness = createApprovalHarness({ mode, dmError });
    const expectedTargetPayload =
      mode === "appeal" ? { appeal_id: APPEAL_ID } : { ticket_id: TICKET_ID };

    const result = await approveModmailReply(
      harness.ctx as never,
      REPLY_ID,
      STAFF_ID,
      harness.confirmMessage as never,
    );

    // 戻り値と 2 段階の DB 更新（Pending -> Sending -> Failed）を確認する。
    assert.deepEqual(result, { ok: false, message: "ユーザーへの DM 送信に失敗しました。" });
    assert.equal(harness.updates.length, 2);
    assert.equal(harness.updates[0]?.patch.status, REPLY_STATUS.SENDING);
    assert.deepEqual(harness.updates[0]?.filters, [
      ["id", "=", REPLY_ID],
      ["status", "=", REPLY_STATUS.PENDING],
    ]);
    assert.equal(harness.updates[1]?.patch.status, REPLY_STATUS.FAILED);
    assert.equal(harness.updates[1]?.patch.failure_reason, String(dmError));
    assert.deepEqual(harness.updates[1]?.filters, [
      ["id", "=", REPLY_ID],
      ["status", "=", REPLY_STATUS.SENDING],
    ]);

    // 確認メッセージの失敗表示とイベント記録を確認する。
    assert.deepEqual(harness.confirmEdits, [{ content: "送信失敗", components: [] }]);
    assert.deepEqual(harness.events, [
      { eventType: "REPLY_APPROVED", payload: { reply_id: REPLY_ID, ...expectedTargetPayload } },
      { eventType: "REPLY_SEND_FAILED", payload: { reply_id: REPLY_ID, err: String(dmError) } },
    ]);
  });

  test(`approveModmailReply (${mode}): returns already processed without DM or logs when update affects 0 rows`, async () => {
    const harness = createApprovalHarness({ mode, updateResults: [0n] });

    const result = await approveModmailReply(
      harness.ctx as never,
      REPLY_ID,
      STAFF_ID,
      harness.confirmMessage as never,
    );

    // 送信中への更新件数 0 のときは即時終了し、DM・確認メッセージ・イベントの副作用を起こさない。
    assert.deepEqual(result, { ok: false, message: "この返信予約は既に処理済みです。" });
    assert.equal(harness.updates.length, 1);
    assert.equal(harness.updates[0]?.patch.status, REPLY_STATUS.SENDING);
    assert.deepEqual(harness.fetchedUserIds, []);
    assert.deepEqual(harness.sentDmPayloads, []);
    assert.deepEqual(harness.confirmEdits, []);
    assert.deepEqual(harness.events, []);
  });
}

test("approveModmailReply: concurrent approvals send the DM only once", async () => {
  let currentStatus: string = REPLY_STATUS.PENDING;
  const updates: Array<{
    patch: Record<string, unknown>;
    filters: Array<[string, string, unknown]>;
  }> = [];
  let sentCount = 0;

  const replyRow: ModmailReplyRow = {
    id: REPLY_ID,
    ticket_id: TICKET_ID,
    appeal_id: null,
    guild_id: "guild-1",
    user_id: USER_ID,
    thread_id: "thread-1",
    status: REPLY_STATUS.PENDING,
    source_message_id: "source-msg-1",
    confirm_message_id: CONFIRM_MESSAGE_ID,
    author_staff_id: "author-staff-1",
    approver_staff_id: null,
    content: "!reply 回答本文",
    fixed_reply_body: "回答本文",
    attachment_metadata: "[]",
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-01T00:00:00.000Z"),
    approved_at: null,
    rejected_at: null,
    sent_at: null,
    failed_at: null,
    cancelled_at: null,
    cancel_reason: null,
    failure_reason: null,
    close_reason: null,
  };

  const ticketDb = {
    selectFrom: (table: string) => {
      const query = {
        selectAll: () => query,
        where: () => query,
        executeTakeFirst: async () => {
          if (table === "modmail_replies") {
            return { ...replyRow, status: currentStatus };
          }
          if (table === "modmail_threads") {
            return {
              id: TICKET_ID,
              guild_id: "guild-1",
              user_id: USER_ID,
              channel_id: "parent-1",
              thread_id: "thread-1",
              status: "open",
              data: {},
              created_at: new Date("2026-01-01T00:00:00.000Z"),
            };
          }
          return undefined;
        },
      };
      return query;
    },
    updateTable: (table: string) => ({
      set: (patch: Record<string, unknown>) => {
        const filters: Array<[string, string, unknown]> = [];
        const query = {
          where: (column: string, operator: string, value: unknown) => {
            filters.push([column, operator, value]);
            return query;
          },
          executeTakeFirst: async () => {
            if (table !== "modmail_replies") {
              return { numUpdatedRows: 0n };
            }
            const statusFilter = filters.find(([column]) => column === "status");
            if (!statusFilter || currentStatus !== statusFilter[2]) {
              return { numUpdatedRows: 0n };
            }
            currentStatus = String(patch.status);
            updates.push({ patch, filters });
            return { numUpdatedRows: 1n };
          },
        };
        return query;
      },
    }),
    insertInto: () => ({
      values: () => ({
        execute: async () => [],
      }),
    }),
  };

  const ctx = {
    ticketDb,
    log: { warn: () => undefined },
    client: {
      users: {
        fetch: async () => ({
          send: async () => {
            sentCount += 1;
          },
        }),
      },
      guilds: {
        fetch: async () => null,
      },
    },
  };

  const results = await Promise.all([
    approveModmailReply(ctx as never, REPLY_ID, "staff-1", null),
    approveModmailReply(ctx as never, REPLY_ID, "staff-2", null),
  ]);

  assert.equal(sentCount, 1);
  const succeeded = results.filter((result) => result.ok);
  const rejected = results.filter((result) => !result.ok);
  assert.equal(succeeded.length, 1);
  assert.equal(rejected.length, 1);
  assert.deepEqual(rejected[0], { ok: false, message: "この返信予約は既に処理済みです。" });
  assert.deepEqual(
    updates.map((update) => update.patch.status),
    [REPLY_STATUS.SENDING, REPLY_STATUS.APPROVED_SENT],
  );
  assert.equal(currentStatus, REPLY_STATUS.APPROVED_SENT);
});

test("routeModmailGuildThreadMessage logs confirm send failure via pino without leaking DiscordAPIError requestBody", async () => {
  const secretReply = "秘密のスタッフ確認本文";
  const capture = createPinoCaptureLogger();
  let storedReply: ModmailReplyRow | undefined;

  const ticketDb = {
    selectFrom: (table: string) => {
      const query = {
        selectAll: () => query,
        where: () => query,
        orderBy: () => query,
        executeTakeFirst: async () => {
          if (table === "modmail_threads") {
            return {
              id: TICKET_ID,
              guild_id: "guild-1",
              user_id: USER_ID,
              channel_id: "parent-1",
              thread_id: "thread-1",
              status: "open",
              data: {},
              created_at: new Date("2026-01-01T00:00:00.000Z"),
            };
          }
          if (table === "modmail_replies") {
            return storedReply;
          }
          return undefined;
        },
      };
      return query;
    },
    insertInto: (table: string) => ({
      values: (row: ModmailReplyRow) => ({
        execute: async () => {
          if (table === "modmail_replies") {
            storedReply = row;
          }
          return [];
        },
      }),
    }),
    updateTable: () => ({
      set: () => ({
        where: () => ({
          where: () => ({
            executeTakeFirst: async () => ({ numUpdatedRows: 1n }),
          }),
        }),
      }),
    }),
  };

  const discordError = new DiscordAPIError(
    { message: "Invalid Form Body", code: 50035 },
    50035,
    400,
    "POST",
    "https://discord.com/api/v10/channels/thread-1/messages",
    { body: { content: secretReply } },
  );

  const replies: unknown[] = [];
  const message = {
    id: "source-msg-1",
    content: `!reply ${secretReply}`,
    author: { id: STAFF_ID, bot: false },
    guild: { id: "guild-1" },
    member: {
      roles: { cache: new Map() },
      permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]),
    },
    attachments: new Map(),
    channel: {
      id: "thread-1",
      isThread: () => true,
      send: async () => {
        throw discordError;
      },
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };

  const ctx = {
    config: { ADMIN_ROLE_ID: "" },
    ticketDb,
    log: capture.log,
  };

  const handled = await routeModmailGuildThreadMessage(message as never, ctx as never);
  assert.equal(handled, true);
  assert.equal(replies.length, 1);

  const rawOutput = capture.output();
  assert.ok(rawOutput.includes("modmail confirm message failed"));
  assert.ok(rawOutput.includes("50035"));
  assert.ok(!rawOutput.includes(secretReply));
});

function asModmailFake<T>(value: object): T {
  return value as never;
}

function createCloseTicketHarness(options: {
  ticketStatus?: "open" | "closed" | "missing";
  pendingReplies?: ModmailReplyRow[];
  threadActionsFail?: boolean;
  dmFails?: boolean;
} = {}) {
  let ticketStatus = options.ticketStatus ?? "open";
  const updates: RecordedUpdate[] = [];
  const events: RecordedEvent[] = [];
  const threadCalls: string[] = [];
  const fetchedUserIds: string[] = [];
  const dmPayloads: unknown[] = [];
  const confirmEdits: Array<{ content: string; components: unknown[] }> = [];

  const ticketDb = {
    selectFrom: (table: string) => {
      const query = {
        selectAll: () => query,
        where: () => query,
        orderBy: () => query,
        executeTakeFirst: async () => {
          if (table === "modmail_threads") {
            if (ticketStatus === "missing") {
              return undefined;
            }
            return {
              id: TICKET_ID,
              guild_id: "guild-1",
              user_id: USER_ID,
              channel_id: "parent-1",
              thread_id: "thread-1",
              status: ticketStatus,
              data: {},
              created_at: new Date("2026-01-01T00:00:00.000Z"),
            };
          }
          return undefined;
        },
        execute: async () => {
          if (table === "modmail_replies") {
            return options.pendingReplies ?? [];
          }
          return [];
        },
      };
      return query;
    },
    updateTable: (table: string) => ({
      set: (patch: Record<string, unknown>) => {
        const filters: Array<[string, string, unknown]> = [];
        const query = {
          where: (column: string, operator: string, value: unknown) => {
            filters.push([column, operator, value]);
            return query;
          },
          executeTakeFirst: async () => {
            updates.push({ table, patch, filters });
            if (table === "modmail_threads") {
              ticketStatus = "closed";
            }
            return { numUpdatedRows: 1n };
          },
        };
        return query;
      },
    }),
    insertInto: (table: string) => ({
      values: (value: Record<string, unknown>) => ({
        execute: async () => {
          if (table === "modmail_events") {
            events.push({
              eventType: String(value.event_type),
              payload: JSON.parse(String(value.payload)) as Record<string, unknown>,
            });
          }
          return [];
        },
      }),
    }),
  };

  const threadChannel = {
    isThread: () => true,
    isTextBased: () => true,
    setName: async (name: string) => {
      threadCalls.push(`setName:${name}`);
      if (options.threadActionsFail) {
        throw new Error("setName failed");
      }
    },
    setLocked: async (locked: boolean) => {
      threadCalls.push(`setLocked:${locked}`);
      if (options.threadActionsFail) {
        throw new Error("setLocked failed");
      }
    },
    setArchived: async (archived: boolean) => {
      threadCalls.push(`setArchived:${archived}`);
      if (options.threadActionsFail) {
        throw new Error("setArchived failed");
      }
    },
    messages: {
      fetch: async (messageId: string) => {
        if (messageId !== CONFIRM_MESSAGE_ID) {
          throw new Error(`unexpected confirm message id: ${messageId}`);
        }
        return {
          edit: async (payload: { content: string; components: unknown[] }) => {
            confirmEdits.push(payload);
          },
        };
      },
    },
  };

  const ctx = asModmailFake<Parameters<typeof closeModmailTicketFull>[0]>({
    ticketDb,
    log: { warn: () => undefined },
    client: {
      guilds: {
        fetch: async (guildId: string) => {
          if (guildId !== "guild-1") {
            throw new Error(`unexpected guildId: ${guildId}`);
          }
          return {
            channels: {
              fetch: async (channelId: string) => {
                if (channelId !== "thread-1") {
                  throw new Error(`unexpected channelId: ${channelId}`);
                }
                return threadChannel;
              },
            },
          };
        },
      },
      users: {
        fetch: async (userId: string) => {
          fetchedUserIds.push(userId);
          if (userId !== USER_ID) {
            throw new Error(`unexpected userId: ${userId}`);
          }
          return {
            send: async (payload: unknown) => {
              if (options.dmFails) {
                throw new Error("dm failed");
              }
              dmPayloads.push(payload);
            },
          };
        },
      },
    },
  });

  return { ctx, updates, events, threadCalls, fetchedUserIds, dmPayloads, confirmEdits };
}

test("closeModmailTicketFull closes ticket, cancels pending replies, archives thread, and notifies user", async () => {
  const pendingReply: ModmailReplyRow = {
    id: REPLY_ID,
    ticket_id: TICKET_ID,
    appeal_id: null,
    guild_id: "guild-1",
    user_id: USER_ID,
    thread_id: "thread-1",
    status: REPLY_STATUS.PENDING,
    source_message_id: "source-msg-1",
    confirm_message_id: CONFIRM_MESSAGE_ID,
    author_staff_id: "author-staff-1",
    approver_staff_id: null,
    content: "!reply 保留中",
    fixed_reply_body: "保留中",
    attachment_metadata: "[]",
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-01T00:00:00.000Z"),
    approved_at: null,
    rejected_at: null,
    sent_at: null,
    failed_at: null,
    cancelled_at: null,
    cancel_reason: null,
    failure_reason: null,
    close_reason: null,
  };
  const harness = createCloseTicketHarness({ pendingReplies: [pendingReply] });

  const result = await closeModmailTicketFull(harness.ctx, {
    ticketId: TICKET_ID,
    guildId: "guild-1",
    threadId: "thread-1",
    closerId: STAFF_ID,
    reason: "解決済み",
  });

  assert.equal(result.ok, true);
  assert.match(result.message, /クローズしました/);
  assert.equal(harness.updates[0]?.table, "modmail_threads");
  assert.equal(harness.updates[0]?.patch.status, "closed");
  assert.equal(harness.updates[1]?.table, "modmail_replies");
  assert.equal(harness.updates[1]?.patch.status, REPLY_STATUS.CANCELLED_TICKET_CLOSE);
  assert.deepEqual(harness.confirmEdits, [{ content: "チケットクローズのためキャンセルされました。", components: [] }]);
  assert.deepEqual(harness.threadCalls, [
    "setName:お問い合わせ-22222222_対応完了",
    "setLocked:true",
    "setArchived:true",
  ]);
  assert.deepEqual(harness.fetchedUserIds, [USER_ID]);
  assert.equal(harness.dmPayloads.length, 1);
  assert.ok(JSON.stringify(harness.dmPayloads[0]).includes("相談が終了しました。"));
  assert.ok(harness.events.some((event) => event.eventType === "TICKET_CLOSED"));
});

test("closeModmailTicketFull returns failure without Discord side effects when ticket is already closed", async () => {
  const harness = createCloseTicketHarness({ ticketStatus: "closed" });

  const result = await closeModmailTicketFull(harness.ctx, {
    ticketId: TICKET_ID,
    guildId: "guild-1",
    threadId: "thread-1",
    closerId: STAFF_ID,
    reason: "重複終了",
  });

  assert.deepEqual(result, { ok: false, message: "このチケットは既にクローズ済みか、無効です。" });
  assert.equal(harness.updates.length, 0);
  assert.equal(harness.threadCalls.length, 0);
  assert.deepEqual(harness.fetchedUserIds, []);
  assert.equal(harness.dmPayloads.length, 0);
});

test("closeModmailTicketFull still succeeds when thread close operations and user DM fail", async () => {
  const harness = createCloseTicketHarness({ threadActionsFail: true, dmFails: true });

  const result = await closeModmailTicketFull(harness.ctx, {
    ticketId: TICKET_ID,
    guildId: "guild-1",
    threadId: "thread-1",
    closerId: STAFF_ID,
    reason: "Discord失敗あり",
  });

  assert.equal(result.ok, true);
  assert.equal(harness.updates[0]?.table, "modmail_threads");
  assert.equal(harness.updates[0]?.patch.status, "closed");
  assert.equal(harness.threadCalls.length, 3);
  assert.deepEqual(harness.fetchedUserIds, [USER_ID]);
  assert.equal(harness.dmPayloads.length, 0);
});

test("routeModmailGuildThreadMessage rejects !reply from a non-staff user without inserting a reply", async () => {
  let insertCalled = false;
  const replies: Array<{ content?: string }> = [];

  const ticketDb = {
    selectFrom: (table: string) => {
      const query = {
        selectAll: () => query,
        where: () => query,
        orderBy: () => query,
        executeTakeFirst: async () => {
          if (table === "modmail_threads") {
            return {
              id: TICKET_ID,
              guild_id: "guild-1",
              user_id: USER_ID,
              channel_id: "parent-1",
              thread_id: "thread-1",
              status: "open",
              data: {},
              created_at: new Date("2026-01-01T00:00:00.000Z"),
            };
          }
          return undefined;
        },
      };
      return query;
    },
    insertInto: () => ({
      values: () => ({
        execute: async () => {
          insertCalled = true;
          return [];
        },
      }),
    }),
  };

  const message = asModmailFake<Parameters<typeof routeModmailGuildThreadMessage>[0]>({
    id: "source-msg-2",
    content: "!reply 権限なしの返信",
    author: { id: "regular-user", bot: false },
    guild: { id: "guild-1" },
    member: {
      guild: {},
      roles: { cache: new Map() },
      permissions: new PermissionsBitField(),
    },
    attachments: new Map(),
    channel: {
      id: "thread-1",
      isThread: () => true,
    },
    reply: async (payload: { content?: string }) => {
      replies.push(payload);
    },
  });

  const handled = await routeModmailGuildThreadMessage(
    message,
    asModmailFake<Parameters<typeof routeModmailGuildThreadMessage>[1]>({
      config: { ADMIN_ROLE_ID: "admin-role-1" },
      ticketDb,
      log: { warn: () => undefined },
    }),
  );

  assert.equal(handled, true);
  assert.deepEqual(replies, [{ content: "スタッフ権限がありません。" }]);
  assert.equal(insertCalled, false);
});

test("rejectModmailReply updates pending reply to REJECTED without DM and edits confirm message", async () => {
  const harness = createApprovalHarness({ mode: "ticket" });

  const result = await rejectModmailReply(
    asModmailFake<Parameters<typeof rejectModmailReply>[0]>(harness.ctx),
    REPLY_ID,
    STAFF_ID,
    asModmailFake<Parameters<typeof rejectModmailReply>[3]>(harness.confirmMessage),
  );

  assert.deepEqual(result, { ok: true, message: "却下しました。" });
  assert.equal(harness.updates.length, 1);
  assert.equal(harness.updates[0]?.table, "modmail_replies");
  assert.equal(harness.updates[0]?.patch.status, REPLY_STATUS.REJECTED);
  assert.equal(harness.updates[0]?.patch.approver_staff_id, STAFF_ID);
  assert.ok(harness.updates[0]?.patch.rejected_at);
  assert.deepEqual(harness.updates[0]?.filters, [
    ["id", "=", REPLY_ID],
    ["status", "=", REPLY_STATUS.PENDING],
  ]);
  assert.deepEqual(harness.fetchedUserIds, []);
  assert.deepEqual(harness.sentDmPayloads, []);
  assert.deepEqual(harness.confirmEdits, [{ content: "非承認のため送信しませんでした", components: [] }]);
  assert.deepEqual(harness.events, [{ eventType: "REPLY_REJECTED", payload: { reply_id: REPLY_ID } }]);
});

test("rejectModmailReply returns already processed without editing confirm message when update affects 0 rows", async () => {
  const harness = createApprovalHarness({ mode: "ticket", updateResults: [0n] });

  const result = await rejectModmailReply(
    asModmailFake<Parameters<typeof rejectModmailReply>[0]>(harness.ctx),
    REPLY_ID,
    STAFF_ID,
    asModmailFake<Parameters<typeof rejectModmailReply>[3]>(harness.confirmMessage),
  );

  assert.deepEqual(result, { ok: false, message: "この返信予約は既に処理済みです。" });
  assert.equal(harness.updates.length, 1);
  assert.deepEqual(harness.fetchedUserIds, []);
  assert.deepEqual(harness.sentDmPayloads, []);
  assert.deepEqual(harness.confirmEdits, []);
  assert.deepEqual(harness.events, []);
});
