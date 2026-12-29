import assert from "node:assert/strict";
import test from "node:test";
import {
  checkYouTubeVideoExistsViaWorker,
  checkYouTubeVideoPlayabilityViaWorker,
  cleanupYouTubeVideoCacheViaWorker,
  downloadYouTubeVideoViaWorker,
  fetchYouTubeChannelVideosViaWorker,
  muxVideoViaWorker,
  persistYouTubeVideoViaWorker,
  resolveYouTubeVideoMediaViaWorker,
  setMediaWorkerBaseUrl,
  setMediaWorkerLogger,
} from "./mediaWorkerClient.js";
import {
  persistClientTimeoutMs,
  resolveMediaClientTimeoutMs,
  youtubeChannelClientTimeoutMs,
  youtubeDownloadClientTimeoutMs,
  youtubePlayabilityClientTimeoutMs,
} from "./mediaWorkerTransport.js";

const baseUrl = "http://media-worker.test:8788";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("resolveYouTubeVideoMediaViaWorker sends clamped maxBytes and validates the response", async () => {
  let requestedUrl = "";
  let requestedBody: Record<string, unknown> = {};
  let requestedSignal: AbortSignal | undefined;
  const result = await resolveYouTubeVideoMediaViaWorker("https://www.youtube.com/watch?v=video-1", {
    baseUrl,
    timeoutMs: 4_321,
    maxBytes: Number.MAX_SAFE_INTEGER,
    bypassCache: true,
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requestedSignal = init?.signal ?? undefined;
      return jsonResponse({ status: "ok", mediaUrl: "https://rr.example.googlevideo.com/video.mp4" });
    },
  });
  assert.deepEqual(result, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/video.mp4",
  });
  assert.equal(requestedUrl, `${baseUrl}/youtube/resolve-media`);
  assert.deepEqual(requestedBody, {
    url: "https://www.youtube.com/watch?v=video-1",
    timeoutMs: 4_321,
    maxBytes: 1024 * 1024 * 1024,
    bypassCache: true,
  });
  assert.ok(requestedSignal instanceof AbortSignal);

  const fallback = await resolveYouTubeVideoMediaViaWorker("https://www.youtube.com/watch?v=video-2", {
    baseUrl,
    fetcher: async () => jsonResponse({ status: "fallback", reason: "no_suitable_format" }),
  });
  assert.deepEqual(fallback, { status: "fallback", reason: "no_suitable_format" });
});

test("resolveYouTubeVideoMediaViaWorker rejects invalid JSON, schema violations, non-200, and network failures", async () => {
  const responses = [
    new Response("{not json", { status: 200 }),
    jsonResponse({ status: "ok" }),
    jsonResponse({ error: "worker_busy" }, 503),
    jsonResponse({ status: "fallback", reason: "unavailable" }, 500),
  ];
  for (const response of responses) {
    const result = await resolveYouTubeVideoMediaViaWorker("https://www.youtube.com/watch?v=video-1", {
      baseUrl,
      fetcher: async () => response,
    });
    assert.deepEqual(result, { status: "fallback", reason: "media_worker_unavailable" });
  }
  const rejected = await resolveYouTubeVideoMediaViaWorker("https://www.youtube.com/watch?v=video-1", {
    baseUrl,
    fetcher: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  });
  assert.deepEqual(rejected, { status: "fallback", reason: "media_worker_unavailable" });
});

test("resolveYouTubeVideoMediaViaWorker times out without waiting forever", async () => {
  const result = await resolveYouTubeVideoMediaViaWorker("https://www.youtube.com/watch?v=video-1", {
    baseUrl,
    timeoutMs: 1,
    fetcher: async () => await new Promise<Response>(() => undefined),
  });
  assert.deepEqual(result, { status: "fallback", reason: "media_worker_unavailable" });
});

test("persistYouTubeVideoViaWorker sends settings and validates cached and fallback responses", async () => {
  let requestedBody: Record<string, unknown> = {};
  const cached = await persistYouTubeVideoViaWorker(
    { videoId: "video-1", videoUrl: "https://www.youtube.com/watch?v=video-1" },
    {
      baseUrl,
      publicBaseUrl: "https://media.example/adhd/",
      timeoutMs: 3_000,
      minFreeBytes: 1_000,
      cacheMaxBytes: 20_000,
      retentionDays: 30,
      fetcher: async (input, init) => {
        assert.equal(String(input), `${baseUrl}/youtube/persist`);
        requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          status: "cached",
          mediaUrl: "https://media.example/adhd/video-1.mp4",
          evictedVideoIds: ["old-video"],
        });
      },
    },
  );
  assert.deepEqual(cached, {
    status: "cached",
    mediaUrl: "https://media.example/adhd/video-1.mp4",
    evictedVideoIds: ["old-video"],
  });
  assert.deepEqual(requestedBody, {
    videoId: "video-1",
    videoUrl: "https://www.youtube.com/watch?v=video-1",
    publicBaseUrl: "https://media.example/adhd/",
    timeoutMs: 3_000,
    minFreeBytes: 1_000,
    cacheMaxBytes: 20_000,
    retentionDays: 30,
  });

  const fallback = await persistYouTubeVideoViaWorker(
    { videoId: "video-2", videoUrl: "https://www.youtube.com/watch?v=video-2" },
    {
      baseUrl,
      publicBaseUrl: "https://media.example/adhd/",
      timeoutMs: 3_000,
      minFreeBytes: 0,
      fetcher: async () => jsonResponse({
        status: "fallback",
        reason: "download_error",
        googleVideoUrl: "https://rr.example.googlevideo.com/video-2.mp4",
        evictedVideoIds: ["video-1"],
      }),
    },
  );
  assert.deepEqual(fallback, {
    status: "fallback",
    reason: "download_error",
    googleVideoUrl: "https://rr.example.googlevideo.com/video-2.mp4",
    evictedVideoIds: ["video-1"],
  });
});

test("persistYouTubeVideoViaWorker treats invalid responses and connection failures as safe fallbacks", async () => {
  const invalid = await persistYouTubeVideoViaWorker(
    { videoId: "video-1", videoUrl: "https://www.youtube.com/watch?v=video-1" },
    {
      baseUrl,
      publicBaseUrl: "https://media.example/adhd/",
      timeoutMs: 3_000,
      minFreeBytes: 0,
      fetcher: async () => new Response("{broken", { status: 200 }),
    },
  );
  assert.deepEqual(invalid, {
    status: "fallback",
    reason: "media_worker_unavailable",
    evictedVideoIds: [],
  });
  const unavailable = await persistYouTubeVideoViaWorker(
    { videoId: "video-1", videoUrl: "https://www.youtube.com/watch?v=video-1" },
    {
      baseUrl,
      publicBaseUrl: "https://media.example/adhd/",
      timeoutMs: 3_000,
      minFreeBytes: 0,
      fetcher: async () => {
        throw new Error("connection refused");
      },
    },
  );
  assert.deepEqual(unavailable, {
    status: "fallback",
    reason: "media_worker_unavailable",
    evictedVideoIds: [],
  });
});

test("cleanupYouTubeVideoCacheViaWorker returns evicted ids or marks the worker unavailable", async () => {
  let body: Record<string, unknown> = {};
  const ok = await cleanupYouTubeVideoCacheViaWorker({
    baseUrl,
    cacheMaxBytes: 100,
    retentionDays: 7,
    fetcher: async (input, init) => {
      assert.equal(String(input), `${baseUrl}/youtube/cache/cleanup`);
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ evictedVideoIds: ["video-1", "video-2"] });
    },
  });
  assert.deepEqual(body, { cacheMaxBytes: 100, retentionDays: 7 });
  assert.deepEqual(ok, { status: "ok", evictedVideoIds: ["video-1", "video-2"] });

  const warnings: unknown[] = [];
  setMediaWorkerLogger({ warn: (details: unknown) => { warnings.push(details); } });
  const invalid = await cleanupYouTubeVideoCacheViaWorker({
    baseUrl,
    fetcher: async () => jsonResponse({ evictedVideoIds: "not-an-array" }),
  });
  assert.deepEqual(invalid, { status: "unavailable" });
  assert.equal(warnings.length, 1);

  const unavailable = await cleanupYouTubeVideoCacheViaWorker({
    baseUrl,
    fetcher: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(unavailable, { status: "unavailable" });
  assert.equal(warnings.length, 2);
});

test("checkYouTubeVideoExistsViaWorker distinguishes existing, missing, and unavailable workers", async () => {
  const responses: Array<{
    response: Response | Error;
    expected: { status: "ok"; exists: boolean } | { status: "unavailable" };
  }> = [
    { response: jsonResponse({ exists: true }), expected: { status: "ok", exists: true } },
    { response: jsonResponse({ exists: false }), expected: { status: "ok", exists: false } },
    { response: new Response("{invalid", { status: 200 }), expected: { status: "unavailable" } },
    { response: jsonResponse({ exists: "yes" }), expected: { status: "unavailable" } },
    { response: jsonResponse({ error: "worker_busy" }, 503), expected: { status: "unavailable" } },
    { response: new Error("connection refused"), expected: { status: "unavailable" } },
  ];
  for (const item of responses) {
    const result = await checkYouTubeVideoExistsViaWorker("video-1", {
      baseUrl,
      fetcher: async (input) => {
        assert.equal(String(input), `${baseUrl}/youtube/cache/exists`);
        if (item.response instanceof Error) {
          throw item.response;
        }
        return item.response;
      },
    });
    assert.deepEqual(result, item.expected);
  }
});

test("client request timeouts are not shorter than media-worker internal processing time", () => {
  const operationTimeoutMs = 12_345;
  // media-worker の単発処理の目安。channel-videos と playability は、クライアント取得待ちも
  // 含めて 1 つの timeoutMs で打ち切る。resolve は内部で最大 2 回試行、persist は複数段階で
  // 処理し、初回の ffmpeg 確認に最大 5 秒かかる。ダウンロードは 1 回の timeoutMs を使う。
  // Bot 側はこれにワーカーの待ち行列待機と通信オーバーヘッドの余裕を見込む
  // （同一 videoId の先行処理待ちは含めない）。
  const workerSingleRunEstimateMs = {
    resolve: operationTimeoutMs * 2,
    persist: Math.ceil(operationTimeoutMs * 4.7) + 1_000,
    channel: operationTimeoutMs,
    playability: operationTimeoutMs,
    download: operationTimeoutMs,
  };
  const minQueueMarginMs = 15_000;
  assert.ok(resolveMediaClientTimeoutMs(operationTimeoutMs) >= workerSingleRunEstimateMs.resolve + 10_000);
  assert.ok(persistClientTimeoutMs(operationTimeoutMs) >= workerSingleRunEstimateMs.persist + 30_000);
  assert.ok(
    youtubeChannelClientTimeoutMs(operationTimeoutMs) >=
      workerSingleRunEstimateMs.channel + minQueueMarginMs,
  );
  assert.ok(
    youtubePlayabilityClientTimeoutMs(operationTimeoutMs) >= workerSingleRunEstimateMs.playability + minQueueMarginMs,
  );
  assert.ok(
    youtubeDownloadClientTimeoutMs(operationTimeoutMs) >= workerSingleRunEstimateMs.download + minQueueMarginMs,
  );
  assert.equal(resolveMediaClientTimeoutMs(operationTimeoutMs), operationTimeoutMs * 2 + 10_000);
  assert.equal(persistClientTimeoutMs(operationTimeoutMs), operationTimeoutMs * 5 + 30_000);
  assert.equal(youtubeChannelClientTimeoutMs(operationTimeoutMs), operationTimeoutMs * 4 + 15_000);
  assert.equal(youtubePlayabilityClientTimeoutMs(operationTimeoutMs), operationTimeoutMs * 3 + 15_000);
  assert.equal(youtubeDownloadClientTimeoutMs(operationTimeoutMs), operationTimeoutMs + 15_000);

  // 30 秒設定でも、待ち行列待機と通信オーバーヘッドの余裕を載せた期限になる。
  const maxOperationTimeoutMs = 30_000;
  assert.ok(youtubeChannelClientTimeoutMs(maxOperationTimeoutMs) >= maxOperationTimeoutMs + minQueueMarginMs);
  assert.ok(youtubePlayabilityClientTimeoutMs(maxOperationTimeoutMs) >= maxOperationTimeoutMs + minQueueMarginMs);
});

test("fetchYouTubeChannelVideosViaWorker validates channel lists and hides worker failures", async () => {
  const ok = await fetchYouTubeChannelVideosViaWorker("UC123", {
    baseUrl,
    timeoutMs: 4_000,
    fetcher: async (input, init) => {
      assert.equal(String(input), `${baseUrl}/youtube/channel-videos`);
      assert.deepEqual(JSON.parse(String(init?.body)), { channelId: "UC123", timeoutMs: 4_000 });
      return jsonResponse({
        ok: true,
        channelTitle: "channel",
        videos: [{ videoId: "v1", title: "title", publishedText: "1 hour ago" }],
      });
    },
  });
  assert.deepEqual(ok, {
    ok: true,
    channelTitle: "channel",
    videos: [{ videoId: "v1", title: "title", publishedText: "1 hour ago" }],
  });

  const workerError = await fetchYouTubeChannelVideosViaWorker("UC123", {
    baseUrl,
    fetcher: async () => jsonResponse({ ok: false, error: "代替手段での取得に失敗しました。" }),
  });
  assert.deepEqual(workerError, { ok: false, error: "代替手段での取得に失敗しました。" });

  for (const response of [
    new Response("{invalid", { status: 200 }),
    jsonResponse({ ok: true, channelTitle: "channel", videos: [{ title: "missing id" }] }),
    jsonResponse({ error: "worker_busy" }, 503),
  ]) {
    const result = await fetchYouTubeChannelVideosViaWorker("UC123", {
      baseUrl,
      fetcher: async () => response,
    });
    assert.deepEqual(result, { ok: false, error: "メディアワーカーに接続できませんでした。" });
  }
  const unreachable = await fetchYouTubeChannelVideosViaWorker("UC123", {
    baseUrl,
    fetcher: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(unreachable, { ok: false, error: "メディアワーカーに接続できませんでした。" });
});

test("checkYouTubeVideoPlayabilityViaWorker returns playability and throws on worker errors", async () => {
  for (const [playable, expected] of [[true, true], [false, false]] as const) {
    const result = await checkYouTubeVideoPlayabilityViaWorker("video-1", {
      baseUrl,
      fetcher: async (input, init) => {
        assert.equal(String(input), `${baseUrl}/youtube/playability`);
        assert.deepEqual(JSON.parse(String(init?.body)), { videoId: "video-1", timeoutMs: 10_000 });
        return jsonResponse({ ok: true, playable });
      },
    });
    assert.equal(result, expected);
  }
  await assert.rejects(
    () => checkYouTubeVideoPlayabilityViaWorker("video-1", {
      baseUrl,
      fetcher: async () => jsonResponse({ ok: false, error: "timeout" }),
    }),
    /timeout/,
  );
  for (const fetcher of [
    async () => new Response("{invalid", { status: 200 }),
    async () => jsonResponse({ ok: true }, 200),
    async () => jsonResponse({ error: "worker_busy" }, 503),
    async () => {
      throw new Error("connection refused");
    },
  ]) {
    await assert.rejects(
      () => checkYouTubeVideoPlayabilityViaWorker("video-1", { baseUrl, fetcher }),
      /メディアワーカーに接続できませんでした。/,
    );
  }
});

test("downloadYouTubeVideoViaWorker clamps maxBytes and handles binary responses and failures", async () => {
  let requestedBody: Record<string, unknown> = {};
  const ok = await downloadYouTubeVideoViaWorker("https://rr.example.googlevideo.com/video.mp4", {
    baseUrl,
    maxBytes: Number.MAX_SAFE_INTEGER,
    timeoutMs: 2_000,
    fetcher: async (input, init) => {
      assert.equal(String(input), `${baseUrl}/youtube/download`);
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(Buffer.from("video-data"), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "10" },
      });
    },
  });
  assert.equal(ok?.toString(), "video-data");
  assert.deepEqual(requestedBody, {
    mediaUrl: "https://rr.example.googlevideo.com/video.mp4",
    maxBytes: 100 * 1024 * 1024,
    timeoutMs: 2_000,
  });

  const nonVideo = await downloadYouTubeVideoViaWorker("https://rr.example.googlevideo.com/video.mp4", {
    baseUrl,
    maxBytes: 1_024,
    fetcher: async () => new Response("not video", {
      status: 200,
      headers: { "content-type": "text/html" },
    }),
  });
  assert.equal(nonVideo, undefined);

  const tooLarge = await downloadYouTubeVideoViaWorker("https://rr.example.googlevideo.com/video.mp4", {
    baseUrl,
    maxBytes: 1_024,
    fetcher: async () => new Response(Buffer.alloc(1_025), {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "1025" },
    }),
  });
  assert.equal(tooLarge, undefined);

  for (const fetcher of [
    async () => jsonResponse({ ok: false, reason: "video_too_large" }, 422),
    async () => new Response("unavailable", { status: 503 }),
    async () => {
      throw new Error("connection refused");
    },
  ]) {
    const result = await downloadYouTubeVideoViaWorker("https://rr.example.googlevideo.com/video.mp4", {
      baseUrl,
      maxBytes: 1_024,
      fetcher,
    });
    assert.equal(result, undefined);
  }
});

test("muxVideoViaWorker posts binary tracks with length prefix and parses success and 422 responses", async () => {
  const video = Buffer.from([1, 2, 3]);
  const audio = Buffer.from([4, 5]);
  let requestedBody = Buffer.alloc(0);
  let requestedHeaders: Headers | undefined;
  const ok = await muxVideoViaWorker(video, audio, {
    baseUrl,
    maxOutputBytes: 1_024,
    fetcher: async (input, init) => {
      assert.equal(String(input), `${baseUrl}/media/mux`);
      assert.equal(init?.method, "POST");
      requestedBody = Buffer.from(init?.body as Uint8Array);
      requestedHeaders = new Headers(init?.headers);
      return new Response(Buffer.from("muxed"), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "5" },
      });
    },
  });
  assert.deepEqual(ok, { ok: true, buffer: Buffer.from("muxed") });
  assert.equal(requestedBody.readUInt32BE(0), video.byteLength);
  assert.deepEqual([...requestedBody], [0, 0, 0, 3, 1, 2, 3, 4, 5]);
  assert.equal(requestedHeaders?.get("content-type"), "application/octet-stream");
  assert.equal(requestedHeaders?.get("x-max-output-bytes"), "1024");

  const withoutAudio = await muxVideoViaWorker(video, undefined, {
    baseUrl,
    maxOutputBytes: 1_024,
    fetcher: async (_input, init) => {
      assert.deepEqual([...Buffer.from(init?.body as Uint8Array)], [0, 0, 0, 3, 1, 2, 3]);
      return new Response(Buffer.from("video-only"), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    },
  });
  assert.deepEqual(withoutAudio, { ok: true, buffer: Buffer.from("video-only") });

  for (const reason of ["ffmpeg_unavailable", "ffmpeg_failed", "too_large", "aborted"] as const) {
    const result = await muxVideoViaWorker(video, audio, {
      baseUrl,
      maxOutputBytes: 1_024,
      fetcher: async () => jsonResponse({ ok: false, reason }, 422),
    });
    assert.deepEqual(result, { ok: false, reason });
  }
});

test("muxVideoViaWorker maps invalid 422 responses, unavailable workers, and aborts safely", async () => {
  const video = Buffer.from([1]);
  for (const response of [
    new Response("{invalid", { status: 422 }),
    jsonResponse({ ok: false, reason: "unknown_reason" }, 422),
  ]) {
    const result = await muxVideoViaWorker(video, undefined, {
      baseUrl,
      maxOutputBytes: 1_024,
      fetcher: async () => response,
    });
    assert.deepEqual(result, { ok: false, reason: "ffmpeg_unavailable" });
  }
  for (const fetcher of [
    async () => new Response("unavailable", { status: 503 }),
    async () => {
      throw new Error("connection refused");
    },
  ]) {
    const result = await muxVideoViaWorker(video, undefined, {
      baseUrl,
      maxOutputBytes: 1_024,
      fetcher,
    });
    assert.deepEqual(result, { ok: false, reason: "ffmpeg_unavailable" });
  }
  const aborted = await muxVideoViaWorker(video, undefined, {
    baseUrl,
    maxOutputBytes: 1_024,
    signal: AbortSignal.abort(),
    fetcher: async () => {
      throw new Error("must not be called");
    },
  });
  assert.deepEqual(aborted, { ok: false, reason: "aborted" });

  const tooLarge = await muxVideoViaWorker(video, undefined, {
    baseUrl,
    maxOutputBytes: 2,
    fetcher: async () => new Response(Buffer.from("large"), {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "5" },
    }),
  });
  assert.deepEqual(tooLarge, { ok: false, reason: "too_large" });
});

test("setMediaWorkerBaseUrl changes the default endpoint and trims trailing slashes", async () => {
  setMediaWorkerBaseUrl(`${baseUrl}/`);
  let requestedUrl = "";
  const result = await resolveYouTubeVideoMediaViaWorker("https://www.youtube.com/watch?v=video-1", {
    fetcher: async (input) => {
      requestedUrl = String(input);
      return jsonResponse({ status: "fallback", reason: "timeout" });
    },
  });
  assert.equal(requestedUrl, `${baseUrl}/youtube/resolve-media`);
  assert.deepEqual(result, { status: "fallback", reason: "timeout" });
});
