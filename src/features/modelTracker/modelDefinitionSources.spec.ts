import assert from "node:assert/strict";
import test from "node:test";
import { modelDefinitionSources } from "./modelDefinitionSources.js";

const README_URL = "https://raw.githubusercontent.com/googleapis/js-genai/main/README.md";
const TYPES_URL = "https://raw.githubusercontent.com/googleapis/js-genai/main/src/types.ts";

type MockVersion = {
  etag: string;
  body: string;
};

test("definition files cache model IDs by ETag and pick up changed files", async (t) => {
  const source = modelDefinitionSources.find(({ id }) => id === "definitions-google-genai")!;
  const versions = new Map<string, MockVersion>([
    [README_URL, { etag: '"readme-1"', body: '["gemini-4-neon"]' }],
    [TYPES_URL, { etag: '"types-1"', body: 'type ModelId = "gpt-6.4";' }],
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
  const first = await source.fetchModels(signal);
  const second = await source.fetchModels(signal);
  assert.deepEqual(first.map(({ key }) => key), [
    "google:gemini-4-neon",
    "openai:gpt-6-4",
  ]);
  assert.deepEqual(second, first);

  // README だけ ETag と内容が変わると、新しい一覧になる
  versions.set(README_URL, {
    etag: '"readme-2"',
    body: '["gemini-4-neon", "gemini-4-pro"]',
  });
  const third = await source.fetchModels(signal);
  assert.deepEqual(third.map(({ key }) => key), [
    "google:gemini-4-neon",
    "google:gemini-4-pro",
    "openai:gpt-6-4",
  ]);
  assert.deepEqual(requestHeaders.get(README_URL), [null, '"readme-1"', '"readme-1"']);
  assert.deepEqual(requestHeaders.get(TYPES_URL), [null, '"types-1"', '"types-1"']);
});
