import assert from "node:assert/strict";
import { test } from "node:test";
import { ApplicationCommandType } from "discord.js";
import { syncGuildApplicationCommands } from "./syncCommands.js";

test("skipped slash command synchronization emits a concise info summary", async () => {
  const entries: Array<{ bindings?: Record<string, unknown>; message?: string }> = [];
  const log = {
    info: (bindings: Record<string, unknown>, message: string) => entries.push({ bindings, message }),
    debug: () => undefined,
    error: () => undefined,
  };
  const config = {
    BOT_PROFILE: "debug",
    SKIP_COMMAND_SYNC: true,
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
  };

  await syncGuildApplicationCommands(config as never, log as never);

  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.message, "Slash command synchronization skipped.");
  assert.deepEqual(entries[0]?.bindings, { commandCount: 37, guildId: "guild", reason: "SKIP_COMMAND_SYNC" });
});

test("successful slash command synchronization emits one concise info summary", async () => {
  const entries: Array<{ bindings?: Record<string, unknown>; message?: string }> = [];
  const log = {
    info: (bindings: Record<string, unknown>, message: string) => entries.push({ bindings, message }),
    debug: () => undefined,
    error: () => undefined,
  };
  const config = {
    BOT_PROFILE: "debug",
    SKIP_COMMAND_SYNC: false,
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
  };
  const calls: Array<{ route: string; body: unknown }> = [];

  await syncGuildApplicationCommands(config as never, log as never, {
    createRest: () => ({
      put: async (route: string, options: { body: unknown }) => { calls.push({ route, body: options.body }); },
    }) as never,
  });

  assert.equal(calls.length, 1);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.message, "Slash commands synchronized successfully.");
  assert.deepEqual(entries[0]?.bindings, { commandCount: 37, guildId: "guild" });
});

test("failed slash command synchronization logs the guild and command count", async () => {
  const errors: Array<{ bindings?: Record<string, unknown>; message?: string }> = [];
  const failure = new Error("Discord unavailable");
  const log = {
    info: () => undefined,
    debug: () => undefined,
    error: (bindings: Record<string, unknown>, message: string) => errors.push({ bindings, message }),
  };
  const config = {
    BOT_PROFILE: "debug",
    SKIP_COMMAND_SYNC: false,
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
  };

  await syncGuildApplicationCommands(config as never, log as never, {
    createRest: () => ({ put: async () => { throw failure; } }) as never,
  });

  assert.deepEqual(errors, [{
    bindings: { commandCount: 37, err: failure, guildId: "guild" },
    message: "guild slash command sync failed",
  }]);
});

test("guild slash command synchronization includes module commands in the request body", async () => {
  const entries: Array<{ bindings?: Record<string, unknown>; message?: string }> = [];
  const log = {
    info: (bindings: Record<string, unknown>, message: string) => entries.push({ bindings, message }),
    debug: () => undefined,
    error: () => undefined,
  } satisfies Parameters<typeof syncGuildApplicationCommands>[1];
  const config = {
    BOT_PROFILE: "debug",
    SKIP_COMMAND_SYNC: false,
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
  } satisfies Parameters<typeof syncGuildApplicationCommands>[0];
  const calls: Array<{ route: string; body: Array<{ name: string }> }> = [];
  const moduleCommand = {
    name: "module_command",
    description: "module command",
    type: ApplicationCommandType.ChatInput,
  };

  await syncGuildApplicationCommands(config, log, {
    createRest: () => ({
      put: async (route, options) => {
        calls.push({ route, body: options.body });
      },
    }),
    moduleCommands: [moduleCommand],
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.some((command) => command.name === "module_command"), true);
  assert.equal(calls[0]?.body.length, 38);
  assert.deepEqual(entries[0]?.bindings, { commandCount: 38, guildId: "guild" });
});

test("guild slash command synchronization rejects module commands that duplicate legacy command names", async () => {
  const log = {
    info: () => undefined,
    debug: () => undefined,
    error: () => undefined,
  } satisfies Parameters<typeof syncGuildApplicationCommands>[1];
  const config = {
    BOT_PROFILE: "production",
    SKIP_COMMAND_SYNC: true,
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
  } satisfies Parameters<typeof syncGuildApplicationCommands>[0];

  await assert.rejects(
    syncGuildApplicationCommands(config, log, {
      moduleCommands: [{
        name: "q",
        description: "duplicate",
        type: ApplicationCommandType.ChatInput,
      }],
    }),
    /q/,
  );
});

console.log("syncCommands.spec.ts: all assertions passed");
