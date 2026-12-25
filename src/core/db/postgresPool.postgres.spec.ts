import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { createPgPool } from "./postgres.js";

const LOG_WAIT_ATTEMPTS = 50;
const LOG_WAIT_INTERVAL_MS = 50;

test("createPgPool logs when an idle backend is terminated and serves the next query", async () => {
  const connectionString = getOptionalPostgresTestUrl("TEST_DATABASE_URL", "postgresPool.postgres.spec.ts");
  if (!connectionString) return;

  // 警告ログの内容を確認できるよう、pino の出力を配列に集める。
  const logLines: string[] = [];
  const log = pino({ level: "warn" }, {
    write: (line: string) => {
      logLines.push(line);
    },
  });
  const adminPool = await createPgPool(connectionString);
  const pool = await createPgPool(connectionString, undefined, log);
  try {
    // プールが保持しているアイドル接続を特定し、管理者接続から切断する。
    const result = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const pid = result.rows[0]?.pid;
    assert.ok(pid);
    const terminated = await adminPool.query<{ terminated: boolean }>(
      "SELECT pg_terminate_backend($1) AS terminated",
      [pid],
    );
    assert.equal(terminated.rows[0]?.terminated, true);

    // 切断の通知は非同期に届くため、警告ログが出るまで待つ。
    for (let attempt = 0; attempt < LOG_WAIT_ATTEMPTS && logLines.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, LOG_WAIT_INTERVAL_MS));
    }
    assert.equal(logLines.length, 1);
    const logged = JSON.parse(logLines[0]!) as { msg: string; err?: { message?: string; code?: string } };
    assert.equal(logged.msg, "PostgreSQL pool idle client error");
    assert.equal(logged.err?.code, "57P01");
    assert.equal(logLines[0]!.includes(connectionString), false);

    // pg-pool が壊れた接続を外すため、次のクエリは新しい接続で成功する。
    const next = await pool.query<{ ok: number }>("SELECT 1 AS ok");
    assert.equal(next.rows[0]?.ok, 1);
  } finally {
    await pool.end();
    await adminPool.end();
  }
});
