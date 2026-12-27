import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { DiscordAPIError, type ButtonInteraction, type ModalSubmitInteraction } from "discord.js";
import pino from "pino";
import { TtlStore } from "../../core/ttlStore.js";
import {
  MESSAGE_LOG_DETAIL_PREFIX,
  MESSAGE_LOG_LIST_PREFIX,
  MESSAGE_LOG_MODAL_PREFIX,
} from "./messageLogRenderer.js";
import {
  routeMessageLogButton,
  routeMessageLogModal,
  type MessageLogsViewDeps,
} from "./messageLogsView.js";

async function createTestSession(
  ctx: MessageLogsViewDeps,
  keyword: string,
): Promise<string> {
  let replyPayload: unknown = null;
  const modalInteraction = {
    customId: `${MESSAGE_LOG_MODAL_PREFIX}new`,
    guildId: "123456789012345678",
    user: { id: "223456789012345678" },
    member: {
      roles: { cache: new Map([["admin-role", {}]]) },
      permissions: { has: () => true },
    },
    fields: {
      getTextInputValue: (fieldId: string) => (fieldId === "ml_keyword" ? keyword : ""),
    },
    reply: async (payload: unknown) => {
      replyPayload = payload;
    },
  } as unknown as ModalSubmitInteraction;

  const handled = await routeMessageLogModal(modalInteraction, ctx);
  assert.equal(handled, true);
  const serialized = JSON.stringify(replyPayload);
  const match = serialized.match(/ml:list:([^:"]+):/);
  assert.ok(match?.[1], "expected session id in list payload");
  return match[1];
}

test("routeMessageLogButton does not sweep sessions for unrelated button customIds", async () => {
  const originalSweep = TtlStore.prototype.sweep;
  let sweepCount = 0;
  TtlStore.prototype.sweep = function patchedSweep(this: TtlStore<unknown>): void {
    sweepCount += 1;
    originalSweep.call(this);
  };
  try {
    // 無関係なボタンではセッションの全件掃除を呼ばない。
    const unrelated = { customId: "other:feature:button" } as unknown as ButtonInteraction;
    assert.equal(await routeMessageLogButton(unrelated, {} as never), false);
    assert.equal(sweepCount, 0);

    // メッセージログ用の customId に一致した後なら掃除を呼ぶ。
    const malformedList = { customId: `${MESSAGE_LOG_LIST_PREFIX}short` } as unknown as ButtonInteraction;
    assert.equal(await routeMessageLogButton(malformedList, {} as never), false);
    assert.equal(sweepCount, 1);
  } finally {
    TtlStore.prototype.sweep = originalSweep;
  }
});

test("routeMessageLogButton logs warning via pino without leaking DB detail or DiscordAPIError requestBody", async () => {
  const secretKeyword = "秘密の検索キーワード";
  const secretContent = "秘密のメッセージ本文";
  const logChunks: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      logChunks.push(String(chunk));
      callback();
    },
  });
  const captureLog = pino({ level: "warn" }, logStream);
  let shouldFailExport = false;

  const ctx = {
    config: {
      GUILD_ID: "123456789012345678",
      ADMIN_ROLE_ID: "admin-role",
    },
    client: {
      user: { id: "999999999999999999" },
    },
    log: captureLog,
    messageLogPgPool: {
      query: async (sql: string) => {
        if (shouldFailExport) {
          throw Object.assign(new Error("export db error"), {
            name: "DatabaseError",
            code: "57014",
            detail: `Failing query for (${secretKeyword})`,
          });
        }
        if (sql.includes("COUNT(*)")) {
          return { rows: [{ cnt: "0" }] };
        }
        if (sql.includes("WHERE guild_id = $1 AND id = $2")) {
          return {
            rows: [
              {
                id: 42,
                log_type: "normal",
                guild_id: "123456789012345678",
                channel_id: "323456789012345678",
                user_id: "423456789012345678",
                user_name: "author#1",
                content: secretContent,
                attachments: "[]",
                attachments_json: "[]",
                time: "2026-07-11T00:00:00.000Z",
                message_id: "523456789012345678",
                author_id: "423456789012345678",
                author_tag: "author#1",
                author_display_name: "表示名",
                created_at: "2026-07-11T00:00:00.000Z",
                embeds_json: "[]",
                reply_ref_json: null,
                attachment_count: 0,
              },
            ],
          };
        }
        return { rows: [] };
      },
    },
    messageAttachmentPgPool: undefined,
  } as unknown as MessageLogsViewDeps;

  const sessionId = await createTestSession(ctx, secretKeyword);
  const member = {
    roles: { cache: new Map([["admin-role", {}]]) },
    permissions: { has: () => true },
  };
  const makeDiscordError = (message: string) =>
    new DiscordAPIError(
      { message, code: 50035 },
      50035,
      400,
      "POST",
      "https://discord.com/api/v10/interactions/1/token/callback",
      { body: { content: secretContent } },
    );

  // エクスポート失敗時に警告ログへ原因と ID のみを残し、DB detail の検索語は出さない。
  shouldFailExport = true;
  const editReplies: unknown[] = [];
  const exportButton = {
    customId: `${MESSAGE_LOG_LIST_PREFIX}${sessionId}:export`,
    guildId: "123456789012345678",
    user: { id: "223456789012345678" },
    member,
    deferReply: async () => undefined,
    editReply: async (payload: unknown) => {
      editReplies.push(payload);
    },
  } as unknown as ButtonInteraction;
  assert.equal(await routeMessageLogButton(exportButton, ctx), true);
  assert.deepEqual(editReplies, [{ content: "ログのエクスポートに失敗しました。" }]);

  // 一覧更新失敗時に警告ログへ原因と ID のみを残し、requestBody の本文は出さない。
  shouldFailExport = false;
  const listUpdateReplies: unknown[] = [];
  const refreshButton = {
    customId: `${MESSAGE_LOG_LIST_PREFIX}${sessionId}:refresh`,
    guildId: "123456789012345678",
    user: { id: "223456789012345678" },
    member,
    update: async () => {
      throw makeDiscordError("list update failed");
    },
    reply: async (payload: unknown) => {
      listUpdateReplies.push(payload);
    },
  } as unknown as ButtonInteraction;
  assert.equal(await routeMessageLogButton(refreshButton, ctx), true);
  assert.equal(listUpdateReplies.length, 1);
  assert.equal((listUpdateReplies[0] as { content: string }).content, "検索UIの更新に失敗しました。");

  // 詳細表示失敗時に警告ログへ原因と ID のみを残し、requestBody の本文は出さない。
  const detailReplies: unknown[] = [];
  const detailButton = {
    customId: `${MESSAGE_LOG_DETAIL_PREFIX}${sessionId}:42:0:0:open`,
    guildId: "123456789012345678",
    user: { id: "223456789012345678" },
    member,
    update: async () => {
      throw makeDiscordError("detail update failed");
    },
    reply: async (payload: unknown) => {
      detailReplies.push(payload);
    },
  } as unknown as ButtonInteraction;
  assert.equal(await routeMessageLogButton(detailButton, ctx), true);
  assert.equal(detailReplies.length, 1);
  assert.equal((detailReplies[0] as { content: string }).content, "詳細の表示に失敗しました。");

  const rawOutput = logChunks.join("");
  assert.ok(rawOutput.includes("message log export failed"));
  assert.ok(rawOutput.includes("57014"));
  assert.ok(rawOutput.includes("message log list update failed"));
  assert.ok(rawOutput.includes("message log detail render failed"));
  assert.ok(rawOutput.includes("50035"));
  assert.ok(rawOutput.includes(sessionId));
  assert.ok(!rawOutput.includes(secretKeyword));
  assert.ok(!rawOutput.includes(secretContent));
});
