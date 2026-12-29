import assert from "node:assert/strict";
import { test } from "node:test";
import { ApplicationCommandType } from "discord.js";
import type { BotContext } from "./context.js";
import { registerClientReadyHandler, warmGuildMembersCacheInBackground } from "./clientReadyHandler.js";
import { buildSlashCommands } from "../commands/buildSlashCommands.js";
import { loadConfig } from "../core/config.js";
import type { FeatureRegistry } from "../core/featureRegistry.js";
import { createRuntimeResourceLifecycle } from "./runtimeLifecycle.js";

test("warmGuildMembersCacheInBackground fetches members without rejecting on failure and logs result", async () => {
  const infos: unknown[][] = [];
  const warns: unknown[][] = [];
  const log = {
    info: (...args: unknown[]) => {
      infos.push(args);
    },
    warn: (...args: unknown[]) => {
      warns.push(args);
    },
  };

  // 成功時: 取得した人数を info ログに残す。
  await warmGuildMembersCacheInBackground(
    {
      id: "guild-1",
      members: {
        fetch: async () => ({ size: 120 }),
      },
    } as never,
    log as never,
  );
  assert.equal(infos.length, 1);
  assert.equal(warns.length, 0);

  // 失敗時: 例外を外へ出さず warn ログに残す。
  await warmGuildMembersCacheInBackground(
    {
      id: "guild-1",
      members: {
        fetch: async () => {
          throw new Error("gateway chunk timeout");
        },
      },
    } as never,
    log as never,
  );
  assert.equal(warns.length, 1);
});

type FakeFeatureRegistry = Pick<
  FeatureRegistry,
  "getSlashCommandDefinitions" | "runOnReady" | "startJobs"
>;

function createReadyTestHarness(options: {
  includeTargetGuild: boolean;
  features: FakeFeatureRegistry;
}) {
  const config: BotContext["config"] = {
    ...loadConfig({
      BOT_PROFILE: "production",
      DISCORD_TOKEN: "token",
      DISCORD_CLIENT_ID: "client",
      GUILD_ID: "guild-1",
      OWNER_ID: "owner",
      ADMIN_ROLE_ID: "admin",
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/l4discord_test",
    }),
    COMMAND_SYNC_DEBOUNCE_MS: 0,
    SKIP_COMMAND_SYNC: true,
    GUILD_MISMATCH_POLICY: "warn",
    SENRYU_ENABLED: false,
    ADHD_WATCHER_ENABLED: false,
    YOUTUBE_PREVIEW_ENABLED: false,
  };
  const logs: Array<{ level: string; fields: Record<string, unknown>; message?: unknown }> = [];
  // logSummary() が後から書き換える配列を記録時点の内容で固定するため、値ごと複製する。
  const cloneFields = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(cloneFields);
    }
    if (value instanceof Error || value instanceof Date) {
      return value;
    }
    if (typeof value === "object" && value !== null) {
      const cloned: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        cloned[key] = cloneFields(entry);
      }
      return cloned;
    }
    return value;
  };
  const toFields = (fields: unknown): Record<string, unknown> => {
    const cloned = cloneFields(fields);
    return typeof cloned === "object" && cloned !== null
      ? cloned as Record<string, unknown>
      : {};
  };
  const pushLog = (level: string, fields?: unknown, message?: unknown): void => {
    logs.push({ level, fields: toFields(fields), message });
  };
  const log = {
    debug(fields: unknown, message?: string) {
      pushLog("debug", fields, message);
    },
    info(fields: unknown, message?: string) {
      pushLog("info", fields, message);
    },
    warn(fields: unknown, message?: string) {
      pushLog("warn", fields, message);
    },
    error(fields: unknown, message?: string) {
      pushLog("error", fields, message);
    },
  };
  const guild = {
    id: config.GUILD_ID,
    name: "target guild",
    members: { fetch: async () => ({ size: 0 }) },
  };
  const guildCache = new Map<string, unknown>();
  if (options.includeTargetGuild) {
    guildCache.set(config.GUILD_ID, guild);
  }
  let readyHandler: (() => Promise<void>) | undefined;
  const client: {
    user: { id: string; tag: string } | null;
    users: { cache: { size: number } };
    guilds: { cache: Map<string, unknown> };
    once(event: string, handler: () => Promise<void>): void;
  } = {
    user: { id: "bot-1", tag: "bot#0001" },
    users: { cache: { size: 0 } },
    guilds: { cache: guildCache },
    once(event, handler) {
      if (event === "clientReady") {
        readyHandler = handler;
      }
    },
  };
  const context = {
    config,
    log,
    client,
    vcTemp: {
      restoreFromDatabase: async (_guildId: string): Promise<void> => {},
      startSweep: (): void => {},
    },
    features: options.features,
  };
  const lifecycle = createRuntimeResourceLifecycle({
    vcTemp: { stopSweep: () => undefined },
    client: { destroy: () => undefined },
  });
  const utilitiesBundle = {
    expansions: {
      reconcile: async () => undefined,
      reconcileIncomplete: async () => undefined,
    },
  };
  const ctx = context as BotContext;
  registerClientReadyHandler(ctx, lifecycle, utilitiesBundle);
  assert.ok(readyHandler);
  return {
    logs,
    lifecycle,
    runReady: () => readyHandler!(),
  };
}

test("clientReady runs feature onReady through StartupReport, reports failures, and starts feature jobs", async () => {
  const calls: string[] = [];
  const features: FakeFeatureRegistry = {
    getSlashCommandDefinitions: () => [],
    async runOnReady(runStep) {
      calls.push("runOnReady");
      assert.ok(runStep);
      await runStep("broken", async () => {
        throw new Error("ready boom");
      });
    },
    startJobs() {
      calls.push("startJobs");
    },
  };
  const harness = createReadyTestHarness({ includeTargetGuild: true, features });

  try {
    await harness.runReady();

    assert.deepEqual(calls, ["runOnReady", "startJobs"]);
    const taskFailure = harness.logs.find(
      (entry) => entry.message === "startup task failed"
        && entry.fields.component === "feature ready: broken",
    );
    assert.ok(taskFailure);
    assert.equal((taskFailure.fields.err as Error).message, "ready boom");
    const summary = harness.logs.find(
      (entry) => entry.message === "Startup reconciliation completed with issues.",
    );
    assert.ok(summary);
    assert.equal(
      (summary.fields.failedComponents as string[]).includes("feature ready: broken"),
      true,
    );
  } finally {
    await harness.lifecycle.shutdown();
  }
});

test("clientReady passes module commands to slash command sync after logging the startup summary", async () => {
  const features: FakeFeatureRegistry = {
    getSlashCommandDefinitions(profile) {
      assert.equal(profile, "production");
      return [{ name: "module_command", description: "module command", type: ApplicationCommandType.ChatInput }];
    },
    async runOnReady(runStep) {
      assert.ok(runStep);
      await runStep("first", async () => undefined);
    },
    startJobs() {},
  };
  const harness = createReadyTestHarness({ includeTargetGuild: true, features });

  try {
    await harness.runReady();

    const summaryIndex = harness.logs.findIndex(
      (entry) => typeof entry.message === "string"
        && entry.message.startsWith("Startup reconciliation completed"),
    );
    const syncIndex = harness.logs.findIndex(
      (entry) => entry.message === "Slash command synchronization skipped.",
    );
    assert.ok(summaryIndex >= 0);
    assert.ok(syncIndex > summaryIndex);
    const summary = harness.logs[summaryIndex];
    assert.ok(summary);
    assert.equal(summary.fields.completedCount, 2);
    assert.equal(
      (summary.fields.failedComponents as string[]).includes("feature ready: first"),
      false,
    );
    const sync = harness.logs[syncIndex];
    assert.ok(sync);
    assert.equal(sync.fields.commandCount, buildSlashCommands("production").length + 1);
    const details = harness.logs.find(
      (entry) => entry.message === "slash command synchronization details",
    );
    assert.ok(details);
    assert.equal((details.fields.names as string[]).includes("module_command"), true);
  } finally {
    await harness.lifecycle.shutdown();
  }
});

test("clientReady starts feature jobs even when the target guild is missing under warn policy", async () => {
  const calls: string[] = [];
  const features: FakeFeatureRegistry = {
    getSlashCommandDefinitions: () => [],
    async runOnReady() {
      calls.push("runOnReady");
    },
    startJobs() {
      calls.push("startJobs");
    },
  };
  const harness = createReadyTestHarness({ includeTargetGuild: false, features });

  try {
    await harness.runReady();

    assert.deepEqual(calls, ["startJobs"]);
    const guildError = harness.logs.find(
      (entry) => entry.message === "bot is not a member of GUILD_ID",
    );
    assert.ok(guildError);
  } finally {
    await harness.lifecycle.shutdown();
  }
});

test("clientReady skips command sync and feature jobs when shutdown starts during feature runOnReady", async () => {
  const calls: string[] = [];
  const readyLifecycle: { shutdown?: () => Promise<void> } = {};
  const features: FakeFeatureRegistry = {
    getSlashCommandDefinitions: () => [],
    async runOnReady(runStep) {
      calls.push("runOnReady");
      assert.ok(runStep);
      await runStep("stopping", async () => {
        await readyLifecycle.shutdown?.();
      });
    },
    startJobs() {
      calls.push("startJobs");
    },
  };
  const harness = createReadyTestHarness({ includeTargetGuild: true, features });
  readyLifecycle.shutdown = () => harness.lifecycle.shutdown();

  try {
    await harness.runReady();

    assert.equal(harness.lifecycle.isClosed(), true);
    assert.deepEqual(calls, ["runOnReady"]);
    const syncLogs = harness.logs.filter(
      (entry) => entry.message === "Slash command synchronization skipped.",
    );
    assert.deepEqual(syncLogs, []);
  } finally {
    await harness.lifecycle.shutdown();
  }
});
