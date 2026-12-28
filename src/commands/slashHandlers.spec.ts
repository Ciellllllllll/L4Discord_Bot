import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageFlags } from "discord.js";
import type { BotContext } from "../bot/context.js";
import type { SlashCommandInteraction } from "../core/slashCommandInteraction.js";
import { handleSlashCommand } from "./slashHandlers.js";

void test("slash commands run when BOT_VERSION is below their former minimum gate version", async () => {
  const replies: unknown[] = [];
  const interaction = {
    commandName: "pacchi_help",
    guildId: "guild",
    user: { id: "user" },
    inGuild: () => true,
    reply: async (payload: unknown) => {
      replies.push(payload);
      return {} as never;
    },
  } as unknown as SlashCommandInteraction;
  const ctx = {
    config: { GUILD_ID: "guild", BOT_PROFILE: "production", BOT_VERSION: "0.0.1" },
    log: { warn: () => undefined, info: () => undefined },
  } as unknown as BotContext;

  await handleSlashCommand(interaction, ctx, { skipSurvey: true });

  assert.equal(replies.length, 1);
  assert.equal((replies[0] as { flags: unknown }).flags, MessageFlags.IsComponentsV2);
});
