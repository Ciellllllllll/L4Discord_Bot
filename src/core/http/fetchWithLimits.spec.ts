import assert from "node:assert/strict";
import test from "node:test";
import { fetchWithLimits } from "./fetchWithLimits.js";

test("fetchWithLimits returns a 304 response without a body", async (t) => {
  t.mock.method(globalThis, "fetch", async () => (
    new Response(null, { status: 304, headers: { etag: '"version-1"' } })
  ));

  const response = await fetchWithLimits("https://example.test/not-modified", {}, {
    timeoutMs: 1_000,
    maxResponseBytes: 1_024,
  });

  assert.equal(response.status, 304);
  assert.equal(response.headers.get("etag"), '"version-1"');
  assert.equal(await response.text(), "");
});

test("fetchWithLimits keeps the body and status of a normal response", async (t) => {
  t.mock.method(globalThis, "fetch", async () => (
    new Response("hello", { status: 200, headers: { "x-test": "yes" } })
  ));

  const response = await fetchWithLimits("https://example.test/ok", {}, {
    timeoutMs: 1_000,
    maxResponseBytes: 1_024,
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-test"), "yes");
  assert.equal(await response.text(), "hello");
});
