import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import type pino from "pino";
import { createPostgresTicketKysely } from "../core/db/kysely.js";
import { createPgPool } from "../core/db/postgres.js";
import { ensurePostgresTicketDatabaseSchema } from "../features/tickets/ticketDbSchema.js";
import { listTicketUsageSummaries } from "../features/tickets/ticketUsageStats.js";
import { getOptionalPostgresTestUrl } from "../test/postgresTestEnv.js";
import { botTicketUsageQueries } from "./ticketUsageWiring.js";

const connectionString =
  getOptionalPostgresTestUrl("TEST_DATABASE_URL", "ticketUsageWiring.postgres.spec.ts") ??
  getOptionalPostgresTestUrl("DATABASE_URL", "ticketUsageWiring.postgres.spec.ts");

describe("ticketUsageWiring PostgreSQL integration", { skip: !connectionString }, () => {
  it("modmail_threads と appeals の集計をギルド単位で合算し並び順と上限を守る", async () => {
    const schema = `ticket_usage_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pool = await createPgPool(connectionString!, schema);
    const ticketDb = createPostgresTicketKysely({ connectionString: connectionString!, schema });
    const fakeLog = { warn: () => undefined } as unknown as pino.Logger;

    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await pool.query(`SET search_path TO "${schema}"`);
      await ensurePostgresTicketDatabaseSchema(pool);

      // 対象ギルドと別ギルドの ModMail / Appeal 行を投入する
      await pool.query(`
        INSERT INTO modmail_threads (id, guild_id, user_id, status, created_at)
        VALUES
          ('m1', 'g1', 'u1', 'open', '2026-01-10T00:00:00.000Z'),
          ('m2', 'g1', 'u1', 'closed', '2026-01-12T00:00:00.000Z'),
          ('m3', 'g1', 'u2', 'open', '2026-01-15T00:00:00.000Z'),
          ('m4', 'g1', 'u2', 'closed', '2026-01-16T00:00:00.000Z'),
          ('m5', 'g1', 'u2', 'closed', '2026-01-17T00:00:00.000Z'),
          ('m-other', 'g2', 'u1', 'open', '2026-02-01T00:00:00.000Z');

        INSERT INTO appeals (
          id, code, guild_id, user_id, punishment_type, timeout_start, timeout_end, status, created_at, updated_at
        )
        VALUES
          ('a1', 'AP-000001', 'g1', 'u1', 'timeout', 1, 2, 'pending', '2026-01-20T00:00:00.000Z', '2026-01-20T00:00:00.000Z'),
          ('a2', 'AP-000002', 'g1', 'u3', 'timeout', 1, 2, 'pending', '2026-01-25T00:00:00.000Z', '2026-01-25T00:00:00.000Z'),
          ('a-other', 'AP-000003', 'g2', 'u3', 'timeout', 1, 2, 'pending', '2026-02-02T00:00:00.000Z', '2026-02-02T00:00:00.000Z');
      `);

      const ctx = {
        ticketDb,
        log: fakeLog,
        ticketUsageQueries: botTicketUsageQueries,
      };

      const rows = await listTicketUsageSummaries(ctx, "g1", 10);
      assert.equal(rows.length, 3);

      // u1 (total=3, last=2026-01-20) は u2 (total=3, last=2026-01-17) より新しいので先頭になる
      assert.equal(rows[0]?.userId, "u1");
      assert.equal(rows[0]?.modmailCount, 2);
      assert.equal(rows[0]?.appealCount, 1);
      assert.equal(rows[0]?.totalCount, 3);
      assert.equal(new Date(rows[0]!.lastUsedAt!).toISOString(), "2026-01-20T00:00:00.000Z");

      assert.equal(rows[1]?.userId, "u2");
      assert.equal(rows[1]?.modmailCount, 3);
      assert.equal(rows[1]?.appealCount, 0);
      assert.equal(rows[1]?.totalCount, 3);
      assert.equal(new Date(rows[1]!.lastUsedAt!).toISOString(), "2026-01-17T00:00:00.000Z");

      assert.equal(rows[2]?.userId, "u3");
      assert.equal(rows[2]?.modmailCount, 0);
      assert.equal(rows[2]?.appealCount, 1);
      assert.equal(rows[2]?.totalCount, 1);
      assert.equal(new Date(rows[2]!.lastUsedAt!).toISOString(), "2026-01-25T00:00:00.000Z");

      const limited = await listTicketUsageSummaries(ctx, "g1", 2);
      assert.deepEqual(
        limited.map((row) => row.userId),
        ["u1", "u2"],
      );
    } finally {
      await ticketDb.destroy().catch(() => undefined);
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end();
    }
  });
});
