import { REST, Routes, type RESTPostAPIApplicationCommandsJSONBody } from "discord.js";
import { buildSlashCommands } from "../commands/buildSlashCommands.js";
import type { AppConfig } from "../core/config.js";
import { getReleaseBundleForLog } from "../core/releaseVersions.js";

type CommandSyncConfig = Pick<
  AppConfig,
  "BOT_PROFILE" | "SKIP_COMMAND_SYNC" | "DISCORD_TOKEN" | "DISCORD_CLIENT_ID" | "GUILD_ID"
>;

type CommandSyncLog = {
  info(fields: Record<string, unknown>, message: string): void;
  debug(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
};

type CommandSyncRest = {
  put(
    route: string,
    options: { body: RESTPostAPIApplicationCommandsJSONBody[] },
  ): Promise<unknown>;
};

type CommandSyncDependencies = {
  createRest?(token: string): CommandSyncRest;
  moduleCommands?: readonly RESTPostAPIApplicationCommandsJSONBody[];
};

export async function syncGuildApplicationCommands(
  config: CommandSyncConfig,
  log: CommandSyncLog,
  dependencies: CommandSyncDependencies = {},
): Promise<void> {
  const body = buildSlashCommands(config.BOT_PROFILE, dependencies.moduleCommands ?? []);
  const names = body.map((c) => c.name);

  if (config.SKIP_COMMAND_SYNC) {
    log.info(
      { commandCount: names.length, guildId: config.GUILD_ID, reason: "SKIP_COMMAND_SYNC" },
      "Slash command synchronization skipped.",
    );
    log.debug({ names, release: getReleaseBundleForLog() }, "slash command synchronization details");
    return;
  }

  const rest = dependencies.createRest?.(config.DISCORD_TOKEN) ?? new REST({ version: "10" }).setToken(config.DISCORD_TOKEN);
  try {
    await rest.put(Routes.applicationGuildCommands(config.DISCORD_CLIENT_ID, config.GUILD_ID), {
      body,
    });
    log.info(
      {
        guildId: config.GUILD_ID,
        commandCount: names.length,
      },
      "Slash commands synchronized successfully.",
    );
    log.debug({ guildId: config.GUILD_ID, names, release: getReleaseBundleForLog() }, "slash command synchronization details");
  } catch (err) {
    log.error({ err, guildId: config.GUILD_ID, commandCount: names.length }, "guild slash command sync failed");
  }
}
