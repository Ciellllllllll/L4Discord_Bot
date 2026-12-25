import assert from "node:assert/strict";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import {
  ensurePostgresModelTrackerSchema,
  migratePostgresModelTrackerReleases,
  PostgresModelTrackerRepository,
} from "./modelTrackerRepository.js";
import { INFERENCE_CODE_SOURCE_ID } from "./inferenceCodeSource.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { scanModelTracker, type ModelTrackerWatcherDeps } from "./modelTrackerWatcher.js";

type Pool = Awaited<ReturnType<typeof createPgPool>>;

function trackedModel(vendor: string, modelId: string): TrackedModel {
  return { key: `${vendor}:${modelId}`, vendor, modelId, name: null, url: null };
}

async function assertNotificationRules(repo: PostgresModelTrackerRepository): Promise<void> {
  const existing = trackedModel("google", "gemini-4-neon");
  const leaked = trackedModel("google", "gemini-4-titanium");
  const record = async (sourceId: string, models: readonly TrackedModel[]) => (
    repo.recordSourceModels(sourceId, models, await repo.hasBaseline(sourceId))
  );

  // 初回の取得は、既存のモデルを記録するだけで通知しない
  assert.deepEqual(await record("openrouter", [existing]), []);

  // 2回目以降は、まだ見ていないモデルだけを返す
  assert.deepEqual(await record("openrouter", [existing, leaked]), [leaked]);
  assert.deepEqual(await record("openrouter", [existing, leaked]), []);

  // 別の情報源の初回は、その情報源だけのモデルがあっても通知しない
  const onlyInModelsDev = trackedModel("anthropic", "claude-opus-5-6");
  assert.deepEqual(await record("models-dev", [onlyInModelsDev]), []);

  // 別の情報源で先に見つかったモデルは、後から出ても通知しない
  const newModel = trackedModel("openai", "gpt-6-4");
  assert.deepEqual(await record("models-dev", [leaked, newModel]), [newModel]);

  // 一覧から一度消えて再び出たモデルも、通知しない
  assert.deepEqual(await record("openrouter", []), []);
  assert.deepEqual(await record("openrouter", [existing]), []);
}

async function assertSettings(repo: PostgresModelTrackerRepository): Promise<void> {
  await repo.setChannel("guild-1", "channel-1");
  await repo.setChannel("guild-1", "channel-2");
  await repo.setVendorRole("guild-1", "google", "role-google");
  await repo.setVendorRole("guild-1", "other", "role-other");
  await repo.setVendorRole("guild-1", "other", null);

  // ほかのサーバーの設定は返さない
  await repo.setChannel("guild-2", "channel-3");
  assert.deepEqual(await repo.getSetting("guild-1"), {
    guildId: "guild-1",
    channelId: "channel-2",
    vendorRoles: new Map([["google", "role-google"]]),
  });

  // 通知を止めても、ロールの設定は残る
  assert.equal(await repo.disable("guild-1"), true);
  assert.equal(await repo.getSetting("guild-1"), null);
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
    config: { GUILD_ID: "guild-retry" },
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
  await scanModelTracker(ctx, signal, [source], [source]);
  models = [...models, trackedModel("xai", "grok-6")];
  await scanModelTracker(ctx, signal, [source], [source]);
  assert.equal(sendCount, 1);
  assert.equal(sentCards.length, 0);
  assert.equal(sentMentions.length, 0);

  // 次の確認で、カードとメンションが1回ずつ送られ、その後はもう送らない
  await scanModelTracker(ctx, signal, [source], [source]);
  assert.equal(sentCards.length, 1);
  assert.equal(sentMentions.length, 1);
  await scanModelTracker(ctx, signal, [source], [source]);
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
    config: { GUILD_ID: "guild-retry" },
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
  await scanModelTracker(ctx, signal, [source], [source]);
  models = [...models, trackedModel("meta", "llama-7")];
  await scanModelTracker(ctx, signal, [source], [source]);

  // チャンネルが見つかるようになっても、削除されていた間のモデルは送り直さない
  isDeleted = false;
  await scanModelTracker(ctx, signal, [source], [source]);
  assert.equal(sentPayloads.length, 0);
}

/** LEAK で知らせたモデルが公開済みの一覧に載ったら、LEAK の投稿への返信で1回だけ知らせる。 */
async function assertReleaseRepliesToLeak(pool: Pool): Promise<void> {
  type SentMessage = { text: string; replyTo: string | null };
  const sent: SentMessage[] = [];
  let shouldFail = false;
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send(payload: { reply?: { messageReference: string } }) {
      if (shouldFail) {
        throw new Error("Service Unavailable");
      }
      const replyTo = payload.reply?.messageReference ?? null;
      sent.push({ text: JSON.stringify(payload), replyTo });
      return { id: `message-${sent.length}` };
    },
  };
  const ctx = {
    config: { GUILD_ID: "guild-retry" },
    mainPgPool: pool,
    client: { channels: { fetch: async () => channel } },
    log: { info() {}, warn() {} },
  } as unknown as ModelTrackerWatcherDeps;
  await new PostgresModelTrackerRepository(pool).setChannel("guild-retry", "channel-release");

  // baselineLeak は初回の記録だけで、LEAK の投稿が無いモデル
  const baselineLeak = trackedModel("google", "gemini-9-neon");
  let released = [trackedModel("google", "gemini-8")];
  let leaked = [baselineLeak];
  let candidates: TrackedModel[] = [];
  const fakeSource = (
    id: string,
    stage: "leak" | "release",
    fetchModels: () => TrackedModel[],
  ): ModelTrackerSource => ({
    id,
    label: id,
    badge: stage,
    stage,
    fetchModels: async () => fetchModels(),
  });
  const sources = [
    fakeSource("release-source", "release", () => released),
    fakeSource("leak-source", "leak", () => leaked),
    fakeSource(INFERENCE_CODE_SOURCE_ID, "leak", () => candidates),
  ];
  const scan = (scanSources = sources) => (
    scanModelTracker(ctx, new AbortController().signal, scanSources, sources)
  );
  await scan();
  assert.equal(sent.length, 0);

  // LEAK を情報源ごとに知らせる。qwen-9 は、対応コードから見つかる「版番号までの名前」
  const leakedGemini = trackedModel("google", "gemini-9-titanium");
  leaked = [...leaked, leakedGemini, trackedModel("google", "gemma-9-1b")];
  candidates = [trackedModel("qwen", "qwen-9")];
  await scan();
  assert.deepEqual(sent.map(({ replyTo }) => replyTo), [null, null]);

  // 正式公開の送信に失敗したら、次の確認で送り直す
  // クォータの gemma-9-1b は、大きさの違う gemma-9-4b の公開では知らせない
  const otherSize = trackedModel("google", "gemma-9-4b");
  released = [...released, leakedGemini, trackedModel("qwen", "qwen9-max"), otherSize];
  shouldFail = true;
  await scan();
  assert.equal(sent.length, 2);
  shouldFail = false;
  await scan();
  const releases = sent.filter(({ text }) => text.includes("正式公開"));
  assert.deepEqual(releases.map(({ replyTo }) => replyTo).sort(), ["message-1", "message-2"]);
  assert.ok(releases.every(({ text }) => !text.includes("gemma-9-4b")));
  assert.equal(sent.length, 5);

  // 同じモデルの正式公開は1回だけ。LEAK の投稿が無いモデルは、返信にせずに知らせる
  await scan();
  assert.equal(sent.length, 5);
  released = [...released, baselineLeak];
  await scan();
  assert.equal(sent.length, 6);
  assert.equal(sent[5]!.replyTo, null);
  assert.ok(sent[5]!.text.includes("正式公開"));

  // LEAK と公開済みの一覧を別々の回に確認しても、正式公開を LEAK への返信で知らせる
  const splitLeak = trackedModel("google", "gemini-9-xenon");
  leaked = [...leaked, splitLeak];
  await scan(sources.filter(({ stage }) => stage === "leak"));
  assert.equal(sent.length, 7);
  released = [...released, splitLeak];
  await scan(sources.filter(({ stage }) => stage === "release"));
  assert.equal(sent.length, 8);
  assert.equal(sent[7]!.replyTo, "message-7");

  // 会社不明（other）のモデルは、別会社で同じ ID が既にあると通知せず記録だけ残す
  const knownByVendor = await new PostgresModelTrackerRepository(pool).findOtherKeysKnownByVendor([
    "other:gemini-9-xenon",
    "other:big-pickle",
  ]);
  assert.deepEqual([...knownByVendor], ["other:gemini-9-xenon"]);

  const recordedGoogle = await new PostgresModelTrackerRepository(pool)
    .listRecordedModelsByVendors(["google"]);
  assert.ok(recordedGoogle.some((model) => model.key === "google:gemini-9-xenon"));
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
    await migratePostgresModelTrackerReleases(pool);
    const repo = new PostgresModelTrackerRepository(pool);
    await assertNotificationRules(repo);
    await assertSettings(repo);
    await assertFailedNotificationIsRetried(pool);
    await assertDeletedChannelIsNotRetried(pool);
    await assertReleaseRepliesToLeak(pool);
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
