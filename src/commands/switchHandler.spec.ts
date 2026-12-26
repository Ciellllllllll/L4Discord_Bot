import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageFlags, PermissionFlagsBits, type ChatInputCommandInteraction, type GuildMember } from "discord.js";
import type { BotContext } from "../bot/context.js";
import { buildAiPingReply, handleSwitch } from "./slashHandlers.js";
import type { AiRoutePreference } from "../features/ai/providerTypes.js";

function member(admin: boolean): GuildMember {
  return {
    id: "user",
    guild: { ownerId: "owner" },
    permissions: { has: (permission: bigint) => admin && permission === PermissionFlagsBits.Administrator },
    roles: { cache: { has: () => false } },
  } as unknown as GuildMember;
}

function makeInteraction(provider: string) {
  const calls = {
    reply: [] as unknown[],
    deferReply: [] as unknown[],
    editReply: [] as unknown[],
  };
  const state = { deferred: false, replied: false };
  const interaction = {
    guildId: "guild",
    options: { getString: () => provider },
    get deferred() {
      return state.deferred;
    },
    get replied() {
      return state.replied;
    },
    reply: async (payload: unknown) => {
      state.replied = true;
      calls.reply.push(payload);
      return {} as never;
    },
    deferReply: async (payload: unknown) => {
      state.deferred = true;
      calls.deferReply.push(payload);
    },
    editReply: async (payload: unknown) => {
      calls.editReply.push(payload);
    },
  } as unknown as ChatInputCommandInteraction;
  return { interaction, calls };
}

function makeCtx(options: { getStatus?: () => Promise<unknown> } = {}) {
  let current: AiRoutePreference = { provider: "openai", openAiModel: "gpt56" };
  const selected: AiRoutePreference[] = [];
  const ctx = {
    config: { OWNER_ID: "owner", ADMIN_ROLE_ID: "admin-role", OPENROUTER_API_KEY: "", GEMINI_API_KEY: "" },
    aiRouter: {
      async getPreference() {
        return current;
      },
      async setPreference(_guildId: string, preference: AiRoutePreference) {
        selected.push(preference);
        current = preference;
      },
      async getStatus() {
        if (options.getStatus) {
          return await options.getStatus();
        }
        return {
          preferredProvider: current.provider,
          preferredOpenAiModel: current.openAiModel,
          effectiveProvider: current.provider,
          ...(current.provider === "openai"
            ? { effectiveModel: current.openAiModel === "gpt56" ? "gpt-5.6-terra" : "gpt-5.4-mini-2026-03-17" }
            : { fallbackReason: "manual_deepseek" }),
          resetAtUtc: "2026-07-11T00:00:00.000Z",
        };
      },
    },
  } as unknown as BotContext;
  return { ctx, selected };
}

void test("buildAiPingReply sanitizes the model and keeps the content limit", () => {
  const ping = buildAiPingReply({
    ms: 12,
    provider: "openai",
    model: `unsafe\`\r\n@everyone ${"x".repeat(200)}`,
  }, "openai", true, "Go worker: **OK**");
  assert.deepEqual(ping.allowedMentions, { parse: [] });
  assert.equal(/[\r\n`@]/.test(ping.content.match(/Model: \*\*(.*?)\*\*/)?.[1] ?? ""), false);
  assert.ok(ping.content.length <= 2000);
});

void test("buildAiPingReply tells whether the selected API itself answered", () => {
  const own = buildAiPingReply(
    { ms: 5, provider: "gemini", model: "gemini-3.5-flash-lite" },
    "gemini",
    false,
    "worker",
  );
  assert.match(own.content, /\(Gemini\): \*\*OK\*\*/);

  const replaced = buildAiPingReply(
    { ms: 5, provider: "deepseek", model: "deepseek", fallbackReason: "gemini_rate_limited" },
    "gemini",
    false,
    "worker",
  );
  assert.match(replaced.content, /\(Gemini\): \*\*NG\*\* \(Geminiの利用上限に到達\)/);
  assert.match(replaced.content, /代わりにDeepSeekが応答/);

  // DeepSeek を選んでいるときの fallbackReason は、失敗を意味しない
  const deepSeek = buildAiPingReply(
    { ms: 5, provider: "deepseek", model: "deepseek", fallbackReason: "manual_deepseek" },
    "deepseek",
    false,
    "worker",
  );
  assert.match(deepSeek.content, /\(DeepSeek\): \*\*OK\*\*/);
});

void test("handleSwitch replies immediately with ephemeral errors before defer", async () => {
  const denied = makeInteraction("openai_gpt56");
  const deniedCtx = makeCtx();
  await handleSwitch(denied.interaction, deniedCtx.ctx, member(false));
  assert.deepEqual(deniedCtx.selected, []);
  assert.equal(denied.calls.reply.length, 1);
  assert.deepEqual(denied.calls.reply[0], { content: "権限がありません。", flags: MessageFlags.Ephemeral });
  assert.equal(denied.calls.deferReply.length, 0);

  const invalid = makeInteraction("invalid");
  const invalidCtx = makeCtx();
  await handleSwitch(invalid.interaction, invalidCtx.ctx, member(true));
  assert.deepEqual(invalid.calls.reply[0], { content: "プロバイダー指定が不正です。", flags: MessageFlags.Ephemeral });
  assert.equal(invalid.calls.deferReply.length, 0);

  const unconfigured = makeInteraction("openrouter");
  const unconfiguredCtx = makeCtx();
  await handleSwitch(unconfigured.interaction, unconfiguredCtx.ctx, member(true));
  assert.match((unconfigured.calls.reply[0] as { content: string }).content, /OPENROUTER_API_KEY が未設定/);
  assert.equal((unconfigured.calls.reply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
  assert.equal(unconfigured.calls.deferReply.length, 0);

  const geminiUnconfigured = makeInteraction("gemini");
  const geminiCtx = makeCtx();
  await handleSwitch(geminiUnconfigured.interaction, geminiCtx.ctx, member(true));
  assert.match(
    (geminiUnconfigured.calls.reply[0] as { content: string }).content,
    /GEMINI_API_KEY が未設定/,
  );
  assert.deepEqual(geminiCtx.selected, []);
});

void test("handleSwitch defers ephemerally before slow getStatus and edits the reply", async () => {
  let releaseStatus!: () => void;
  const statusGate = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  let markStatusStarted!: () => void;
  const statusStarted = new Promise<void>((resolve) => {
    markStatusStarted = resolve;
  });
  const { ctx, selected } = makeCtx({
    getStatus: async () => {
      markStatusStarted();
      await statusGate;
      return {
        preferredProvider: "openai",
        preferredOpenAiModel: "gpt54_mini",
        effectiveProvider: "openai",
        effectiveModel: "gpt-5.4-mini-2026-03-17",
        resetAtUtc: "2026-07-11T00:00:00.000Z",
      };
    },
  });
  const { interaction, calls } = makeInteraction("openai_gpt54_mini");

  const pending = handleSwitch(interaction, ctx, member(true));
  await statusStarted;
  assert.deepEqual(selected, [{ provider: "openai", openAiModel: "gpt54_mini" }]);
  assert.equal(calls.deferReply.length, 1);
  assert.equal((calls.deferReply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
  assert.equal(calls.reply.length, 0);
  assert.equal(calls.editReply.length, 0);

  releaseStatus();
  await pending;
  assert.equal(calls.reply.length, 0);
  assert.equal(calls.editReply.length, 1);
  const response = calls.editReply[0] as { content: string };
  assert.match(response.content, /希望: \*\*GPT-5\.4 mini\*\*/);
  assert.match(response.content, /次回実効: \*\*GPT-5\.4 mini\*\*/);
  assert.match(response.content, /2026-07-11T00:00:00\.000Z/);
});

void test("handleSwitch edits the deferred reply with the same wording for every provider", async () => {
  const { ctx, selected } = makeCtx();
  const cases: Array<{ provider: string; expected: RegExp[]; selected: AiRoutePreference }> = [
    {
      provider: "deepseek",
      expected: [/希望: \*\*DeepSeek\*\*/],
      selected: { provider: "deepseek", openAiModel: "gpt56" },
    },
    {
      provider: "openrouter",
      expected: [/希望: \*\*OpenRouter\*\*/, /OpenRouterは \/q と翻訳・要約/],
      selected: { provider: "openrouter", openAiModel: "gpt56" },
    },
    {
      provider: "gemini",
      expected: [/希望: \*\*Gemini\*\*/, /Googleの製品改善/, /太平洋時間0時/],
      selected: { provider: "gemini", openAiModel: "gpt56" },
    },
    {
      provider: "openai_gpt56",
      expected: [/希望: \*\*GPT-5\.6 Terra\*\*/, /Terra利用不能時.*GPT-5\.4 mini/],
      selected: { provider: "openai", openAiModel: "gpt56" },
    },
  ];
  (ctx.config as { OPENROUTER_API_KEY: string }).OPENROUTER_API_KEY = "key";
  (ctx.config as { GEMINI_API_KEY: string }).GEMINI_API_KEY = "key";

  for (const item of cases) {
    const { interaction, calls } = makeInteraction(item.provider);
    await handleSwitch(interaction, ctx, member(true));
    assert.deepEqual(selected.at(-1), item.selected);
    assert.equal(calls.deferReply.length, 1);
    assert.equal(calls.reply.length, 0);
    assert.equal(calls.editReply.length, 1);
    const content = (calls.editReply[0] as { content: string }).content;
    for (const pattern of item.expected) {
      assert.match(content, pattern);
    }
  }
});

void test("handleSwitch rejects after defer so the caller can edit the error, without calling reply", async () => {
  const { ctx } = makeCtx({
    getStatus: async () => {
      throw new Error("db down");
    },
  });
  const { interaction, calls } = makeInteraction("openai_gpt56");

  await assert.rejects(handleSwitch(interaction, ctx, member(true)), /db down/);
  assert.equal(calls.deferReply.length, 1);
  assert.equal((calls.deferReply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
  assert.equal(calls.reply.length, 0);
});
