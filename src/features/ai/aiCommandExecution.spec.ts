import assert from "node:assert/strict";
import { test } from "node:test";
import { runAiSlashCommand } from "./aiCommandExecution.js";

type CreateVcOptions = { name: string; creatorUserId: string; creatorTag: string };

// ログ除外の保存内容だけを記録する、サーバー設定の偽の DB。
function createGuildSettingsDb(savedSettings: string[]) {
  const selectQuery = {
    select: () => selectQuery,
    where: () => selectQuery,
    executeTakeFirst: async () => undefined,
  };
  const insertQuery = {
    values: (row: unknown) => {
      savedSettings.push(JSON.stringify(row));
      return insertQuery;
    },
    onConflict: () => insertQuery,
    executeTakeFirst: async () => ({ numInsertedOrUpdatedRows: 1 }),
  };
  return { selectFrom: () => selectQuery, insertInto: () => insertQuery };
}

function createContext(calls: CreateVcOptions[], rateLimit = 10, savedSettings: string[] = []) {
  return {
    db: createGuildSettingsDb(savedSettings),
    client: { user: { id: "bot-1" } },
    config: { AI_COMMAND_EXECUTION_ENABLED: true, AI_ACTION_RATE_LIMIT: rateLimit },
    log: { warn: () => {} },
    vcTemp: {
      createTemporaryVc: async (_guild: unknown, opts: CreateVcOptions) => {
        calls.push(opts);
        return { ok: true as const, channelId: "vc-1", name: opts.name };
      },
    },
    vcRanking: { getRanking: async () => [] },
  };
}

function createParams(userId: string, args: Record<string, unknown>) {
  return {
    guild: { id: "guild-1", channels: { fetch: async () => null } } as never,
    channel: {} as never,
    member: null,
    userId,
    action: "create_vc",
    args,
  };
}

void test("create_vc は genre が無くても名前だけで VC を作成できる", async () => {
  const calls: CreateVcOptions[] = [];
  const result = await runAiSlashCommand(
    createContext(calls) as never,
    createParams("user-no-genre", { name: "雑談部屋" }),
  );
  assert.equal(result.ok, true);
  assert.match(result.userMessage, /雑談部屋/);
  assert.deepEqual(calls, [{ name: "雑談部屋", creatorUserId: "user-no-genre", creatorTag: "user-no-genre" }]);
});

void test("create_vc で作った VC はメッセージログの対象外になる", async () => {
  const savedSettings: string[] = [];
  const result = await runAiSlashCommand(
    createContext([], 10, savedSettings) as never,
    createParams("user-log-exclusion", { name: "雑談部屋" }),
  );
  assert.equal(result.ok, true);
  assert.equal(savedSettings.length, 1);
  assert.match(savedSettings[0] ?? "", /message_log_excluded_channel_ids.*vc-1/);
});

void test("create_vc は AI が返した genre を無視して VC を作成できる", async () => {
  const calls: CreateVcOptions[] = [];
  const result = await runAiSlashCommand(
    createContext(calls) as never,
    createParams("user-with-genre", { genre: "知らないジャンル", name: "ゲーム部屋" }),
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { name: "ゲーム部屋", creatorUserId: "user-with-genre", creatorTag: "user-with-genre" });
});

void test("create_vc は名前が不正なら VC を作成せずに断る", async () => {
  const calls: CreateVcOptions[] = [];
  const ctx = createContext(calls) as never;

  const missingName = await runAiSlashCommand(ctx, createParams("user-invalid-name", { genre: "雑談" }));
  assert.equal(missingName.ok, false);
  assert.equal(missingName.userMessage, "VC名が不正です。");

  const tooShortName = await runAiSlashCommand(ctx, createParams("user-invalid-name", { name: "あ" }));
  assert.equal(tooShortName.ok, false);
  assert.equal(tooShortName.userMessage, "VC名は2〜30文字で指定してください。");

  assert.equal(calls.length, 0);
});

void test("AI 操作の回数制限は同じ利用者・サーバーごとに60秒の窓で数える", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const calls: CreateVcOptions[] = [];
  const ctx = createContext(calls, 2) as never;
  const params = createParams("rate-limit-user-1", { name: "雑談部屋" });

  assert.equal((await runAiSlashCommand(ctx, params)).ok, true);
  assert.equal((await runAiSlashCommand(ctx, params)).ok, true);
  const limited = await runAiSlashCommand(ctx, params);
  assert.equal(limited.ok, false);
  assert.equal(limited.userMessage, "操作が続いています。しばらく待ってから再試行してください。");

  now += 59_999;
  assert.equal((await runAiSlashCommand(ctx, params)).ok, false);

  now += 2;
  assert.equal((await runAiSlashCommand(ctx, params)).ok, true);
});

void test("期限切れになった AI 操作の記録は次の判定に使われず、削除される", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const deletedKeys: string[] = [];
  const mapPrototype = Map.prototype as unknown as {
    delete(this: Map<unknown, unknown>, key: unknown): boolean;
  };
  const originalDelete = mapPrototype.delete;
  mapPrototype.delete = function patchedDelete(this: Map<unknown, unknown>, key: unknown): boolean {
    deletedKeys.push(String(key));
    return originalDelete.call(this, key);
  };
  try {
    const calls: CreateVcOptions[] = [];
    const ctx = createContext(calls, 1) as never;
    const userId = "rate-limit-user-2";
    const params = createParams(userId, { name: "雑談部屋" });

    assert.equal((await runAiSlashCommand(ctx, params)).ok, true);
    now += 60 * 1000 + 1;
    assert.equal((await runAiSlashCommand(ctx, params)).ok, true);
    assert.ok(deletedKeys.includes(`${userId}:guild-1`));
  } finally {
    mapPrototype.delete = originalDelete;
  }
});
