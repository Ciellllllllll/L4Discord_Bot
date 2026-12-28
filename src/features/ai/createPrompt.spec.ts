import assert from "node:assert/strict";
import { test } from "node:test";
import { handleCreatePromptButton, handleCreatePromptModalSubmit } from "./createPrompt.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function createContext() {
  return {
    config: { GUILD_ID: "guild-1", AI_REQUEST_TIMEOUT_MS: 60_000 },
    log: { error: () => undefined },
    aiRouter: { chat: async () => ({ content: "テスト用プロンプト" }) },
  };
}

function createModalSubmitInteraction(payloads: unknown[]) {
  return {
    customId: "ai_create_prompt:modal",
    guildId: "guild-1",
    inGuild: () => true,
    user: { id: "user-1", username: "tester" },
    fields: {
      getTextInputValue: (fieldId: string) => (fieldId === "name" ? "テスト" : ""),
    },
    deferReply: async () => undefined,
    reply: async (payload: unknown) => {
      payloads.push(payload);
    },
    editReply: async (payload: unknown) => {
      payloads.push(payload);
    },
  };
}

function createButtonInteraction(customId: string, replies: unknown[]) {
  return {
    customId,
    guildId: "guild-1",
    user: { id: "user-1" },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };
}

function extractSessionId(payload: unknown): string {
  const match = JSON.stringify(payload).match(/ai_create_prompt:txt:([a-z0-9]+)/);
  assert.ok(match?.[1], "生成結果にセッションID付きの保存ボタンが含まれる");
  return match[1];
}

test("create_prompt のセッションは24時間以内なら使え、期限を過ぎるとやり直しを案内する", async (t) => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const payloads: unknown[] = [];
  const handled = await handleCreatePromptModalSubmit(
    createModalSubmitInteraction(payloads) as never,
    createContext() as never,
  );
  assert.equal(handled, true);
  const sessionId = extractSessionId(payloads[0]);

  now += DAY_MS - 1;
  const withinWindowReplies: unknown[] = [];
  await handleCreatePromptButton(
    createButtonInteraction(`ai_create_prompt:txt:${sessionId}`, withinWindowReplies) as never,
    {} as never,
  );
  assert.equal((withinWindowReplies[0] as { content?: string }).content, "txt形式で保存しました。");

  now += 2;
  const expiredReplies: unknown[] = [];
  const expiredHandled = await handleCreatePromptButton(
    createButtonInteraction(`ai_create_prompt:txt:${sessionId}`, expiredReplies) as never,
    {} as never,
  );
  assert.equal(expiredHandled, true);
  assert.equal(
    (expiredReplies[0] as { content?: string }).content,
    "このプロンプト作成セッションは期限切れです。もう一度 /create_prompt を実行してください。",
  );
});
