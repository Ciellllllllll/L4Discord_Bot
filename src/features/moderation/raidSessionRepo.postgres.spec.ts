import assert from "node:assert/strict";
import { test } from "node:test";
import { OverwriteType } from "discord.js";
import { createPostgresAutomoderationKysely } from "../../core/db/kysely.js";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import { applyPostgresMigrations } from "../../core/db/postgresMigrations.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import {
  ensurePostgresAutomoderationSchema,
  ensurePostgresRaidSessionSchema,
} from "./automodSchema.js";
import {
  deleteRaidSession,
  getRaidSession,
  updateRaidSessionState,
  upsertRaidSession,
} from "./raidSessionRepo.js";

test("raid_sessions migration adds table onto v1-only automod schema and supports CRUD", async () => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "raidSessionRepo.postgres.spec.ts",
  );
  if (!connectionString) return;

  const schema = `raid_sessions_test_${process.pid}_${Date.now()}`;
  const adminPool = await createPgPool(connectionString);
  const pool = await createPgPool(connectionString, schema);
  const automodDb = createPostgresAutomoderationKysely({ connectionString, schema });

  try {
    // version 1 だけ適用済みの既存本番 DB を再現する。
    await applyPostgresMigrations(pool, [
      { version: 1, name: "automod_initial", apply: ensurePostgresAutomoderationSchema },
    ]);

    const beforeV2 = await adminPool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'raid_sessions'
       ) AS exists`,
      [schema],
    );
    assert.equal(beforeV2.rows[0]?.exists, false);

    // version 2 を追加して適用すると raid_sessions 表が作られる。
    await applyPostgresMigrations(pool, [
      { version: 1, name: "automod_initial", apply: ensurePostgresAutomoderationSchema },
      { version: 2, name: "raid_sessions", apply: ensurePostgresRaidSessionSchema },
    ]);

    const afterV2 = await adminPool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'raid_sessions'
       ) AS exists`,
      [schema],
    );
    assert.equal(afterV2.rows[0]?.exists, true);

    // 保存・取得・更新・削除が PostgreSQL 上で正しく動く。
    const startedAt = new Date("2026-05-01T10:00:00.000Z");
    await upsertRaidSession(automodDb, {
      guildId: "guild-pg-1",
      phase: "active",
      startedAt,
      startedBy: "admin-pg-1",
      invitesWerePaused: false,
      permissionSnapshot: {
        channels: {
          "ch-1": {
            overwrites: [
              {
                id: "guild-pg-1",
                type: OverwriteType.Role,
                existed: true,
                allow: "2048",
                deny: "0",
              },
            ],
          },
        },
      },
    });

    const loaded = await getRaidSession(automodDb, "guild-pg-1");
    assert.ok(loaded);
    assert.equal(loaded.guildId, "guild-pg-1");
    assert.equal(loaded.phase, "active");
    assert.equal(loaded.startedAt.getTime(), startedAt.getTime());
    assert.equal(loaded.startedBy, "admin-pg-1");
    assert.equal(loaded.invitesWerePaused, false);
    assert.deepEqual(loaded.permissionSnapshot, {
      channels: {
        "ch-1": {
          overwrites: [
            {
              id: "guild-pg-1",
              type: OverwriteType.Role,
              existed: true,
              allow: "2048",
              deny: "0",
            },
          ],
        },
      },
    });

    await updateRaidSessionState(automodDb, "guild-pg-1", "restoring", {
      channels: {},
      invitesRestored: true,
    });
    const updated = await getRaidSession(automodDb, "guild-pg-1");
    assert.ok(updated);
    assert.equal(updated.phase, "restoring");
    assert.equal(updated.permissionSnapshot.invitesRestored, true);

    await deleteRaidSession(automodDb, "guild-pg-1");
    assert.equal(await getRaidSession(automodDb, "guild-pg-1"), null);
  } finally {
    await automodDb.destroy();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schema)} CASCADE`);
    await adminPool.end();
  }
});
