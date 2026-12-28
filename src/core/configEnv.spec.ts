import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./config.js";

function baseEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
    OWNER_ID: "owner",
    ADMIN_ROLE_ID: "admin",
    BOT_PROFILE: "debug",
    DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord_debug",
    ...extra,
  };
}

test("debug profile stops when its database matches PRODUCTION_DATABASE_URL", () => {
  const sameDatabaseCases = [
    [
      "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord",
      "postgres://prod_user:prod_secret@127.0.0.1:5432/l4discord",
    ],
    [
      "postgres://debug_user:debug_secret@127.0.0.1/l4discord",
      "postgres://prod_user:prod_secret@localhost:5432/l4discord?sslmode=require",
    ],
    [
      "postgres://debug_user:debug_secret@localhost:5432/l4discord?application_name=debug",
      "postgres://prod_user:prod_secret@127.0.0.1/l4discord",
    ],
  ];
  for (const [debugUrl, productionUrl] of sameDatabaseCases) {
    assert.throws(
      () => loadConfig(baseEnv({ DATABASE_URL: debugUrl, PRODUCTION_DATABASE_URL: productionUrl })),
      /BOT_PROFILE=debug/,
    );
  }
});

test("debug profile compares the overridden DATABASE_URL with PRODUCTION_DATABASE_URL", () => {
  assert.throws(
    () =>
      loadConfig(
        baseEnv({
          DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord_debug",
          DEBUG_DATABASE_URL: "postgres://debug_user:debug_secret@localhost/l4discord",
          PRODUCTION_DATABASE_URL: "postgres://prod_user:prod_secret@127.0.0.1:5432/l4discord",
        }),
      ),
    /BOT_PROFILE=debug/,
  );

  const config = loadConfig(
    baseEnv({
      DATABASE_URL: "postgres://prod_user:prod_secret@127.0.0.1:5432/l4discord",
      DEBUG_DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord_debug",
      PRODUCTION_DATABASE_URL: "postgres://prod_user:prod_secret@127.0.0.1:5432/l4discord",
    }),
  );
  assert.equal(
    config.DATABASE_URL,
    "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord_debug",
  );
});

test("debug profile continues when the database name or port differs", () => {
  const differentName = loadConfig(
    baseEnv({
      DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord_debug",
      PRODUCTION_DATABASE_URL: "postgres://prod_user:prod_secret@127.0.0.1:5432/l4discord",
    }),
  );
  assert.equal(differentName.BOT_PROFILE, "debug");

  const differentPort = loadConfig(
    baseEnv({
      DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5433/l4discord",
      PRODUCTION_DATABASE_URL: "postgres://prod_user:prod_secret@127.0.0.1:5432/l4discord",
    }),
  );
  assert.equal(differentPort.BOT_PROFILE, "debug");
});

test("debug profile continues when PRODUCTION_DATABASE_URL is unset or empty", () => {
  const unset = loadConfig(
    baseEnv({
      DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord",
    }),
  );
  assert.equal(unset.BOT_PROFILE, "debug");

  const empty = loadConfig(
    baseEnv({
      DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord",
      PRODUCTION_DATABASE_URL: "",
    }),
  );
  assert.equal(empty.BOT_PROFILE, "debug");
});

test("production profile starts even when DATABASE_URL equals PRODUCTION_DATABASE_URL", () => {
  const config = loadConfig(
    baseEnv({
      BOT_PROFILE: "production",
      DATABASE_URL: "postgres://bot_user:bot_secret@127.0.0.1:5432/l4discord",
      PRODUCTION_DATABASE_URL: "postgres://bot_user:bot_secret@127.0.0.1:5432/l4discord",
    }),
  );
  assert.equal(config.BOT_PROFILE, "production");
});

function loadConfigCapturingWarnings(env: NodeJS.ProcessEnv): {
  config: ReturnType<typeof loadConfig>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return { config: loadConfig(env), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

test("a setting that was missing from the hand-written list is overridden by the profile prefix", () => {
  const config = loadConfig(
    baseEnv({
      BOT_PROFILE: "production",
      SENRYU_ENABLED: "0",
      PRODUCTION_SENRYU_ENABLED: "1",
      AI_TEMPERATURE: "0.2",
      PRODUCTION_AI_TEMPERATURE: "0.9",
    }),
  );

  assert.equal(config.SENRYU_ENABLED, true);
  assert.equal(config.AI_TEMPERATURE, 0.9);
});

test("unknown profile-prefixed variables warn with the name only and are not applied", () => {
  const { config, warnings } = loadConfigCapturingWarnings(
    baseEnv({
      DEBUG_DOES_NOT_EXIST: "secret-value",
      DEBUG_BOT_PROFILE: "production",
      PRODUCTION_DOES_NOT_EXIST: "other-secret",
    }),
  );

  assert.equal(config.BOT_PROFILE, "debug");
  assert.equal("DOES_NOT_EXIST" in config, false);
  assert.equal(warnings.length, 2);
  const joined = warnings.join("\n");
  assert.match(joined, /DEBUG_DOES_NOT_EXIST/);
  assert.match(joined, /DEBUG_BOT_PROFILE/);
  assert.equal(joined.includes("PRODUCTION_DOES_NOT_EXIST"), false);
  assert.equal(joined.includes("secret-value"), false);
  assert.equal(joined.includes("other-secret"), false);
});

test("existing profile overrides still work, including the legacy OPENAI_MODEL alias", () => {
  const { config, warnings } = loadConfigCapturingWarnings(
    baseEnv({
      BOT_PROFILE: "production",
      OPENAI_MODEL_GPT56: "",
      OPENAI_MODEL: "common-model",
      PRODUCTION_OPENAI_MODEL: "production-model",
      GITHUB_API_TOKEN: "common-token",
      PRODUCTION_GITHUB_API_TOKEN: "production-token",
    }),
  );

  assert.equal(config.OPENAI_MODEL_GPT56, "production-model");
  assert.equal(config.GITHUB_API_TOKEN, "production-token");
  assert.deepEqual(warnings, []);
});

test("the startup error message does not expose the connection string or credentials", () => {
  let caught: unknown;
  try {
    loadConfig(
      baseEnv({
        DATABASE_URL: "postgres://debug_user:debug_secret@127.0.0.1:5432/l4discord",
        PRODUCTION_DATABASE_URL:
          "postgres://prod_user:prod_secret@localhost/l4discord?sslmode=require",
      }),
    );
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof Error);
  assert.match(caught.message, /BOT_PROFILE=debug/);
  assert.match(caught.message, /PRODUCTION_DATABASE_URL/);
  assert.equal(caught.message.includes("postgres://"), false);
  assert.equal(caught.message.includes("debug_user"), false);
  assert.equal(caught.message.includes("debug_secret"), false);
  assert.equal(caught.message.includes("prod_user"), false);
  assert.equal(caught.message.includes("prod_secret"), false);
  assert.equal(caught.message.includes("localhost"), false);
  assert.equal(caught.message.includes("127.0.0.1"), false);
});
