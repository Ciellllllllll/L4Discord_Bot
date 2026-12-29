import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageFlags } from "discord.js";
import type { BotContext } from "../bot/context.js";
import { loadConfig } from "../core/config.js";
import type { CommandRoute } from "../core/featureModule.js";
import type { FeatureRegistry } from "../core/featureRegistry.js";
import type { SlashCommandInteraction } from "../core/slashCommandInteraction.js";
import { handleSlashCommand } from "./slashHandlers.js";

const STUB_MESSAGE = "この機能は準備中です。";

function createConfig(): BotContext["config"] {
  return loadConfig({
    BOT_PROFILE: "production",
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild-1",
    OWNER_ID: "owner",
    ADMIN_ROLE_ID: "admin",
    DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/l4discord_test",
  });
}

function createContext(features: Pick<FeatureRegistry, "findCommand">): BotContext {
  const surveyQuery = {
    select: () => surveyQuery,
    where: () => surveyQuery,
    executeTakeFirst: async () => undefined,
  };
  const insertQuery = {
    values: () => insertQuery,
    execute: async () => undefined,
  };
  const db = {
    selectFrom: () => surveyQuery,
    insertInto: () => insertQuery,
  };
  const log = {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
  const context: {
    config: BotContext["config"];
    db: unknown;
    log: unknown;
    features: Pick<FeatureRegistry, "findCommand">;
  } = {
    config: createConfig(),
    db,
    log,
    features,
  };
  return context as BotContext;
}

type FakeSlashCommandInteraction = {
  commandName: string;
  guildId: string | null;
  channelId: string | null;
  user: { id: string };
  member: unknown;
  replied: boolean;
  deferred: boolean;
  inGuild(): boolean;
  options: unknown;
  reply(payload: unknown): Promise<unknown>;
  deferReply(options?: unknown): Promise<unknown>;
  editReply(options: unknown): Promise<unknown>;
  followUp(options: unknown): Promise<unknown>;
  fetchReply(): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
};

function createInteraction(
  commandName: string,
  overrides: { guildId?: string | null; member?: unknown } = {},
): {
  interaction: SlashCommandInteraction;
  replies: unknown[];
  modals: unknown[];
} {
  const replies: unknown[] = [];
  const modals: unknown[] = [];
  const guildId = overrides.guildId === undefined ? "guild-1" : overrides.guildId;
  const interaction: FakeSlashCommandInteraction = {
    commandName,
    guildId,
    channelId: "channel-1",
    user: { id: "user-1" },
    member: overrides.member ?? null,
    replied: false,
    deferred: false,
    inGuild: () => guildId !== null,
    options: { data: [] },
    async reply(payload: unknown): Promise<unknown> {
      replies.push(payload);
      return payload;
    },
    async deferReply(): Promise<unknown> {
      return undefined;
    },
    async editReply(): Promise<unknown> {
      return undefined;
    },
    async followUp(): Promise<unknown> {
      return undefined;
    },
    async fetchReply(): Promise<unknown> {
      return undefined;
    },
    async showModal(modal: unknown): Promise<unknown> {
      modals.push(modal);
      return modal;
    },
  };
  return { interaction: interaction as SlashCommandInteraction, replies, modals };
}

function createFeatureCommand(
  execute: CommandRoute["execute"],
  skipSurvey?: boolean,
): CommandRoute {
  return {
    definition: { name: "module_command", description: "module command" },
    execute,
    skipSurvey,
  };
}

test("handleSlashCommand runs a matching feature module command instead of the legacy branch", async () => {
  const executed: Array<{ commandName: string; member: unknown }> = [];
  const { interaction, replies } = createInteraction("module_command");
  const ctx = createContext({
    findCommand(commandName) {
      assert.equal(commandName, "module_command");
      return createFeatureCommand(async (featureInteraction, member) => {
        executed.push({ commandName: featureInteraction.commandName, member });
      }, true);
    },
  });

  await handleSlashCommand(interaction, ctx);

  assert.deepEqual(executed, [{ commandName: "module_command", member: null }]);
  assert.deepEqual(replies, []);
});

test("handleSlashCommand skips the survey gate when the feature command sets skipSurvey", async () => {
  let executions = 0;
  const { interaction, modals } = createInteraction("module_command");
  const ctx = createContext({
    findCommand() {
      return createFeatureCommand(async () => {
        executions += 1;
      }, true);
    },
  });

  await handleSlashCommand(interaction, ctx);

  assert.equal(executions, 1);
  assert.deepEqual(modals, []);
});

test("handleSlashCommand skips the survey gate when the caller sets skipSurvey", async () => {
  let executions = 0;
  const { interaction, modals } = createInteraction("module_command");
  const ctx = createContext({
    findCommand() {
      return createFeatureCommand(async () => {
        executions += 1;
      }, false);
    },
  });

  await handleSlashCommand(interaction, ctx, { skipSurvey: true });

  assert.equal(executions, 1);
  assert.deepEqual(modals, []);
});

test("handleSlashCommand shows the survey and does not execute a feature command when skipSurvey is false", async () => {
  let executions = 0;
  const { interaction, modals } = createInteraction("module_command");
  const ctx = createContext({
    findCommand() {
      return createFeatureCommand(async () => {
        executions += 1;
      }, false);
    },
  });

  await handleSlashCommand(interaction, ctx);

  assert.equal(executions, 0);
  assert.equal(modals.length, 1);
});

test("handleSlashCommand keeps the legacy fallback when no feature module matches the command", async () => {
  const checkedCommands: string[] = [];
  const { interaction, replies } = createInteraction("unknown_command");
  const ctx = createContext({
    findCommand(commandName) {
      checkedCommands.push(commandName);
      return undefined;
    },
  });

  await handleSlashCommand(interaction, ctx, { skipSurvey: true });

  assert.deepEqual(checkedCommands, ["unknown_command"]);
  assert.deepEqual(replies, [{
    content: STUB_MESSAGE,
    flags: MessageFlags.Ephemeral,
  }]);
});

test("handleSlashCommand rejects a module command outside the target guild and in DMs", async () => {
  const cases = [
    { label: "other guild", guildId: "guild-2" },
    { label: "DM", guildId: null },
  ] as const;
  for (const testCase of cases) {
    let executions = 0;
    const { interaction, replies } = createInteraction("module_command", {
      guildId: testCase.guildId,
    });
    const ctx = createContext({
      findCommand() {
        return createFeatureCommand(async () => {
          executions += 1;
        }, true);
      },
    });

    await handleSlashCommand(interaction, ctx);

    assert.equal(executions, 0, testCase.label);
    assert.deepEqual(replies, [{
      content: "このサーバーでは利用できません。",
      flags: MessageFlags.Ephemeral,
    }], testCase.label);
  }
});

test("handleSlashCommand passes the member with roles to the feature command", async () => {
  const member = { id: "member-1", roles: { cache: { has: () => false } } };
  const receivedMembers: unknown[] = [];
  const { interaction } = createInteraction("module_command", { member });
  const ctx = createContext({
    findCommand() {
      return createFeatureCommand(async (_featureInteraction, commandMember) => {
        receivedMembers.push(commandMember);
      }, true);
    },
  });

  await handleSlashCommand(interaction, ctx);

  assert.equal(receivedMembers.length, 1);
  assert.equal(receivedMembers[0], member);
});
