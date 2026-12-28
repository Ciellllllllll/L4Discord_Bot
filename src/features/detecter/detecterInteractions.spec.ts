import assert from "node:assert/strict";
import { test } from "node:test";
import { AuditLogEvent, type ButtonInteraction, type GuildBan, type ModalSubmitInteraction } from "discord.js";
import { handleDetecterButton, handleDetecterModal } from "./detecterInteractions.js";
import {
  DETECTER_REASON_INPUT_ID,
  getDetecterService,
  shutdownDetecterService,
  type DetecterServiceDeps,
} from "./detecterService.js";

const GUILD_ID = "100000000000000001";
const ACTOR_ID = "200000000000000001";
const OTHER_USER_ID = "200000000000000002";
const TARGET_ID = "300000000000000001";
const LOG_CHANNEL_ID = "400000000000000001";

function asFake<T>(value: object): T {
  return value as never;
}

function createDetecterHarness(options: { targetDmError?: Error } = {}) {
  const logMessages: unknown[] = [];
  const logEdits: Array<{ id: string; payload: unknown }> = [];
  const dmPayloads: unknown[] = [];
  const insertedIncidents: Record<string, unknown>[] = [];

  const logChannel = {
    id: LOG_CHANNEL_ID,
    guildId: GUILD_ID,
    isTextBased: () => true,
    send: async (payload: unknown) => {
      logMessages.push(payload);
      return { id: `log-msg-${logMessages.length}` };
    },
    messages: {
      edit: async (id: string, payload: unknown) => {
        logEdits.push({ id, payload });
      },
    },
  };

  const guild = {
    id: GUILD_ID,
    name: "Test Guild",
    ownerId: ACTOR_ID,
    members: {
      me: {
        permissions: { has: (perm: string) => perm === "ViewAuditLog" },
      },
    },
    channels: {
      cache: new Map([[LOG_CHANNEL_ID, logChannel]]),
    },
    fetchAuditLogs: async () => ({
      entries: new Map([
        [
          "500000000000000001",
          {
            id: "500000000000000001",
            action: AuditLogEvent.MemberBanAdd,
            createdAt: new Date(1_700_000_000_000),
            createdTimestamp: 1_700_000_000_000,
            target: { id: TARGET_ID },
            executor: { id: ACTOR_ID },
            reason: null,
          },
        ],
      ]),
    }),
  };

  const users = new Map<string, { id: string; bot: boolean; send: (payload: unknown) => Promise<{ id: string }> }>([
    [ACTOR_ID, { id: ACTOR_ID, bot: false, send: async () => ({ id: "actor-dm" }) }],
    [
      TARGET_ID,
      {
        id: TARGET_ID,
        bot: false,
        send: async (payload: unknown) => {
          if (options.targetDmError) {
            throw options.targetDmError;
          }
          dmPayloads.push(payload);
          return { id: "target-dm-1" };
        },
      },
    ],
  ]);

  const db = {
    insertInto: (table: string) => ({
      values: (values: Record<string, unknown>) => ({
        returning: () => ({
          executeTakeFirst: async () => {
            if (table === "detecter_incidents") {
              insertedIncidents.push(values);
              return { id: "incident-1" };
            }
            return undefined;
          },
        }),
        execute: async () => [],
      }),
    }),
    selectFrom: () => ({
      selectAll: () => ({
        where: () => ({
          executeTakeFirst: async () => undefined,
        }),
      }),
    }),
  };

  const ctx = asFake<DetecterServiceDeps>({
    config: {
      GUILD_ID,
      OWNER_ID: ACTOR_ID,
      MOD_LOG_CHANNEL_ID: LOG_CHANNEL_ID,
      LOGGER_CHANNEL_ID: "",
      DETECTER_PROMPT_TIMEOUT_SEC: 600,
      DETECTER_AUDIT_WINDOW_SEC: 30,
      DETECTER_DEFAULT_REASON_TEXT: "理由未入力",
      DETECTER_DEFAULT_APPEAL_WINDOW_SEC: 604800,
    },
    log: {
      warn: () => undefined,
      debug: () => undefined,
      error: () => undefined,
      info: () => undefined,
    },
    client: {
      guilds: {
        cache: new Map([[GUILD_ID, guild]]),
      },
      channels: {
        fetch: async (id: string) => (id === LOG_CHANNEL_ID ? logChannel : null),
      },
      users: {
        cache: users,
        fetch: async (id: string) => users.get(id) ?? null,
      },
    },
    db,
  });

  return { ctx, guild, logMessages, logEdits, dmPayloads, insertedIncidents };
}

function extractReasonCustomId(logPayload: unknown): string {
  const serialized = JSON.stringify(logPayload);
  const match = serialized.match(/detecter:reasonPrompt:[^"]+/);
  assert.ok(match, "reasonPrompt button customId must be present in punishment log");
  return match[0];
}

test("detecter reason button and modal reject users other than the punishment actor", async (t) => {
  t.mock.method(Date, "now", () => 1_700_000_000_000);
  t.after(() => {
    shutdownDetecterService();
  });

  const harness = createDetecterHarness();
  const service = getDetecterService(harness.ctx);
  await service.onGuildBanAdd(asFake<GuildBan>({ guild: harness.guild, user: { id: TARGET_ID } }));

  const buttonCustomId = extractReasonCustomId(harness.logMessages[0]);
  const eventId = buttonCustomId.slice("detecter:reasonPrompt:".length);

  // 実行者以外は理由入力ボタンを押してもモーダルが開かず拒否される。
  const buttonReplies: string[] = [];
  let modalsShown = 0;
  const buttonHandled = await handleDetecterButton(
    asFake<ButtonInteraction>({
      customId: buttonCustomId,
      user: { id: OTHER_USER_ID },
      replied: false,
      deferred: false,
      reply: async (payload: { content: string }) => {
        buttonReplies.push(payload.content);
      },
      showModal: async () => {
        modalsShown += 1;
      },
    }),
    harness.ctx,
  );
  assert.equal(buttonHandled, true);
  assert.equal(modalsShown, 0);
  assert.deepEqual(buttonReplies, ["処罰を実行したユーザーのみこのボタンを使用できます。"]);

  // 実行者以外はモーダルを直接送信しても理由を登録できない。
  const modalEdits: string[] = [];
  const modalHandled = await handleDetecterModal(
    asFake<ModalSubmitInteraction>({
      customId: `detecter:reasonModalPrompt:${eventId}`,
      user: { id: OTHER_USER_ID },
      fields: { getTextInputValue: (id: string) => (id === DETECTER_REASON_INPUT_ID ? "勝手な理由" : "") },
      deferReply: async () => undefined,
      editReply: async (payload: { content: string }) => {
        modalEdits.push(payload.content);
      },
    }),
    harness.ctx,
  );
  assert.equal(modalHandled, true);
  assert.deepEqual(modalEdits, ["処罰を実行したユーザーのみ理由を送信できます。"]);
  assert.equal(harness.insertedIncidents.length, 0);
  assert.equal(harness.dmPayloads.length, 0);
});

test("detecter reason modal records incident, DMs target, and updates log message for the actor", async (t) => {
  t.mock.method(Date, "now", () => 1_700_000_000_000);
  t.after(() => {
    shutdownDetecterService();
  });

  const harness = createDetecterHarness();
  const service = getDetecterService(harness.ctx);
  await service.onGuildBanAdd(asFake<GuildBan>({ guild: harness.guild, user: { id: TARGET_ID } }));

  const buttonCustomId = extractReasonCustomId(harness.logMessages[0]);
  const eventId = buttonCustomId.slice("detecter:reasonPrompt:".length);

  let modalsShown = 0;
  await handleDetecterButton(
    asFake<ButtonInteraction>({
      customId: buttonCustomId,
      user: { id: ACTOR_ID },
      replied: false,
      deferred: false,
      reply: async () => undefined,
      showModal: async () => {
        modalsShown += 1;
      },
    }),
    harness.ctx,
  );
  assert.equal(modalsShown, 1);

  const modalEdits: string[] = [];
  await handleDetecterModal(
    asFake<ModalSubmitInteraction>({
      customId: `detecter:reasonModalPrompt:${eventId}`,
      user: { id: ACTOR_ID },
      fields: { getTextInputValue: () => "規約違反の繰り返し" },
      deferReply: async () => undefined,
      editReply: async (payload: { content: string }) => {
        modalEdits.push(payload.content);
      },
    }),
    harness.ctx,
  );

  assert.deepEqual(modalEdits, ["理由を記録し、本人に通知しました。"]);
  assert.equal(harness.insertedIncidents.length, 1);
  assert.equal(harness.insertedIncidents[0]?.reason, "規約違反の繰り返し");
  assert.equal(harness.dmPayloads.length, 1);
  assert.ok(JSON.stringify(harness.dmPayloads[0]).includes("規約違反の繰り返し"));
  assert.equal(harness.logEdits.length, 1);
  assert.ok(JSON.stringify(harness.logEdits[0]?.payload).includes("規約違反の繰り返し"));
});

test("detecter reason modal reports DM failure while still recording the incident and updating the log", async (t) => {
  t.mock.method(Date, "now", () => 1_700_000_000_000);
  t.after(() => {
    shutdownDetecterService();
  });

  const harness = createDetecterHarness({ targetDmError: new Error("Cannot send messages to this user") });
  const service = getDetecterService(harness.ctx);
  await service.onGuildBanAdd(asFake<GuildBan>({ guild: harness.guild, user: { id: TARGET_ID } }));

  const buttonCustomId = extractReasonCustomId(harness.logMessages[0]);
  const eventId = buttonCustomId.slice("detecter:reasonPrompt:".length);

  const modalEdits: string[] = [];
  await handleDetecterModal(
    asFake<ModalSubmitInteraction>({
      customId: `detecter:reasonModalPrompt:${eventId}`,
      user: { id: ACTOR_ID },
      fields: { getTextInputValue: () => "DM不可ユーザーへの理由" },
      deferReply: async () => undefined,
      editReply: async (payload: { content: string }) => {
        modalEdits.push(payload.content);
      },
    }),
    harness.ctx,
  );

  assert.deepEqual(modalEdits, ["理由は入力されましたが、本人に通知できませんでした。"]);
  assert.equal(harness.insertedIncidents.length, 1);
  assert.equal(harness.logEdits.length, 1);
});
