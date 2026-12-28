import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyUserIntent } from "./queryJudge.js";

void test("create_vc の判定指示は名前だけを求め、genre を指示しない", async () => {
  let systemPrompt = "";
  const router = {
    chat: async (_guildId: string, _role: string, messages: Array<{ role: string; content: string }>) => {
      systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
      return { content: '{"kind":"command","action":"create_vc","args":{"name":"雑談部屋"}}' };
    },
  };

  const result = await classifyUserIntent(
    router as never,
    "guild-1",
    "雑談部屋っていうVC作って",
    { warn: () => {} },
  );

  assert.deepEqual(result, { kind: "command", action: "create_vc", args: { name: "雑談部屋" } });
  assert.doesNotMatch(systemPrompt, /genre/i);
  assert.match(systemPrompt, /create_vc/);
});

void test("create_vc の args に genre が含まれていても command として受け取る", async () => {
  const router = {
    chat: async () => ({
      content: '{"kind":"command","action":"create_vc","args":{"genre":"雑談","name":"雑談部屋"}}',
    }),
  };

  const result = await classifyUserIntent(
    router as never,
    "guild-1",
    "雑談部屋っていうVC作って",
    { warn: () => {} },
  );

  assert.deepEqual(result, {
    kind: "command",
    action: "create_vc",
    args: { genre: "雑談", name: "雑談部屋" },
  });
});
