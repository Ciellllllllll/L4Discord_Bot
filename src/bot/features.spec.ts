import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import { buildSlashCommands } from "../commands/buildSlashCommands.js";
import { loadConfig } from "../core/config.js";
import { createFeatureRegistry } from "../core/featureRegistry.js";
import type { BotContextDeps } from "./context.js";
import { FEATURE_MODULES } from "./features.js";

// 機能モジュールが受け取る依存の最小モック。BotContextDeps の全項目を揃えることで、
// 依存の追加時に渡し忘れを型検査で検出する。
function createBotContextDeps(
  config: BotContextDeps["config"],
  log: BotContextDeps["log"],
): BotContextDeps {
  return {
    config,
    log,
    db: {} as BotContextDeps["db"],
    ticketDb: {} as BotContextDeps["ticketDb"],
    aiHistoryDb: {} as BotContextDeps["aiHistoryDb"],
    automodDb: {} as BotContextDeps["automodDb"],
    mainPgPool: {} as BotContextDeps["mainPgPool"],
    messageLogPgPool: {} as BotContextDeps["messageLogPgPool"],
    messageAttachmentPgPool: {} as BotContextDeps["messageAttachmentPgPool"],
    vcTimePgPool: {} as BotContextDeps["vcTimePgPool"],
    client: {} as BotContextDeps["client"],
    aiRouter: {} as BotContextDeps["aiRouter"],
    vcRanking: { getRanking: async () => [] },
    vcTemp: {} as BotContextDeps["vcTemp"],
    cancelPendingModmailReplies: async () => undefined,
    linkAppealToDetecterIncident: async () => undefined,
    translateYouTubeWatcherPreview: async () => ({ translations: {} }),
    ticketUsageQueries: {
      listModmailUsageCounts: async () => [],
      listAppealUsageCounts: async () => [],
    },
    wrappedLegacyQueries: {
      queryLegacyMessageStatsRows: async () => [],
      queryLegacyMessageRankCountRows: async () => [],
      queryYearlyServerVoiceSecondsRows: async () => [],
      queryYearlyUserVoiceSessionRows: async () => [],
      queryTopUserStampUsageRows: async () => [],
      queryUserSenryuCountInRange: async () => undefined,
      queryUserTimeoutIncidentCountInRange: async () => undefined,
    },
  };
}

test("feature module commands do not collide with legacy commands in both profiles", () => {
  for (const profile of ["production", "debug"] as const) {
    const config = loadConfig({
      BOT_PROFILE: profile,
      DISCORD_TOKEN: "token",
      DISCORD_CLIENT_ID: "client",
      GUILD_ID: "guild-1",
      OWNER_ID: "owner",
      ADMIN_ROLE_ID: "admin",
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/l4discord_test",
    });
    const registry = createFeatureRegistry(
      FEATURE_MODULES,
      createBotContextDeps(config, pino({ level: "silent" })),
    );

    const commands = buildSlashCommands(
      profile,
      registry.getSlashCommandDefinitions(profile),
    );
    const names = commands.map((command) => command.name);

    assert.equal(new Set(names).size, names.length);
  }
});
