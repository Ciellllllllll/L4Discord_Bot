import assert from "node:assert/strict";
import { type ChatInputCommandInteraction, type GuildMember, MessageFlags } from "discord.js";
import type { BotContext } from "../bot/context.js";
import { buildSlashCommands } from "./buildSlashCommands.js";
import { handleSlashCommand } from "./slashHandlers.js";

function interaction(userId: string, roles: string[], guildId = "guild") {
  const replies: Array<Record<string, unknown>> = [];
  return {
    replies,
    value: {
      commandName: "zeta",
      guildId,
      user: { id: userId },
      member: { id: userId, roles: { cache: { has: (id: string) => roles.includes(id) } } } as unknown as GuildMember,
      inGuild: () => true,
      reply: async (payload: Record<string, unknown>) => { replies.push(payload); },
    } as unknown as ChatInputCommandInteraction,
  };
}

async function run() {
  assert.ok(buildSlashCommands().some((command) => command.name === "zeta"));
  const ctx = {
    config: {
      GUILD_ID: "guild",
      OWNER_ID: "owner",
      ZETA_ACCESS_ROLE_ID: "zeta-role",
      ZETA_PUBLIC_URL: "https://chat.example.test",
      BOT_PROFILE: "debug",
      BOT_VERSION: "0.0.0",
    },
    log: { info() {}, warn() {}, error() {} },
  } as unknown as BotContext;

  const denied = interaction("user", []);
  await handleSlashCommand(denied.value, ctx, { skipSurvey: true });
  assert.equal(denied.replies[0]?.flags, MessageFlags.Ephemeral);
  assert.match(String(denied.replies[0]?.content), /権限/);

  const wrongGuild = interaction("user", ["zeta-role"], "other-guild");
  await handleSlashCommand(wrongGuild.value, ctx, { skipSurvey: true });
  assert.match(String(wrongGuild.replies[0]?.content), /このサーバーでは利用できません/);

  const oldVersionCtx = {
    ...ctx,
    config: { ...ctx.config, BOT_PROFILE: "production", BOT_VERSION: "2.0.10" },
  } as BotContext;
  const oldVersion = interaction("user", ["zeta-role"]);
  await handleSlashCommand(oldVersion.value, oldVersionCtx, { skipSurvey: true });
  assert.equal(oldVersion.replies[0]?.flags, MessageFlags.Ephemeral);
  assert.equal(JSON.stringify(oldVersion.replies[0]?.components ?? []).includes("chat.example.test"), false);

  for (const allowed of [interaction("user", ["zeta-role"]), interaction("owner", [])]) {
    await handleSlashCommand(allowed.value, ctx, { skipSurvey: true });
    assert.equal(allowed.replies[0]?.flags, MessageFlags.Ephemeral);
    assert.equal(JSON.stringify(allowed.replies[0]?.components).includes("https://chat.example.test"), true);
  }
}

void run().then(
  () => console.log("zetaCommand.spec.ts: all assertions passed"),
  (error) => { console.error(error); process.exit(1); },
);
