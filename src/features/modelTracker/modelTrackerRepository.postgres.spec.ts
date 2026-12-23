import assert from "node:assert/strict";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { ensurePostgresModelTrackerSchema, PostgresModelTrackerRepository } from "./modelTrackerRepository.js";
import type { TrackedModel } from "./modelTrackerTypes.js";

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

async function run(): Promise<void> {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "modelTrackerRepository.postgres.spec.ts");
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
