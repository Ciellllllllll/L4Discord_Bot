import assert from "node:assert/strict";
import { test } from "node:test";
import { PermissionFlagsBits } from "discord.js";
import { MM_IDS } from "./modmailIds.js";
import { REPLY_STATUS } from "./modmailRepliesDb.js";
import { pendingModmailTicketContexts, pendingUserReplyButtons, replyAttachmentFired, userReplyFired } from "./modmailSessions.js";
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

test("user reply modal reports failure and allows retry when staff thread delivery fails for ticket and appeal", async (t) => {
  for (const mode of ["ticket", "appeal"] as const) {
    const targetId = mode === "ticket" ? TICKET_ID : "33333333-3333-4333-8333-333333333333";
    const nonce = `nonce-${mode}`;
    const key = `${targetId}:user1:${nonce}`;
    t.after(() => {
      userReplyFired.delete(key);
      pendingUserReplyButtons.delete(key);
    });

    let shouldFail = true;
    let dmMessageEdited = 0;
    const dmMessage = {
      id: "dm-msg-1",
      components: [
        {
          type: 1,
          toJSON: () => ({ type: 1, components: [{ type: 2, custom_id: "btn" }] }),
        },
      ],
      edit: async () => {
        dmMessageEdited += 1;
      },
    };
    pendingUserReplyButtons.set(key, {
      channel_id: "dm-ch-1",
      message_id: "dm-msg-1",
      custom_id: `${MM_IDS.USER_REPLY_PREFIX}${targetId}.user1.${nonce}`,
    });

    const ctx = {
      config: {},
      log: { warn: () => undefined },
      ticketDb: {
        selectFrom: (table: string) => {
          const query = {
            selectAll: () => query,
            where: () => query,
            executeTakeFirst: async () => {
              if (mode === "ticket" && table === "modmail_threads") {
                return {
                  id: targetId,
                  guild_id: "guild-1",
                  user_id: "user1",
                  channel_id: "parent-1",
                  thread_id: "thread-1",
                  status: "open",
                  data: {},
                  created_at: new Date(),
                };
              }
              if (mode === "appeal" && table === "appeals") {
                return {
                  id: targetId,
                  guild_id: "guild-1",
                  user_id: "user1",
                  hold_thread_id: "hold-thread-1",
                  status: "hold",
                  data: {},
                  created_at: new Date(),
                };
              }
              return undefined;
            },
          };
          return query;
        },
        insertInto: () => ({ values: () => ({ execute: async () => [] }) }),
      },
      client: {
        channels: {
          fetch: async () => ({
            isTextBased: () => true,
            messages: { fetch: async () => dmMessage },
          }),
        },
        guilds: {
          fetch: async () => ({
            channels: {
              fetch: async () => ({
                isTextBased: () => true,
                send: async () => {
                  if (shouldFail) {
                    throw new Error("thread send failed");
                  }
                  return { id: "sent-1" };
                },
              }),
            },
          }),
        },
      },
    };

    const makeModalInteraction = () => {
      const editReplies: Array<{ content?: string }> = [];
      const replies: Array<{ content?: string }> = [];
      return {
        editReplies,
        replies,
        interaction: {
          customId: `${MM_IDS.USER_REPLY_MODAL_PREFIX}${targetId}.user1.${nonce}`,
          guildId: null,
          user: { id: "user1" },
          isButton: () => false,
          isModalSubmit: () => true,
          deferReply: async () => undefined,
          reply: async (payload: { content?: string }) => {
            replies.push(payload);
          },
          editReply: async (payload: { content?: string }) => {
            editReplies.push(payload);
          },
          fields: {
            fields: new Map(),
            getTextInputValue: () => "相談者からの返信",
          },
        },
      };
    };

    // 1回目: 送信失敗 → 失敗を通知し、使用済みフラグも DM ボタンも残す。
    const first = makeModalInteraction();
    await routeModmailStaffAndUserInteractions(first.interaction as never, ctx as never);
    assert.equal(first.replies.length, 0);
    assert.equal(first.editReplies.length, 1);
    assert.match(first.editReplies[0]!.content ?? "", /送信できませんでした/);
    assert.equal(userReplyFired.has(key), false);
    assert.equal(dmMessageEdited, 0);

    // 2回目: 送信成功 → 送信完了を通知し、使用済みにして DM ボタンも消す。
    shouldFail = false;
    const second = makeModalInteraction();
    await routeModmailStaffAndUserInteractions(second.interaction as never, ctx as never);
    assert.equal(second.replies.length, 0);
    assert.equal(second.editReplies.length, 1);
    assert.equal(second.editReplies[0]!.content, "返信を送信しました。");
    assert.equal(userReplyFired.has(key), true);
    assert.equal(dmMessageEdited, 1);
  }
});

function asInteractionFake<T>(value: object): T {
  return value as never;
}

test("non-staff users are rejected for close, approve, and reject interactions", async () => {
  const ctx = asInteractionFake<Parameters<typeof routeModmailStaffAndUserInteractions>[1]>(
    makeCtx({ id: TICKET_ID, status: "open", thread_id: "thread1", data: {} }),
  );
  const makeUnauthorizedInteraction = (customId: string, isModal = false) => {
    const replies: string[] = [];
    let modals = 0;
    let deferred = 0;
    return {
      replies,
      getModals: () => modals,
      getDeferred: () => deferred,
      interaction: asInteractionFake<Parameters<typeof routeModmailStaffAndUserInteractions>[0]>({
        customId,
        guildId: "guild1",
        guild: { id: "guild1" },
        user: { id: "regular-user" },
        member: {
          guild: {},
          roles: { cache: new Map() },
          permissions: { has: () => false },
        },
        channel: { id: "thread1", isThread: () => true },
        message: { id: "message1", components: [] },
        isButton: () => !isModal,
        isModalSubmit: () => isModal,
        showModal: async () => {
          modals += 1;
        },
        deferUpdate: async () => {
          deferred += 1;
        },
        deferReply: async () => {
          deferred += 1;
        },
        reply: async (payload: { content: string }) => {
          replies.push(payload.content);
        },
      }),
    };
  };

  for (const [customId, isModal] of [
    [`${MM_IDS.CLOSE_PREFIX}${TICKET_ID}`, false],
    [`${MM_IDS.CLOSE_MODAL_PREFIX}${TICKET_ID}`, true],
    [`${MM_IDS.APPROVE_PREFIX}${REPLY_ID}`, false],
    [`${MM_IDS.REJECT_PREFIX}${REPLY_ID}`, false],
  ] as const) {
    const attempt = makeUnauthorizedInteraction(customId, isModal);
    const handled = await routeModmailStaffAndUserInteractions(attempt.interaction, ctx);
    assert.equal(handled, true);
    assert.deepEqual(attempt.replies, ["権限がありません。"]);
    assert.equal(attempt.getModals(), 0);
    assert.equal(attempt.getDeferred(), 0);
  }
});

test("user reply button rejects a user other than the ticket owner", async () => {
  const { interaction, calls } = makeButton(`${MM_IDS.USER_REPLY_PREFIX}${TICKET_ID}.target-user.nonce9`);

  const handled = await routeModmailStaffAndUserInteractions(
    asInteractionFake<Parameters<typeof routeModmailStaffAndUserInteractions>[0]>(interaction),
    asInteractionFake<Parameters<typeof routeModmailStaffAndUserInteractions>[1]>(makeCtx()),
  );

  assert.equal(handled, true);
  assert.deepEqual(calls, {
    modals: 0,
    replies: ["このボタンは対象ユーザーのみ使えます。"],
    edits: 0,
  });
});
