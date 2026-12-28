import type { PgQueryable } from "../../core/db/postgres.js";

export async function ensurePostgresAiUserPromptSchema(pool: PgQueryable): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_user_prompts (
      user_id text PRIMARY KEY,
      prompt text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}
