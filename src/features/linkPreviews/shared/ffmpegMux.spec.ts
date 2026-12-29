import assert from "node:assert/strict";
import test from "node:test";
import { muxVideoWithFfmpeg } from "./ffmpegMux.js";

const baseUrl = "http://media-worker.test:8788";

test("muxVideoWithFfmpeg sends both tracks to media-worker and returns the muxed buffer", async () => {
  let requestedBody = Buffer.alloc(0);
  let requestedHeaders: Headers | undefined;
  const result = await muxVideoWithFfmpeg(Buffer.from([1, 2, 3]), Buffer.from([4, 5]), {
    maxOutputBytes: 1_024,
    workerBaseUrl: baseUrl,
    workerFetcher: async (input, init) => {
      assert.equal(String(input), `${baseUrl}/media/mux`);
      assert.equal(init?.method, "POST");
      requestedBody = Buffer.from(init?.body as Uint8Array);
      requestedHeaders = new Headers(init?.headers);
      return new Response(Buffer.from("muxed-mp4"), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "9" },
      });
    },
  });
  assert.deepEqual(result, { ok: true, buffer: Buffer.from("muxed-mp4") });
  assert.equal(requestedBody.readUInt32BE(0), 3);
  assert.deepEqual([...requestedBody], [0, 0, 0, 3, 1, 2, 3, 4, 5]);
  assert.equal(requestedHeaders?.get("content-type"), "application/octet-stream");
  assert.equal(requestedHeaders?.get("x-max-output-bytes"), "1024");
});

test("muxVideoWithFfmpeg rejects before calling media-worker when already aborted", async () => {
  let called = false;
  assert.deepEqual(
    await muxVideoWithFfmpeg(Buffer.from([1]), undefined, {
      maxOutputBytes: 1_024,
      signal: AbortSignal.abort(),
      workerBaseUrl: baseUrl,
      workerFetcher: async () => {
        called = true;
        return new Response("unused");
      },
    }),
    { ok: false, reason: "aborted" },
  );
  assert.equal(called, false);
});

test("muxVideoWithFfmpeg passes through worker failure reasons and falls back when unavailable", async () => {
  for (const reason of ["ffmpeg_unavailable", "ffmpeg_failed", "too_large", "aborted"] as const) {
    assert.deepEqual(
      await muxVideoWithFfmpeg(Buffer.from([1]), undefined, {
        maxOutputBytes: 1_024,
        workerBaseUrl: baseUrl,
        workerFetcher: async () => new Response(JSON.stringify({ ok: false, reason }), {
          status: 422,
          headers: { "content-type": "application/json" },
        }),
      }),
      { ok: false, reason },
    );
  }

  for (const workerFetcher of [
    async () => new Response("unavailable", { status: 503 }),
    async () => new Response("{invalid", { status: 422 }),
    async () => {
      throw new Error("connection refused");
    },
  ]) {
    assert.deepEqual(
      await muxVideoWithFfmpeg(Buffer.from([1]), Buffer.from([2]), {
        maxOutputBytes: 1_024,
        workerBaseUrl: baseUrl,
        workerFetcher,
      }),
      { ok: false, reason: "ffmpeg_unavailable" },
    );
  }
});
