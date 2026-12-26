import assert from "node:assert/strict";
import { test } from "node:test";
import { AiRequestError } from "./aiRequestError.js";
import { geminiChat } from "./gemini.js";

const config = {
  GEMINI_API_KEY: "gemini-secret",
  AI_REQUEST_TIMEOUT_MS: 10_000,
  AI_MAX_RESPONSE_BYTES: 64_000,
};

void test("Gemini の OpenAI 互換 API へ、非推奨の temperature を含めずに送る", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(
      String(input),
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer gemini-secret");
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      choices: [{ message: { content: "翻訳" } }],
      usage: { total_tokens: 7 },
    });
  });
  const messages = [{ role: "user" as const, content: "hello" }];

  const result = await geminiChat(config, messages, { thinking: false, maxTokens: 512 });
  await geminiChat(config, messages, { thinking: true, maxTokens: 512 });

  assert.equal(result.content, "翻訳");
  assert.equal(result.model, "gemini-3.5-flash-lite");
  assert.equal(result.usageTotalTokens, 7);
  assert.deepEqual(bodies[0], {
    model: "gemini-3.5-flash-lite",
    max_tokens: 512,
    reasoning_effort: "minimal",
    messages,
  });
  assert.equal(bodies[1]?.reasoning_effort, "medium");
});

void test("上限到達は HTTP 429 のエラーとして返し、送り直さない", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => (
    new Response("quota detail", { status: 429 })
  ));
  await assert.rejects(
    geminiChat(config, [{ role: "user", content: "x" }], { thinking: false, maxTokens: 512 }),
    (error: unknown) => error instanceof AiRequestError
      && error.status === 429
      && !error.message.includes("quota detail"),
  );
  assert.equal(fetchMock.mock.callCount(), 1);
});
