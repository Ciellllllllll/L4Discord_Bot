import assert from "node:assert/strict";
import { test } from "node:test";
import { type ModmailReplyRow, REPLY_STATUS } from "./modmailRepliesDb.js";
import { restoreModmailUiState } from "./modmailRestore.js";

const REPLY_ID = "11111111-1111-4111-8111-111111111111";
const TICKET_ID = "22222222-2222-4222-8222-222222222222";
const INTERRUPTED_REASON = "送信中に停止したため、届いたか不明";

type RecordedUpdate = {
  patch: Record<string, unknown>;
  filters: Array<[string, string, unknown]>;
};

// 起動時に送信中のまま残った返信を回収する restoreModmailUiState のテスト環境を組む。
function createRestoreHarness(options: { confirmMessageAvailable?: boolean } = {}) {
  const confirmMessageAvailable = options.confirmMessageAvailable ?? true;
  let currentStatus: string = REPLY_STATUS.SENDING;
  const updates: RecordedUpdate[] = [];
  const confirmEdits: Array<{ content: string; components: unknown[] }> = [];
  let userFetchCalls = 0;

  const sendingRow: ModmailReplyRow = {
    id: REPLY_ID,
    ticket_id: TICKET_ID,
    appeal_id: null,
    guild_id: "guild-1",
    user_id: "user-1",
    thread_id: "thread-1",
    status: REPLY_STATUS.SENDING,
    source_message_id: "source-msg-1",
    confirm_message_id: "confirm-msg-1",
    author_staff_id: "author-staff-1",
    approver_staff_id: "staff-1",
    content: "!reply 回答本文",
    fixed_reply_body: "回答本文",
    attachment_metadata: "[]",
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-01T00:00:00.000Z"),
    approved_at: new Date("2026-01-01T00:00:01.000Z"),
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
      const filters: Array<[string, string, unknown]> = [];
      const query = {
        selectAll: () => query,
        where: (column: string, operator: string, value: unknown) => {
          filters.push([column, operator, value]);
          return query;
        },
        orderBy: () => query,
        execute: async () => {
          const wantsSending = filters.some(([, , value]) => value === REPLY_STATUS.SENDING);
          const isSendingRow = currentStatus === REPLY_STATUS.SENDING;
          if (table === "modmail_replies" && wantsSending && isSendingRow) {
            return [sendingRow];
          }
          return [];
        },
        executeTakeFirst: async () => undefined,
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

  const client = {
    users: {
      fetch: async () => {
        userFetchCalls += 1;
        throw new Error("unexpected DM send");
      },
    },
    guilds: {
      fetch: async () => {
        if (!confirmMessageAvailable) {
          return null;
        }
        return {
          channels: {
            fetch: async () => ({
              isTextBased: () => true,
              messages: {
                fetch: async () => ({
                  edit: async (payload: { content: string; components: unknown[] }) => {
                    confirmEdits.push(payload);
                  },
                }),
              },
            }),
          },
        };
      },
    },
  };

  return {
    ctx: { ticketDb, client },
    updates,
    confirmEdits,
    getUserFetchCalls: () => userFetchCalls,
  };
}

test("restoreModmailUiState: marks an interrupted Sending reply as Failed without resending", async () => {
  const harness = createRestoreHarness();

  await restoreModmailUiState(harness.ctx as never);

  // Sending から Failed へ更新し、理由と時刻を残す。
  assert.equal(harness.updates.length, 1);
  assert.equal(harness.updates[0]?.patch.status, REPLY_STATUS.FAILED);
  assert.equal(harness.updates[0]?.patch.failure_reason, INTERRUPTED_REASON);
  assert.ok(harness.updates[0]?.patch.failed_at);
  assert.deepEqual(harness.updates[0]?.filters, [
    ["id", "=", REPLY_ID],
    ["status", "=", REPLY_STATUS.SENDING],
  ]);

  // 確認メッセージに届いたか不明であることを表示し、DM は再送しない。
  assert.equal(harness.confirmEdits.length, 1);
  assert.ok(harness.confirmEdits[0]?.content.includes("送信中"));
  assert.ok(harness.confirmEdits[0]?.content.includes("不明"));
  assert.deepEqual(harness.confirmEdits[0]?.components, []);
  assert.equal(harness.getUserFetchCalls(), 0);

  // 回収済みの行は次の起動で再度更新しない。
  await restoreModmailUiState(harness.ctx as never);
  assert.equal(harness.updates.length, 1);
  assert.equal(harness.confirmEdits.length, 1);
});

test("restoreModmailUiState: still marks Sending as Failed without a confirm message", async () => {
  const harness = createRestoreHarness({ confirmMessageAvailable: false });

  await restoreModmailUiState(harness.ctx as never);

  assert.equal(harness.updates.length, 1);
  assert.equal(harness.updates[0]?.patch.status, REPLY_STATUS.FAILED);
  assert.equal(harness.confirmEdits.length, 0);
});
