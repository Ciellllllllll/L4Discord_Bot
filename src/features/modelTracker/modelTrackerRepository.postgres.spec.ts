import assert from "node:assert/strict";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import {
  ensurePostgresModelTrackerSchema,
  PostgresModelTrackerRepository,
} from "./modelTrackerRepository.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { scanModelTracker, type ModelTrackerWatcherDeps } from "./modelTrackerWatcher.js";

type Pool = Awaited<ReturnType<typeof createPgPool>>;

function trackedModel(vendor: string, modelId: string): TrackedModel {
  return { key: `${vendor}:${modelId}`, vendor, modelId, name: null, url: null };
}

async function assertNotificationRules(repo: PostgresModelTrackerRepository): Promise<void> {
  const existing = trackedModel("google", "gemini-4-neon");
  const leaked = trackedModel("google", "gemini-4-titanium");

  // 初回の取得は、既存のモデルを記録するだけで通知しない
  assert.deepEqual(await repo.recordSourceModels("openrouter", [existing]), []);

  // 2回目以降は、まだ見ていないモデルだけを返す
  assert.deepEqual(await repo.recordSourceModels("openrouter", [existing, leaked]), [leaked]);
  assert.deepEqual(await repo.recordSourceModels("openrouter", [existing, leaked]), []);

  // 別の情報源の初回は、その情報源だけのモデルがあっても通知しない
  const onlyInModelsDev = trackedModel("anthropic", "claude-opus-5-6");
  assert.deepEqual(await repo.recordSourceModels("models-dev", [onlyInModelsDev]), []);

  // 別の情報源で先に見つかったモデルは、後から出ても通知しない
  const newModel = trackedModel("openai", "gpt-6-4");
  assert.deepEqual(await repo.recordSourceModels("models-dev", [leaked, newModel]), [newModel]);

  // 一覧から一度消えて再び出たモデルも、通知しない
  assert.deepEqual(await repo.recordSourceModels("openrouter", []), []);
  assert.deepEqual(await repo.recordSourceModels("openrouter", [existing]), []);
}

async function assertSettings(repo: PostgresModelTrackerRepository): Promise<void> {
  await repo.setChannel("guild-1", "channel-1");
  await repo.setChannel("guild-1", "channel-2");
  await repo.setVendorRole("guild-1", "google", "role-google");
  await repo.setVendorRole("guild-1", "other", "role-other");
  await repo.setVendorRole("guild-1", "other", null);

  const settings = await repo.listSettings();
  assert.equal(settings.length, 1);
  assert.equal(settings[0]!.channelId, "channel-2");
  assert.deepEqual([...settings[0]!.vendorRoles], [["google", "role-google"]]);

  // 通知を止めても、ロールの設定は残る
  assert.equal(await repo.disable("guild-1"), true);
  assert.deepEqual(await repo.listSettings(), []);
  assert.deepEqual([...await repo.getVendorRoles("guild-1")], [["google", "role-google"]]);
}

/**
 * 通知の送信に失敗したモデルは、次の確認でもう一度送られる。
 * ロールのメンションはカードと同じメッセージに入るので、送り直しても重ならない。
 */
async function assertFailedNotificationIsRetried(pool: Pool): Promise<void> {
  // 1回目の送信だけ失敗するチャンネル。届いたメッセージと、その中のメンションを数える
  let sendCount = 0;
  const sentCards: unknown[] = [];
  const sentMentions: unknown[] = [];
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send(payload: unknown) {
      sendCount += 1;
      if (sendCount === 1) {
        throw new Error("Missing Permissions");
      }
      sentCards.push(payload);
      if (JSON.stringify(payload).includes("<@&role-xai>")) {
        sentMentions.push(payload);
      }
    },
  };
  const ctx = {
    mainPgPool: pool,
    client: { channels: { fetch: async () => channel } },
    log: { info() {}, warn() {} },
  } as unknown as ModelTrackerWatcherDeps;

  let models = [trackedModel("xai", "grok-5")];
  const source: ModelTrackerSource = {
    id: "retry-source",
    label: "Retry",
    badge: "テスト",
    fetchModels: async () => models,
  };
  const signal = new AbortController().signal;
  const repo = new PostgresModelTrackerRepository(pool);
  await repo.setChannel("guild-retry", "channel-retry");
  await repo.setVendorRole("guild-retry", "xai", "role-xai");

  // 初回は記録だけ。2回目で新しいモデルを見つけるが、カードの送信に失敗する
  await scanModelTracker(ctx, signal, [source]);
  models = [...models, trackedModel("xai", "grok-6")];
  await scanModelTracker(ctx, signal, [source]);
  assert.equal(sendCount, 1);
  assert.equal(sentCards.length, 0);
  assert.equal(sentMentions.length, 0);

  // 次の確認で、カードとメンションが1回ずつ送られ、その後はもう送らない
  await scanModelTracker(ctx, signal, [source]);
  assert.equal(sentCards.length, 1);
  assert.equal(sentMentions.length, 1);
  await scanModelTracker(ctx, signal, [source]);
  assert.equal(sentCards.length, 1);
  assert.equal(sentMentions.length, 1);
}

/** 通知先チャンネルが削除されていたら、そのモデルは送り直さない。 */
async function assertDeletedChannelIsNotRetried(pool: Pool): Promise<void> {
  // 最初はチャンネルが削除済み（Unknown Channel）。その後は見つかるようにして、送り直しが無いことを確かめる
  let isDeleted = true;
  const sentPayloads: unknown[] = [];
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send(payload: unknown) {
      sentPayloads.push(payload);
    },
  };
  const ctx = {
    mainPgPool: pool,
    client: {
      channels: {
        async fetch() {
          if (isDeleted) {
            throw Object.assign(new Error("Unknown Channel"), { code: 10_003, status: 404 });
          }
          return channel;
        },
      },
    },
    log: { info() {}, warn() {} },
  } as unknown as ModelTrackerWatcherDeps;

  let models = [trackedModel("meta", "llama-6")];
  const source: ModelTrackerSource = {
    id: "deleted-channel-source",
    label: "Deleted",
    badge: "テスト",
    fetchModels: async () => models,
  };
  const signal = new AbortController().signal;
  await new PostgresModelTrackerRepository(pool).setChannel("guild-retry", "channel-deleted");

  // 初回は記録だけ。2回目の新しいモデルは、チャンネルが無いので送れない
  await scanModelTracker(ctx, signal, [source]);
  models = [...models, trackedModel("meta", "llama-7")];
  await scanModelTracker(ctx, signal, [source]);

  // チャンネルが見つかるようになっても、削除されていた間のモデルは送り直さない
  isDeleted = false;
  await scanModelTracker(ctx, signal, [source]);
  assert.equal(sentPayloads.length, 0);
}

async function run(): Promise<void> {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "modelTrackerRepository.postgres.spec.ts",
  );
  if (!connectionString) {
    return;
  }

  const schemaName = `model_tracker_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  try {
    await ensurePostgresModelTrackerSchema(pool);
    const repo = new PostgresModelTrackerRepository(pool);
    await assertNotificationRules(repo);
    await assertSettings(repo);
    await assertFailedNotificationIsRetried(pool);
    await assertDeletedChannelIsNotRetried(pool);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await pool.end();
  }
}

void run()
  .then(() => {
    console.log("modelTrackerRepository.postgres.spec.ts: all available assertions passed");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
