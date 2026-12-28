import assert from "node:assert/strict";
import { test } from "node:test";
import { runAiSlashCommand } from "./aiCommandExecution.js";

type CreateVcOptions = { name: string; creatorUserId: string; creatorTag: string };

function createContext(calls: CreateVcOptions[]) {
  return {
    config: { AI_COMMAND_EXECUTION_ENABLED: true, AI_ACTION_RATE_LIMIT: 10 },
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
    guild: { id: "guild-1" } as never,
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
