import assert from "node:assert/strict";
import test from "node:test";
import {
  extractYouTubeVideoId,
  isGoogleVideoMediaUrl,
  resolveYouTubeVideoMedia,
  resolveYouTubeVideoMediaWithRetry,
  setYouTubeMediaLogger,
} from "./youtubeVideoMedia.js";

test("extractYouTubeVideoId reads supported YouTube URL forms and ignores other URLs", () => {
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/watch?v=abc123"), "abc123");
  assert.equal(extractYouTubeVideoId("https://youtu.be/xyz789."), "xyz789");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/shorts/short1"), "short1");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/live/live1"), "live1");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/embed/embed1"), "embed1");
  assert.equal(extractYouTubeVideoId("http://www.youtube.com/watch?v=http"), null);
  assert.equal(extractYouTubeVideoId("https://example.com/watch?v=abc"), null);
  assert.equal(extractYouTubeVideoId("not a url"), null);
});

test("isGoogleVideoMediaUrl accepts only HTTPS googlevideo hosts", () => {
  assert.equal(isGoogleVideoMediaUrl("https://rr1---sn.googlevideo.com/videoplayback"), true);
  assert.equal(isGoogleVideoMediaUrl("https://googlevideo.com/video"), true);
  assert.equal(isGoogleVideoMediaUrl("http://rr1---sn.googlevideo.com/videoplayback"), false);
  assert.equal(isGoogleVideoMediaUrl("https://example.com/video.mp4"), false);
  assert.equal(isGoogleVideoMediaUrl("not a url"), false);
});

test("resolveYouTubeVideoMedia rejects invalid URLs without calling the worker", async () => {
  let fetchCalls = 0;
  const result = await resolveYouTubeVideoMedia("http://www.youtube.com/watch?v=http", {
    baseUrl: "http://media-worker.test:8788",
    fetcher: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ status: "ok", mediaUrl: "https://rr.example/v.mp4" }));
    },
  });
  assert.deepEqual(result, { status: "fallback", reason: "invalid_url" });
  assert.equal(fetchCalls, 0);
});

test("resolveYouTubeVideoMedia delegates to the media worker and logs fallback reasons", async () => {
  const warnings: unknown[] = [];
  setYouTubeMediaLogger({ warn: (details: unknown) => { warnings.push(details); } });
  let requestedUrl = "";
  let requestedBody: Record<string, unknown> = {};
  const ok = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=video-ok", {
    baseUrl: "http://media-worker.test:8788",
    timeoutMs: 2_000,
    maxBytes: 30 * 1024 * 1024,
    bypassCache: true,
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        status: "ok",
        mediaUrl: "https://rr.example.googlevideo.com/ok.mp4",
      }), { status: 200 });
    },
  });
  assert.deepEqual(ok, { status: "ok", mediaUrl: "https://rr.example.googlevideo.com/ok.mp4" });
  assert.equal(requestedUrl, "http://media-worker.test:8788/youtube/resolve-media");
  assert.deepEqual(requestedBody, {
    url: "https://www.youtube.com/watch?v=video-ok",
    timeoutMs: 2_000,
    maxBytes: 30 * 1024 * 1024,
    bypassCache: true,
  });

  const fallback = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=video-fallback", {
    baseUrl: "http://media-worker.test:8788",
    fetcher: async () => new Response(JSON.stringify({
      status: "fallback",
      reason: "no_suitable_format",
    }), { status: 200 }),
  });
  assert.deepEqual(fallback, { status: "fallback", reason: "no_suitable_format" });
  assert.equal(warnings.length, 1);

  const unavailable = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=video-down", {
    baseUrl: "http://media-worker.test:8788",
    fetcher: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(unavailable, { status: "fallback", reason: "media_worker_unavailable" });
  assert.equal(warnings.length, 2);
});

test("resolveYouTubeVideoMediaWithRetry retries once with bypassCache and validates Google URLs", async () => {
  const retryCalls: Array<{ bypassCache?: boolean }> = [];
  const waits: number[] = [];
  const retried = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=retry-success",
    { timeoutMs: 1234 },
    {
      resolver: async (_url, options) => {
        retryCalls.push({ bypassCache: options?.bypassCache });
        return retryCalls.length === 1
          ? { status: "fallback", reason: "timeout" }
          : { status: "ok", mediaUrl: "https://rr.example.googlevideo.com/retry-success.mp4" };
      },
      wait: async (delayMs) => { waits.push(delayMs); },
    },
  );
  assert.deepEqual(retried, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/retry-success.mp4",
  });
  assert.deepEqual(retryCalls, [{ bypassCache: undefined }, { bypassCache: true }]);
  assert.deepEqual(waits, [500]);

  let invalidAttempts = 0;
  const invalidGoogleUrl = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=invalid-google-url",
    {},
    {
      resolver: async () => {
        invalidAttempts += 1;
        return { status: "ok", mediaUrl: "https://example.com/not-google.mp4" };
      },
      wait: async () => undefined,
    },
  );
  assert.deepEqual(invalidGoogleUrl, { status: "fallback", reason: "invalid_google_url" });
  assert.equal(invalidAttempts, 2);

  let exceptionAttempts = 0;
  const exception = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=retry-exception",
    {},
    {
      resolver: async () => {
        exceptionAttempts += 1;
        throw new Error("temporary failure");
      },
      wait: async () => undefined,
    },
  );
  assert.deepEqual(exception, { status: "fallback", reason: "media_worker_unavailable" });
  assert.equal(exceptionAttempts, 2);
});

test("resolveYouTubeVideoMediaWithRetry calls the default media-worker once because the worker retries internally", async () => {
  let fetchCalls = 0;
  const fallback = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=worker-once",
    {
      baseUrl: "http://media-worker.test:8788",
      fetcher: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ status: "fallback", reason: "timeout" }), { status: 200 });
      },
    },
  );
  assert.deepEqual(fallback, { status: "fallback", reason: "timeout" });
  assert.equal(fetchCalls, 1);

  let invalidCalls = 0;
  const invalidGoogleUrl = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=worker-invalid",
    {
      baseUrl: "http://media-worker.test:8788",
      fetcher: async () => {
        invalidCalls += 1;
        return new Response(
          JSON.stringify({ status: "ok", mediaUrl: "https://example.com/not-google.mp4" }),
          { status: 200 },
        );
      },
    },
  );
  assert.deepEqual(invalidGoogleUrl, { status: "fallback", reason: "invalid_google_url" });
  assert.equal(invalidCalls, 1);

  // 既定の関数を resolver に明示した場合も、同じ既定経路なので1回だけ呼ぶ。
  let explicitDefaultCalls = 0;
  const explicitDefaultFallback = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=worker-explicit-default",
    {
      baseUrl: "http://media-worker.test:8788",
      fetcher: async () => {
        explicitDefaultCalls += 1;
        return new Response(JSON.stringify({ status: "fallback", reason: "timeout" }), { status: 200 });
      },
    },
    { resolver: resolveYouTubeVideoMedia },
  );
  assert.deepEqual(explicitDefaultFallback, { status: "fallback", reason: "timeout" });
  assert.equal(explicitDefaultCalls, 1);
});
