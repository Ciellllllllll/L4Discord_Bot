import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPgPoolConfig,
  PG_AI_HISTORY_POOL_MAX,
  PG_AUTOMOD_POOL_MAX,
  PG_MAIN_POOL_MAX,
  PG_MESSAGE_ATTACHMENT_POOL_MAX,
  PG_MESSAGE_LOG_POOL_MAX,
  PG_POOL_IDLE_TIMEOUT_MS,
  PG_REMINDER_POOL_MAX,
  PG_TEMPORARY_POOL_MAX,
  PG_TICKET_POOL_MAX,
  PG_VC_TIME_POOL_MAX,
} from "./postgres.js";

test("PostgreSQL pool limits keep the total number of connections at 50 or fewer", () => {
  const total = PG_MAIN_POOL_MAX
    + PG_TICKET_POOL_MAX
    + PG_AI_HISTORY_POOL_MAX
    + PG_AUTOMOD_POOL_MAX
    + PG_MESSAGE_LOG_POOL_MAX
    + PG_VC_TIME_POOL_MAX
    + PG_MESSAGE_ATTACHMENT_POOL_MAX
    + PG_REMINDER_POOL_MAX
    + PG_TEMPORARY_POOL_MAX;

  assert.ok(total <= 50, `the sum of pool max values (${total}) must be 50 or fewer`);
  for (const max of [
    PG_MAIN_POOL_MAX,
    PG_TICKET_POOL_MAX,
    PG_AI_HISTORY_POOL_MAX,
    PG_AUTOMOD_POOL_MAX,
    PG_MESSAGE_LOG_POOL_MAX,
    PG_VC_TIME_POOL_MAX,
    PG_MESSAGE_ATTACHMENT_POOL_MAX,
    PG_REMINDER_POOL_MAX,
    PG_TEMPORARY_POOL_MAX,
  ]) {
    assert.ok(max >= 2, "each pool needs at least two connections for code that holds one connection while using another");
  }
});

test("createPgPoolConfig passes the explicit max and search_path to pg.Pool", () => {
  const config = createPgPoolConfig({
    connectionString: "postgres://user:password@localhost:5432/database",
    schema: "main_schema",
    max: 7,
  });

  assert.equal(config.max, 7);
  assert.equal(config.options, "-c search_path=main_schema,public");
  assert.equal(config.idleTimeoutMillis, PG_POOL_IDLE_TIMEOUT_MS);
});
