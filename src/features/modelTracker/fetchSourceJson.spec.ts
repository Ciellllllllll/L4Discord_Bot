import assert from "node:assert/strict";
import test from "node:test";
import { fetchSourceParsed, SourceHttpError } from "./fetchSourceJson.js";

type TestBody = {
  models: string[];
};

function requestIfNoneMatch(init: RequestInit | undefined): string | null {
  return new Headers(init?.headers).get("if-none-match");
}

async function parseTestBody(response: Response): Promise<TestBody> {
  return (await response.json()) as TestBody;
}

test("fetchSourceParsed sends If-None-Match on the second request and uses the cached result on 304", async (t) => {
  const url = "https://example.test/cache-hit.json";
  const requestCount = { value: 0 };
  const sentHeaders: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requestCount.value += 1;
    sentHeaders.push(requestIfNoneMatch(init));
    if (requestCount.value === 1) {
      return Response.json({ models: ["old"] }, { headers: { etag: '"v1"' } });
    }
    return new Response(null, { status: 304 });
  });
  const options = { maxResponseBytes: 1_024 };
  const signal = new AbortController().signal;

  const first = await fetchSourceParsed(url, options, signal, parseTestBody);
  const second = await fetchSourceParsed(url, options, signal, parseTestBody);

  assert.deepEqual(first, { models: ["old"] });
  assert.deepEqual(second, { models: ["old"] });
  assert.deepEqual(sentHeaders, [null, '"v1"']);
  assert.equal(requestCount.value, 2);
});

test("fetchSourceParsed returns new data when the ETag changes", async (t) => {
  const url = "https://example.test/etag-changed.json";
  const bodies = [
    { models: ["old"] },
    { models: ["new"] },
  ];
  const requestCount = { value: 0 };
  t.mock.method(globalThis, "fetch", async () => {
    const index = requestCount.value;
    requestCount.value += 1;
    return Response.json(bodies[index], {
      headers: { etag: index === 0 ? '"v1"' : '"v2"' },
    });
  });
  const options = { maxResponseBytes: 1_024 };
  const signal = new AbortController().signal;

  const first = await fetchSourceParsed(url, options, signal, parseTestBody);
  const second = await fetchSourceParsed(url, options, signal, parseTestBody);

  assert.deepEqual(first, { models: ["old"] });
  assert.deepEqual(second, { models: ["new"] });
});

test("fetchSourceParsed fetches in full every time when no ETag is returned", async (t) => {
  const url = "https://example.test/no-etag.json";
  const bodies = [
    { models: ["first"] },
    { models: ["second"] },
  ];
  const requestCount = { value: 0 };
  const sentHeaders: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const index = requestCount.value;
    requestCount.value += 1;
    sentHeaders.push(requestIfNoneMatch(init));
    return Response.json(bodies[index]);
  });
  const options = { maxResponseBytes: 1_024 };
  const signal = new AbortController().signal;

  const first = await fetchSourceParsed(url, options, signal, parseTestBody);
  const second = await fetchSourceParsed(url, options, signal, parseTestBody);

  assert.deepEqual(first, { models: ["first"] });
  assert.deepEqual(second, { models: ["second"] });
  assert.deepEqual(sentHeaders, [null, null]);
  assert.equal(requestCount.value, 2);
});

test("fetchSourceParsed throws on other errors and keeps the stored result", async (t) => {
  const url = "https://example.test/error-keeps-cache.json";
  const requestCount = { value: 0 };
  const sentHeaders: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requestCount.value += 1;
    sentHeaders.push(requestIfNoneMatch(init));
    if (requestCount.value === 1) {
      return Response.json({ models: ["cached"] }, { headers: { etag: '"v1"' } });
    }
    if (requestCount.value === 2) {
      return new Response("unavailable", { status: 503 });
    }
    return new Response(null, { status: 304 });
  });
  const options = { maxResponseBytes: 1_024 };
  const signal = new AbortController().signal;

  await fetchSourceParsed(url, options, signal, parseTestBody);
  await assert.rejects(
    fetchSourceParsed(url, options, signal, parseTestBody),
    (error: unknown) => error instanceof SourceHttpError && error.status === 503,
  );
  const third = await fetchSourceParsed(url, options, signal, parseTestBody);

  assert.deepEqual(third, { models: ["cached"] });
  assert.deepEqual(sentHeaders, [null, '"v1"', '"v1"']);
});

test("fetchSourceParsed does not cache a parse failure", async (t) => {
  const url = "https://example.test/parse-failure.json";
  const requestCount = { value: 0 };
  const sentHeaders: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requestCount.value += 1;
    sentHeaders.push(requestIfNoneMatch(init));
    if (requestCount.value === 1) {
      return Response.json({ invalid: true }, { headers: { etag: '"v1"' } });
    }
    return Response.json({ models: ["valid"] }, { headers: { etag: '"v2"' } });
  });
  const parse = async (response: Response): Promise<TestBody> => {
    const body = (await response.json()) as Partial<TestBody>;
    if (!Array.isArray(body.models)) {
      throw new Error("invalid model list");
    }
    return { models: body.models };
  };
  const options = { maxResponseBytes: 1_024 };
  const signal = new AbortController().signal;

  await assert.rejects(fetchSourceParsed(url, options, signal, parse), /invalid model list/);
  const second = await fetchSourceParsed(url, options, signal, parse);

  assert.deepEqual(second, { models: ["valid"] });
  assert.deepEqual(sentHeaders, [null, null]);
});
