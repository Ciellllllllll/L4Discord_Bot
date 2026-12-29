import assert from "node:assert/strict";
import test from "node:test";
import { YOUTUBE_CLIENT_INIT_TIMEOUT_MS } from "./youtubeMedia.js";
import {
  createYouTubeFetch,
  DEFAULT_INIT_REQUEST_TIMEOUT_MS,
  runWithYouTubeInitRequestSignal,
  runWithYouTubeRequestSignal,
} from "./youtubeRequestSignal.js";

test("createYouTubeFetch passes the context request signal to fetch", async () => {
  const controller = new AbortController();
  let fetchSignal: AbortSignal | undefined;
  const youtubeFetch = createYouTubeFetch({
    fetchImpl: async (_input, init) => {
      fetchSignal = init?.signal ?? undefined;
      return new Response(null);
    },
  });

  await runWithYouTubeRequestSignal(controller.signal, async () => {
    await youtubeFetch("https://www.youtube.com/");
  });

  assert.ok(fetchSignal);
  assert.equal(fetchSignal.aborted, false);
  controller.abort();
  assert.equal(fetchSignal.aborted, true);
});

test("createYouTubeFetch combines the context signal with init.signal", async () => {
  for (const abortContext of [true, false]) {
    const contextController = new AbortController();
    const initController = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    const youtubeFetch = createYouTubeFetch({
      fetchImpl: async (_input, init) => {
        fetchSignal = init?.signal ?? undefined;
        return new Response(null);
      },
    });

    await runWithYouTubeRequestSignal(contextController.signal, async () => {
      await youtubeFetch("https://www.youtube.com/", { signal: initController.signal });
    });

    assert.ok(fetchSignal);
    assert.equal(fetchSignal.aborted, false);
    if (abortContext) {
      contextController.abort();
    } else {
      initController.abort();
    }
    assert.equal(fetchSignal.aborted, true);
  }
});

test("clears the per-request timeout after an initialization fetch completes", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let capturedSignal: AbortSignal | undefined;
  const youtubeFetch = createYouTubeFetch({
    fetchImpl: async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Response(null, { status: 200 });
    },
  });
  try {
    await runWithYouTubeInitRequestSignal(new AbortController().signal, 30, async () => {
      await youtubeFetch("https://www.youtube.com/sw.js_data");
    });
    assert.ok(capturedSignal);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(capturedSignal.aborted, false, "the per-request timer was not cleared");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("keeps the per-request timeout active until the initialization response body completes", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let capturedSignal: AbortSignal | undefined;
  const bodyEncoder = new TextEncoder();
  const youtubeFetch = createYouTubeFetch({
    fetchImpl: async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          controller.enqueue(bodyEncoder.encode("initialized"));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  let receivedBody = "";
  try {
    await runWithYouTubeInitRequestSignal(new AbortController().signal, 30, async () => {
      const response = await youtubeFetch("https://www.youtube.com/sw.js_data");
      receivedBody = await response.text();
    });
    assert.equal(receivedBody, "initialized");
    assert.ok(capturedSignal);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(capturedSignal.aborted, false, "the per-request timer was not cleared");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("rejects with the per-request timeout when an initialization response body stalls", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let capturedSignal: AbortSignal | undefined;
  const youtubeFetch = createYouTubeFetch({
    fetchImpl: async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      // ヘッダーは即返るが、本文は終わらない応答。
      return new Response(new ReadableStream<Uint8Array>(), { status: 200 });
    },
  });
  try {
    const startedAt = Date.now();
    await runWithYouTubeInitRequestSignal(new AbortController().signal, 30, async () => {
      await assert.rejects(
        youtubeFetch("https://www.youtube.com/sw.js_data"),
        (error: unknown) => error instanceof Error && error.name === "TimeoutError",
      );
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 20, `initialization body timed out too quickly: ${elapsed}ms`);
    assert.ok(elapsed < 1_000, `initialization body did not time out promptly: ${elapsed}ms`);
    assert.equal(capturedSignal?.aborted, true, "request signal was not aborted on timeout");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("keeps the per-request initialization timeout shorter than the whole initialization timeout", () => {
  assert.ok(DEFAULT_INIT_REQUEST_TIMEOUT_MS > 0);
  assert.ok(DEFAULT_INIT_REQUEST_TIMEOUT_MS < YOUTUBE_CLIENT_INIT_TIMEOUT_MS);
});
