import assert from "node:assert/strict";
import { test } from "node:test";
import { PermissionFlagsBits } from "discord.js";
import { MM_IDS } from "./modmailIds.js";
import { REPLY_STATUS } from "./modmailRepliesDb.js";
import { pendingModmailTicketContexts, replyAttachmentFired } from "./modmailSessions.js";
import { routeModmailStaffAndUserInteractions } from "./modmailStaffInteractions.js";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";
const REPLY_ID = "22222222-2222-4222-8222-222222222222";

function makeCtx(row?: unknown) {
  const query = {
    selectAll: () => query,
    where: () => query,
    executeTakeFirst: async () => row,
  };
  return { config: {}, log: { warn: () => undefined }, ticketDb: { selectFrom: () => query } };
}

// スレッド内のスタッフがボタンを押した操作を作り、画面表示・返信・メッセージ編集を記録する。
function makeButton(customId: string) {
  const calls = { modals: 0, replies: [] as string[], edits: 0 };
  const interaction = {
    customId,
    guildId: "guild1",
    guild: { id: "guild1" },
    user: { id: "staff1" },
    member: {
      guild: {},
      roles: { cache: new Map() },
      permissions: { has: (permission: bigint) => permission === PermissionFlagsBits.ManageMessages },
    },
    channel: { id: "thread1", isThread: () => true },
    message: {
      id: "message1",
      components: [],
      edit: async () => {
        calls.edits += 1;
      },
    },
    isButton: () => true,
    isModalSubmit: () => false,
    showModal: async () => {
      calls.modals += 1;
    },
    reply: async (payload: { content: string }) => {
      calls.replies.push(payload.content);
    },
  };
  return { interaction, calls };
}

test("ticket close button can be pressed again after the reason modal is dismissed", async () => {
  const ctx = makeCtx({ id: TICKET_ID, status: "open", thread_id: "thread1", data: {} });
  const { interaction, calls } = makeButton(`${MM_IDS.CLOSE_PREFIX}${TICKET_ID}`);

  await routeModmailStaffAndUserInteractions(interaction as never, ctx as never);
  await routeModmailStaffAndUserInteractions(interaction as never, ctx as never);

  assert.deepEqual(calls, { modals: 2, replies: [], edits: 0 });
});

test("ticket start button can be pressed again after the intake modal is dismissed", async (t) => {
  t.after(() => pendingModmailTicketContexts.delete("intake1"));
  pendingModmailTicketContexts.set("intake1", { createdAt: Date.now(), guildId: "guild1", userId: "staff1" });
  const { interaction, calls } = makeButton(`${MM_IDS.TICKET_START_PREFIX}intake1`);

  await routeModmailStaffAndUserInteractions(interaction as never, makeCtx() as never);
  await routeModmailStaffAndUserInteractions(interaction as never, makeCtx() as never);

  assert.deepEqual(calls, { modals: 2, replies: [], edits: 0 });
});

test("used attachment button keeps the approve and reject buttons on the message", async (t) => {
  const key = `${REPLY_ID}:staff1:nonce1`;
  t.after(() => replyAttachmentFired.delete(key));
  replyAttachmentFired.add(key);
  const ctx = makeCtx({ id: REPLY_ID, status: REPLY_STATUS.PENDING, author_staff_id: "staff1", data: {} });
  const { interaction, calls } = makeButton(`${MM_IDS.REPLY_ATTACHMENT_PREFIX}${REPLY_ID}.staff1.nonce1`);

  await routeModmailStaffAndUserInteractions(interaction as never, ctx as never);

  assert.deepEqual(calls, { modals: 0, replies: ["このボタンは使用済みです。"], edits: 0 });
});
