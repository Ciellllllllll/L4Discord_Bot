import assert from "node:assert/strict";
import test from "node:test";
import { githubSdkSource } from "./githubSdkSource.js";

const OPENAI_URL =
  "https://raw.githubusercontent.com/openai/openai-node/main/src/resources/shared.ts";
const ANTHROPIC_URL =
  "https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/main/src/resources/messages/messages.ts";

type MockVersion = {
  etag: string;
  body: string;
};

function createSdkSource(typeName: string, modelIds: readonly string[]): string {
  return [
    `export type ${typeName} =`,
    ...modelIds.map((modelId) => `  | '${modelId}'`),
    "  | (string & {});",
  ].join("\n");
}

test("github SDK source caches model IDs by ETag and retries after a parse failure", async (t) => {
  const versions = new Map<string, MockVersion>([
    [
      OPENAI_URL,
      { etag: '"openai-1"', body: createSdkSource("ChatModel", ["gpt-6.4"]) },
    ],
    [
      ANTHROPIC_URL,
      { etag: '"anthropic-1"', body: createSdkSource("Model", ["claude-opus-5-6"]) },
    ],
  ]);
  const requestHeaders = new Map<string, (string | null)[]>();
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
      const sent = requestHeaders.get(url) ?? [];
      sent.push(ifNoneMatch);
      requestHeaders.set(url, sent);
      const version = versions.get(url)!;
      if (ifNoneMatch === version.etag) {
        return new Response(null, { status: 304 });
      }
      return new Response(version.body, { headers: { etag: version.etag } });
    },
  );
  const signal = new AbortController().signal;

  // 初回は全文を取得し、2回目は If-None-Match に一致する 304 で同じ一覧を使う
  const first = await githubSdkSource.fetchModels(signal);
  const second = await githubSdkSource.fetchModels(signal);
  assert.deepEqual(first.map(({ key }) => key), [
    "openai:gpt-6-4",
    "anthropic:claude-opus-5-6",
  ]);
  assert.deepEqual(second, first);

  // OpenAI のファイルだけ ETag と内容が変わると、新しい一覧になる
  versions.set(OPENAI_URL, {
    etag: '"openai-2"',
    body: createSdkSource("ChatModel", ["gpt-6.4", "gpt-6.5"]),
  });
  const third = await githubSdkSource.fetchModels(signal);
  assert.deepEqual(third.map(({ key }) => key), [
    "openai:gpt-6-4",
    "openai:gpt-6-5",
    "anthropic:claude-opus-5-6",
  ]);

  // 解析できない本文は覚えず、次回も本文を取り直す
  versions.set(ANTHROPIC_URL, {
    etag: '"anthropic-2"',
    body: "not an SDK source",
  });
  await assert.rejects(githubSdkSource.fetchModels(signal), /type Model was not found/);
  versions.set(ANTHROPIC_URL, {
    etag: '"anthropic-2"',
    body: createSdkSource("Model", ["claude-opus-5-6", "claude-opus-6"]),
  });
  const recovered = await githubSdkSource.fetchModels(signal);
  assert.deepEqual(recovered.map(({ key }) => key), [
    "openai:gpt-6-4",
    "openai:gpt-6-5",
    "anthropic:claude-opus-5-6",
    "anthropic:claude-opus-6",
  ]);

  assert.deepEqual(requestHeaders.get(OPENAI_URL), [
    null,
    '"openai-1"',
    '"openai-1"',
    '"openai-2"',
    '"openai-2"',
  ]);
  assert.deepEqual(requestHeaders.get(ANTHROPIC_URL), [
    null,
    '"anthropic-1"',
    '"anthropic-1"',
    '"anthropic-1"',
    '"anthropic-1"',
  ]);
});
