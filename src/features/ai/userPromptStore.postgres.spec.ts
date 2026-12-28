import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Kysely, PostgresDialect } from "kysely";
import { createPgPool, quotePgIdent } from "../../core/db/postgres.js";
import type { Database } from "../../core/db/types.js";
import { getOptionalPostgresTestUrl } from "../../test/postgresTestEnv.js";
import { ensurePostgresAiUserPromptSchema } from "./aiUserPromptSchema.js";
import { importUserPromptFiles, UserPromptStore } from "./userPromptStore.js";

test("UserPromptStore persists prompts and keeps updated rows on file re-import in PostgreSQL", async (t) => {
  const connectionString = getOptionalPostgresTestUrl(
    "TEST_DATABASE_URL",
    "userPromptStore.postgres.spec.ts",
  );
  if (!connectionString) {
    t.skip("TEST_DATABASE_URL is not set");
    return;
  }

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-prompt-store-postgres-"));
  const schemaName = `ai_user_prompt_store_spec_${process.pid}_${Date.now()}`;
  const pool = await createPgPool(connectionString, schemaName);
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });
  try {
    await ensurePostgresAiUserPromptSchema(pool);
    const basePromptPath = path.join(rootDir, "basePrompt.txt");
    fs.writeFileSync(basePromptPath, "base prompt", "utf8");
    const userPromptDir = path.join(rootDir, "prompts");
    fs.mkdirSync(userPromptDir, { recursive: true });
    const store = new UserPromptStore({ db, basePromptPath });

    assert.equal(await store.load("1001"), "base prompt");
    assert.equal(await store.updatedAt("1001"), null);
    await store.save("1001", "saved prompt");
    assert.equal(await store.load("1001"), "saved prompt");
    assert.ok((await store.updatedAt("1001")) instanceof Date);

    await store.replaceRaw("1001", "raw prompt");
    assert.equal(await store.load("1001"), "raw prompt");

    fs.writeFileSync(path.join(userPromptDir, "1001_prompt.txt"), "old file prompt", "utf8");
    fs.writeFileSync(path.join(userPromptDir, "2002_prompt.txt"), "second prompt", "utf8");
    fs.writeFileSync(path.join(userPromptDir, "bob_prompt.txt"), "legacy prompt", "utf8");
    const warnings: Array<{ meta: Record<string, unknown>; message: string }> = [];
    const warn = (meta: Record<string, unknown>, message: string) => {
      warnings.push({ meta, message });
    };
    await importUserPromptFiles({ db, userPromptDir, warn });

    assert.equal(await store.load("1001"), "raw prompt");
    assert.equal(await store.load("2002"), "second prompt");
    assert.equal(await store.load("bob"), "base prompt");
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0]!.meta, { count: 1, failed: 0 });

    await store.replaceRaw("2002", "updated prompt");
    await importUserPromptFiles({ db, userPromptDir, warn });
    assert.equal(await store.load("2002"), "updated prompt");
    const updatedRow = await pool.query<{ prompt: string }>(
      "SELECT prompt FROM ai_user_prompts WHERE user_id = $1",
      ["2002"],
    );
    assert.deepEqual(updatedRow.rows, [{ prompt: "updated prompt" }]);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(schemaName)} CASCADE`);
    await db.destroy();
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
