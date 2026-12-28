import assert from "node:assert/strict";
import { test } from "node:test";
import type { ButtonInteraction, ModalSubmitInteraction } from "discord.js";
import type { Selectable } from "kysely";
import type { AppealsRow } from "../../core/db/types.js";
import { APPEAL_REVIEW_PREFIX, APPEAL_REVIEW_THREAD_PREFIX, APPEAL_SUBMIT_PREFIX } from "./appealConstants.js";
import { handleAppealReviewButton, handleAppealSubmitModal } from "./appealHandlers.js";
import { createPendingAppealStartContext, getPendingAppealStartContext } from "./appealPending.js";

// 異議申し立て: 申請と審査で、DB と Discord をどの順番で操作するかを固定する。

type Deps = Parameters<typeof handleAppealSubmitModal>[1];

// 操作の順番を events に記録する、申請1件分の作り物の依存を組み立てる。
function createHarness(
  initialRow?: Partial<Selectable<AppealsRow>>,
  options: { failReviewMessageUpdateOnce?: boolean } = {},
) {
  const events: string[] = [];
  const replies: string[] = [];
  const reviewPayloads: unknown[] = [];
  let failReviewMessageUpdate = Boolean(options.failReviewMessageUpdateOnce);
  const row = {
    id: "appeal-1", code: "AP-TEST01", guild_id: "100", user_id: "200",
    punishment_type: "timeout", punishment_reason: "処罰理由", timeout_start: 1, timeout_end: 2,
    status: "pending", appeal_reason: "申請理由", detecter_incident_id: null,
    created_at: new Date(0), updated_at: new Date(0),
    reviewer_id: null, review_note: null, review_message_id: null, hold_thread_id: null,
    ...initialRow,
  } as Selectable<AppealsRow>;

  const ticketDb = {
    insertInto: () => ({
      values: (values: Partial<Selectable<AppealsRow>>) => ({
        execute: async () => {
          events.push("insert");
          Object.assign(row, values);
        },
      }),
    }),
    selectFrom: () => ({
      selectAll: () => ({ where: () => ({ executeTakeFirst: async () => ({ ...row }) }) }),
    }),
    updateTable: () => ({
      set: (patch: Partial<Selectable<AppealsRow>>) => ({
        where: () => ({
          execute: async () => {
            if (failReviewMessageUpdate && patch.review_message_id !== undefined) {
              failReviewMessageUpdate = false;
              throw new Error("ticket db down");
            }
            events.push(`update:${Object.keys(patch).filter((key) => key !== "updated_at").join(",")}`);
            Object.assign(row, patch);
          },
        }),
      }),
    }),
  };
  const reviewChannel = {
    isTextBased: () => true,
    send: async (payload: unknown) => {
      events.push("review-send");
      reviewPayloads.push(payload);
      return { id: "review-message" };
    },
  };
  const member = {
    timeout: async (duration: number | null, reason: string) => {
      events.push(`untimeout:${duration}:${reason}`);
    },
  };
  const client = {
    channels: { cache: new Map([["300", reviewChannel]]), fetch: async () => null },
    guilds: { cache: new Map([["100", { members: { cache: new Map([["200", member]]) } }]]) },
    users: {
      fetch: async () => ({
        id: "200", username: "user", globalName: "User",
        send: async () => { events.push("dm"); },
      }),
    },
  };
  const ctx = {
    config: { OWNER_ID: "900", ADMIN_ROLE_ID: "", APPEAL_REVIEW_CHANNEL_ID: "300" },
    ticketDb, client,
    log: { warn: () => { events.push("warn"); } },
    cancelPendingModmailReplies: async (_ctx: unknown, appealId: string) => { events.push(`cancel-modmail:${appealId === row.id}`); },
    linkAppealToDetecterIncident: async (_ctx: unknown, incidentId: string, appealId: string) => {
      events.push(`link:${incidentId}:${appealId === row.id}`);
    },
  } as unknown as Deps;
  return { ctx, row, events, replies, reviewPayloads, client };
}

// 返信内容を記録する、ボタンとモーダルに共通の作り物を組み立てる。
function createInteraction(
  harness: ReturnType<typeof createHarness>,
  customId: string,
  userId: string,
  reason = " 申請理由 ",
) {
  const state = {
    customId,
    guildId: "100",
    member: { id: userId },
    user: { id: userId, username: "user", globalName: "User" },
    guild: {
      id: "100",
      roles: { cache: new Map() },
      members: { fetch: async () => ({ id: userId, guild: { ownerId: "none" }, permissions: { has: () => false }, roles: { cache: new Map() } }) },
    },
    client: harness.client,
    deferred: false,
    replied: false,
    deferReply: async () => { state.deferred = true; },
    editReply: async ({ content }: { content: string }) => { harness.replies.push(content); },
    reply: async ({ content }: { content: string }) => { harness.replies.push(content); },
    followUp: async () => undefined,
    fields: { getTextInputValue: () => reason },
    message: { id: "message", embeds: [], edit: async () => { harness.events.push("panel-edit"); } },
    channel: undefined as unknown,
  };
  return state;
}

function createPending(): string {
  return createPendingAppealStartContext({
    guildId: "100", userId: "200", timeoutStart: 1, timeoutEnd: 2,
    punishmentType: "timeout", punishmentReason: "処罰理由", detecterIncidentId: "incident-1",
  });
}

test("appeal submit stores the appeal, links the incident, then posts the review message", async () => {
  const harness = createHarness();
  const pendingId = createPending();
  const interaction = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200");

  await handleAppealSubmitModal(interaction as unknown as ModalSubmitInteraction, harness.ctx);

  assert.deepEqual(harness.events, [
    "insert", "link:incident-1:true", "review-send", "update:review_message_id",
  ]);
  assert.equal(harness.row.appeal_reason, "申請理由");
  assert.equal(harness.row.review_message_id, "review-message");
  assert.deepEqual(harness.replies, [`異議申し立てを受け付けました。受付番号: ${harness.row.code}`]);
  assert.equal(getPendingAppealStartContext(pendingId), undefined);
});

test("appeal submit can be retried when saving fails", async () => {
  const harness = createHarness();
  Object.assign(harness.ctx.ticketDb, { insertInto: () => { throw new Error("db down"); } });
  const pendingId = createPending();
  const interaction = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200");

  await handleAppealSubmitModal(interaction as unknown as ModalSubmitInteraction, harness.ctx);

  assert.deepEqual(harness.events, ["warn"]);
  assert.equal(getPendingAppealStartContext(pendingId)?.buttonFired, false);
  assert.deepEqual(harness.replies, ["異議申し立ての作成に失敗しました。時間をおいて再試行してください。"]);
});

test("appeal submit retry after linking the incident fails reuses the stored appeal and updates the reason", async () => {
  const harness = createHarness();
  let failLink = true;
  harness.ctx.linkAppealToDetecterIncident = async (_ctx: unknown, incidentId: string, appealId: string) => {
    if (failLink) {
      failLink = false;
      throw new Error("main db down");
    }
    harness.events.push(`link:${incidentId}:${appealId === harness.row.id}`);
  };
  const pendingId = createPending();

  const first = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200");
  await handleAppealSubmitModal(first as unknown as ModalSubmitInteraction, harness.ctx);
  assert.deepEqual(harness.events, ["insert", "warn"]);
  assert.equal(getPendingAppealStartContext(pendingId)?.buttonFired, false);
  assert.equal(harness.replies.length, 1);

  harness.events.length = 0;
  const second = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200", " 再送の理由 ");
  await handleAppealSubmitModal(second as unknown as ModalSubmitInteraction, harness.ctx);

  assert.deepEqual(harness.events, [
    "update:appeal_reason", "link:incident-1:true", "review-send", "update:review_message_id",
  ]);
  assert.equal(harness.row.appeal_reason, "再送の理由");
  assert.match(JSON.stringify(harness.reviewPayloads[0]), /再送の理由/);
  assert.equal(harness.row.review_message_id, "review-message");
  assert.equal(getPendingAppealStartContext(pendingId), undefined);
  assert.deepEqual(harness.replies, [
    "異議申し立ての作成に失敗しました。時間をおいて再試行してください。",
    `異議申し立てを受け付けました。受付番号: ${harness.row.code}`,
  ]);
});

test("appeal submit retry after saving the review message fails does not post a second review or change the reason", async () => {
  const harness = createHarness(undefined, { failReviewMessageUpdateOnce: true });
  const pendingId = createPending();

  const first = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200");
  await handleAppealSubmitModal(first as unknown as ModalSubmitInteraction, harness.ctx);
  assert.deepEqual(harness.events, ["insert", "link:incident-1:true", "review-send", "warn"]);

  harness.events.length = 0;
  const second = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200", " 再送の理由 ");
  await handleAppealSubmitModal(second as unknown as ModalSubmitInteraction, harness.ctx);

  assert.deepEqual(harness.events, [
    "link:incident-1:true", "update:review_message_id",
  ]);
  assert.equal(harness.row.appeal_reason, "申請理由");
  assert.equal(harness.row.review_message_id, "review-message");
  assert.equal(harness.reviewPayloads.length, 1);
  assert.match(JSON.stringify(harness.reviewPayloads[0]), /申請理由/);
  assert.doesNotMatch(JSON.stringify(harness.reviewPayloads[0]), /再送の理由/);
  assert.equal(getPendingAppealStartContext(pendingId), undefined);
});

test("appeal approve removes the timeout before cancelling replies and saving the result", async () => {
  const harness = createHarness();
  const interaction = createInteraction(harness, `${APPEAL_REVIEW_PREFIX}appeal-1|approve`, "900");

  await handleAppealReviewButton(interaction as unknown as ButtonInteraction, harness.ctx);

  assert.deepEqual(harness.events, [
    "untimeout:null:appeal approved AP-TEST01", "cancel-modmail:true",
    "update:status,reviewer_id,review_note", "panel-edit", "dm",
  ]);
  assert.deepEqual(harness.replies, ["申請 AP-TEST01 を approved に更新しました。"]);
});

test("appeal approve stops before saving when the timeout cannot be removed", async () => {
  const harness = createHarness();
  harness.client.guilds.cache.get("100")!.members.cache.get("200")!.timeout = async () => {
    throw new Error("missing permission");
  };
  const interaction = createInteraction(harness, `${APPEAL_REVIEW_PREFIX}appeal-1|approve`, "900");

  await handleAppealReviewButton(interaction as unknown as ButtonInteraction, harness.ctx);

  assert.deepEqual(harness.events, ["warn"]);
  assert.equal(harness.row.status, "pending");
});

test("appeal reject from a hold thread closes the thread after notifying the user", async () => {
  const harness = createHarness({ status: "hold" });
  const interaction = createInteraction(harness, `${APPEAL_REVIEW_THREAD_PREFIX}appeal-1|reject`, "900");
  interaction.channel = {
    isThread: () => true,
    setArchived: async () => { harness.events.push("archive"); },
    setLocked: async () => { harness.events.push("lock"); },
  };

  await handleAppealReviewButton(interaction as unknown as ButtonInteraction, harness.ctx);

  assert.deepEqual(harness.events, [
    "cancel-modmail:true", "update:status,reviewer_id,review_note", "panel-edit", "dm", "archive", "lock",
  ]);
});

test("appeal hold creates a thread, then saves it and updates the panel", async () => {
  const harness = createHarness();
  const interaction = createInteraction(harness, `${APPEAL_REVIEW_PREFIX}appeal-1|hold`, "900");
  const thread = {
    id: "thread-1",
    isTextBased: () => true,
    send: async () => {
      harness.events.push("hold-panel");
      return { id: "hold-panel" };
    },
  };
  interaction.channel = {
    isTextBased: () => true,
    send: async () => ({
      startThread: async () => {
        harness.events.push("thread");
        return thread;
      },
      delete: async () => { harness.events.push("seed-delete"); },
    }),
  };

  await handleAppealReviewButton(interaction as unknown as ButtonInteraction, harness.ctx);

  assert.deepEqual(harness.events, [
    "thread", "seed-delete", "hold-panel",
    "update:status,reviewer_id,review_note,hold_thread_id", "panel-edit", "dm",
  ]);
  assert.equal(harness.row.hold_thread_id, "thread-1");
  assert.deepEqual(harness.replies, ["保留に変更しました。審査スレッド: <#thread-1>"]);
});

test("appeal review rejects members without permission and already finished appeals", async () => {
  const denied = createHarness();
  const deniedInteraction = createInteraction(denied, `${APPEAL_REVIEW_PREFIX}appeal-1|approve`, "201");
  await handleAppealReviewButton(deniedInteraction as unknown as ButtonInteraction, denied.ctx);
  assert.deepEqual(denied.replies, ["審査操作を行う権限がありません。"]);

  const finished = createHarness({ status: "approved" });
  const finishedInteraction = createInteraction(finished, `${APPEAL_REVIEW_PREFIX}appeal-1|reject`, "900");
  await handleAppealReviewButton(finishedInteraction as unknown as ButtonInteraction, finished.ctx);
  assert.deepEqual(finished.replies, ["この申請は既に approved です。"]);
  assert.deepEqual(finished.events, []);
});

function asAppealFake<T>(value: object): T {
  return value as never;
}

test("appeal submit accepts and saves the appeal even when the review channel destination is missing", async () => {
  const harness = createHarness();
  harness.ctx.config.APPEAL_REVIEW_CHANNEL_ID = "";
  const pendingId = createPending();
  const interaction = createInteraction(harness, `${APPEAL_SUBMIT_PREFIX}${pendingId}`, "200");

  await handleAppealSubmitModal(asAppealFake<ModalSubmitInteraction>(interaction), harness.ctx);

  assert.equal(harness.row.appeal_reason, "申請理由");
  assert.equal(harness.row.review_message_id, null);
  assert.equal(harness.reviewPayloads.length, 0);
  assert.deepEqual(harness.replies, [`異議申し立てを受け付けました。受付番号: ${harness.row.code}`]);
  assert.equal(getPendingAppealStartContext(pendingId), undefined);
  assert.ok(harness.events.includes("warn"));
});

test("appeal review still completes and updates the panel when the result DM cannot be delivered", async () => {
  const harness = createHarness();
  harness.client.users.fetch = async (userId?: string) => {
    if (userId !== "200") {
      throw new Error(`unexpected userId: ${String(userId)}`);
    }
    return {
      id: "200",
      username: "user",
      globalName: "User",
      send: async () => {
        throw new Error("Cannot send messages to this user");
      },
    };
  };
  const interaction = createInteraction(harness, `${APPEAL_REVIEW_PREFIX}appeal-1|reject`, "900");

  await handleAppealReviewButton(asAppealFake<ButtonInteraction>(interaction), harness.ctx);

  assert.equal(harness.row.status, "rejected");
  assert.ok(harness.events.includes("panel-edit"));
  assert.deepEqual(harness.replies, ["申請 AP-TEST01 を rejected に更新しました。"]);
});
