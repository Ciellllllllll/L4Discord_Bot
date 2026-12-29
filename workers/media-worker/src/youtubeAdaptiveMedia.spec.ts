import assert from "node:assert/strict";
import test from "node:test";
import {
  createYouTubeAdaptiveClient,
  resolveYouTubeAdaptiveVideoMedia,
  type YouTubeAdaptiveClient,
} from "./youtubeAdaptiveMedia.js";
import { YOUTUBE_CLIENT_INIT_TIMEOUT_MS } from "./youtubeMedia.js";
import { createYouTubeFetch } from "./youtubeRequestSignal.js";

test("propagates the caller abort signal to getBasicInfo fetch", async () => {
  const keepAlive = setTimeout(() => undefined, 10_000);
  try {
    const controller = new AbortController();
    let operationSignal: AbortSignal | undefined;
    let operationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      operationStarted = resolve;
    });
    const clientFetch = createYouTubeFetch({
      fetchImpl: (_input, init) => {
        const signal = init?.signal ?? undefined;
        operationSignal = signal;
        operationStarted();
        return new Promise<Response>((_resolve, reject) => {
          if (!signal) {
            reject(new Error("missing AbortSignal"));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const clientFactory = async (): Promise<YouTubeAdaptiveClient> => ({
      getBasicInfo: async () => {
        await clientFetch("https://example.invalid/player", {});
        return {};
      },
    });

    const promise = resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveAbort", {
      timeoutMs: 5_000,
      clientFactory,
      signal: controller.signal,
    });
    await started;
    assert.ok(operationSignal);
    assert.equal(operationSignal.aborted, false);
    const startedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    const result = await promise;
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(result, { status: "fallback", reason: "aborted" });
    assert.equal(operationSignal.aborted, true);
    assert.ok(elapsed < 500, `caller abort signal was not propagated promptly: ${elapsed}ms`);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("clears the operation timeout after a successful adaptive resolve", async () => {
  let capturedSignal: AbortSignal | undefined;
  const clientFactory = async (): Promise<YouTubeAdaptiveClient> => ({
    getBasicInfo: async () => {
      const requestFetch = createYouTubeFetch({
        fetchImpl: (_input, init) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve(new Response(null, { status: 200 }));
        },
      });
      await requestFetch("https://example.invalid/player", {});
      return {
        streaming_data: {
          adaptive_formats: [
            {
              url: "https://rr.example.googlevideo.com/adaptive-audio.mp4",
              mime_type: "audio/mp4; codecs=\"mp4a.40.2\"",
              has_audio: true,
              content_length: 100,
            },
            {
              url: "https://rr.example.googlevideo.com/adaptive-video.mp4",
              mime_type: "video/mp4; codecs=\"avc1.64001F\"",
              has_video: true,
              width: 1280,
              height: 720,
              content_length: 100,
            },
          ],
        },
      };
    },
  });

  const result = await resolveYouTubeAdaptiveVideoMedia(
    "https://www.youtube.com/watch?v=adaptiveClearTimeout",
    { timeoutMs: 30, clientFactory },
  );

  assert.equal(result.status, "ok");
  assert.ok(capturedSignal, "the adaptive resolve did not capture an AbortSignal");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    capturedSignal.aborted,
    false,
    "the operation timeout aborted the signal after success",
  );
});

test("keeps the shared adaptive client when a caller times out", async () => {
  const originalFetch = globalThis.fetch;
  const operationSignals: AbortSignal[] = [];
  let fetchCount = 0;
  const stubbedFetch: typeof fetch = (_input, init) => {
    fetchCount += 1;
    // 最初の2回は共有クライアント生成時の取得。500 でもローカル生成に切り替わって成功する。
    if (fetchCount <= 2) {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    const signal = init?.signal ?? undefined;
    if (!signal) {
      return Promise.reject(new Error("missing AbortSignal"));
    }
    operationSignals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const keepAlive = setTimeout(() => undefined, 5_000);
  globalThis.fetch = stubbedFetch;
  try {
    const first = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveTimeout1", {
      timeoutMs: 50,
    });
    assert.deepEqual(first, { status: "fallback", reason: "adaptive_timeout" });
    assert.ok(operationSignals.length > 0, "the operation did not invoke fetch");
    assert.ok(operationSignals.every((signal) => signal.aborted), "operation signals were not aborted");

    const callsBeforeSecond = fetchCount;
    const second = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveTimeout2", {
      timeoutMs: 100,
    });
    assert.deepEqual(second, { status: "fallback", reason: "adaptive_timeout" });
    assert.equal(
      fetchCount - callsBeforeSecond,
      1,
      "the shared client was recreated after a caller timeout",
    );
    assert.ok(operationSignals.every((signal) => signal.aborted), "second operation signal was not aborted");
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("keeps an in-progress shared adaptive client when callers time out during creation", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const initRequests: string[] = [];
  const pendingInitRejections: Array<(error: Error) => void> = [];
  let phase: "warmup" | "hanging" = "warmup";
  const stubbedFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequests.push(url);
      if (phase === "warmup") {
        return Promise.resolve(new Response(null, { status: 500 }));
      }
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal ?? undefined;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        pendingInitRejections.push(reject);
      });
    }
    if (phase === "warmup") {
      return Promise.reject(new Error("getBasicInfo request failed"));
    }
    return new Promise<Response>(() => undefined);
  };
  globalThis.fetch = stubbedFetch;
  try {
    // 前のテストの共有クライアントが残っていれば、先に非タイムアウトエラーで破棄する。
    const warmup = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveBuildingWarmup", {
      timeoutMs: 1_000,
    });
    assert.deepEqual(warmup, { status: "fallback", reason: "adaptive_fetch_error" });

    phase = "hanging";
    const initRequestsBefore = initRequests.length;
    const first = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveBuilding1", {
      timeoutMs: 30,
    });
    assert.deepEqual(first, { status: "fallback", reason: "adaptive_timeout" });
    assert.ok(initRequests.length > initRequestsBefore, "the first call did not start initialization");

    const initRequestsBeforeSecond = initRequests.length;
    const second = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveBuilding2", {
      timeoutMs: 30,
    });
    assert.deepEqual(second, { status: "fallback", reason: "adaptive_timeout" });
    assert.equal(
      initRequests.length,
      initRequestsBeforeSecond,
      "a caller timeout discarded the shared client that was still being created",
    );
  } finally {
    for (const reject of pendingInitRejections) {
      reject(new Error("test cleanup"));
    }
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("recreates the shared adaptive client after getBasicInfo fails with a non-timeout error", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  const stubbedFetch: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    requestedUrls.push(url);
    // 共有クライアント生成時の取得は 500 でもローカル生成へ切り替わって成功する。
    // 生成後の getBasicInfo だけを非タイムアウトエラーで失敗させる。
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    return Promise.reject(new Error("getBasicInfo request failed"));
  };
  globalThis.fetch = stubbedFetch;
  try {
    const first = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveError1", {
      timeoutMs: 2_000,
    });
    assert.deepEqual(first, { status: "fallback", reason: "adaptive_fetch_error" });

    const callsBeforeSecond = requestedUrls.length;
    const second = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveError2", {
      timeoutMs: 2_000,
    });
    assert.deepEqual(second, { status: "fallback", reason: "adaptive_fetch_error" });
    const secondCallUrls = requestedUrls.slice(callsBeforeSecond);
    assert.ok(
      secondCallUrls.some((url) => url.includes("/sw.js_data"))
        && secondCallUrls.some((url) => url.includes("/youtubei/v1/config")),
      `the shared client was not recreated after getBasicInfo failed: ${secondCallUrls.join(", ")}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recreates the shared adaptive client and recovers when YouTube reports a video is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  const initRequests: string[] = [];
  let playerRequests = 0;
  const validResponse = {
    playabilityStatus: { status: "OK" },
    streamingData: {
      expiresInSeconds: "3600",
      adaptiveFormats: [
        {
          url: "https://rr.example.googlevideo.com/adaptive-video.mp4",
          mimeType: "video/mp4; codecs=\"avc1.64001F\"",
          width: 1280,
          height: 720,
          bitrate: 1_000_000,
          contentLength: 100_000,
          qualityLabel: "720p",
        },
        {
          url: "https://rr.example.googlevideo.com/adaptive-audio.mp4",
          mimeType: "audio/mp4; codecs=\"mp4a.40.2\"",
          bitrate: 128_000,
          contentLength: 50_000,
          audioQuality: "AUDIO_QUALITY_MEDIUM",
          audioSampleRate: "44100",
          audioChannels: 2,
          audioTrack: { audioIsDefault: true },
        },
      ],
    },
  };
  const stubbedFetch: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    // 共有クライアント生成時の取得は 500 でもローカル生成へ切り替わって成功する。
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequests.push(url);
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    playerRequests += 1;
    if (playerRequests === 1) {
      return Promise.reject(new Error("This video is unavailable"));
    }
    return Promise.resolve(new Response(JSON.stringify(validResponse), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  };
  globalThis.fetch = stubbedFetch;
  try {
    const first = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveUnavailable1", {
      timeoutMs: 2_000,
    });
    assert.deepEqual(first, { status: "fallback", reason: "adaptive_fetch_error" });
    const initRequestsAfterFirst = initRequests.length;

    const second = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveUnavailable2", {
      timeoutMs: 2_000,
    });
    assert.deepEqual(second, {
      status: "ok",
      videoUrl: "https://rr.example.googlevideo.com/adaptive-video.mp4",
      videoBytes: 100_000,
      audioUrl: "https://rr.example.googlevideo.com/adaptive-audio.mp4",
      audioBytes: 50_000,
      shortSide: 720,
    });
    assert.ok(
      initRequests.length > initRequestsAfterFirst,
      "the shared adaptive client was not recreated after an unavailable error",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not discard a newer shared adaptive client when an earlier call fails late", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  let initRequestCount = 0;
  let firstCallStarted!: () => void;
  const firstCallReady = new Promise<void>((resolve) => {
    firstCallStarted = resolve;
  });
  let releaseFirstCall!: () => void;
  const firstCallGate = new Promise<void>((resolve) => {
    releaseFirstCall = resolve;
  });
  const stubbedFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    // 共有クライアント生成時の取得。500 でもローカル生成に切り替わって成功する。
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequestCount += 1;
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"videoId":"lateA"')) {
      firstCallStarted();
      return firstCallGate.then((): never => {
        throw new Error("late getBasicInfo failure");
      });
    }
    if (body.includes('"videoId":"failB"')) {
      return Promise.reject(new Error("getBasicInfo request failed"));
    }
    return Promise.resolve(new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  };
  globalThis.fetch = stubbedFetch;
  try {
    const callA = resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=lateA", {
      timeoutMs: 2_000,
    });
    await firstCallReady;

    const resultB = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=failB", {
      timeoutMs: 2_000,
    });
    assert.deepEqual(resultB, { status: "fallback", reason: "adaptive_fetch_error" });
    const initRequestsBeforeC = initRequestCount;

    const resultC = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=createC", {
      timeoutMs: 2_000,
    });
    assert.equal(resultC.status, "fallback");
    assert.ok(
      initRequestCount > initRequestsBeforeC,
      "the shared client was not recreated after call B failed",
    );
    const initRequestsAfterC = initRequestCount;

    releaseFirstCall();
    const resultA = await callA;
    assert.deepEqual(resultA, { status: "fallback", reason: "adaptive_fetch_error" });

    const resultD = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=afterLateFailure", {
      timeoutMs: 2_000,
    });
    assert.equal(resultD.status, "fallback");
    assert.equal(
      initRequestCount,
      initRequestsAfterC,
      "the late failure of call A discarded the newer shared client",
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("fails shared client initialization at the initialization timeout when YouTube does not respond", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const observedSignals: AbortSignal[] = [];
  globalThis.fetch = (_input, init) => {
    const signal = init?.signal ?? undefined;
    if (signal) {
      observedSignals.push(signal);
    }
    // 信号を無視して応答しない初期化を再現する。
    return new Promise<Response>(() => undefined);
  };
  try {
    const startedAt = Date.now();
    await assert.rejects(
      createYouTubeAdaptiveClient(50),
      (error: unknown) => error instanceof Error
        && (error.name === "TimeoutError" || error.name === "AbortError"),
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 30, `client initialization returned too quickly: ${elapsed}ms`);
    assert.ok(elapsed < 1_000, `client initialization did not time out promptly: ${elapsed}ms`);
    assert.ok(observedSignals.length > 0, "client initialization did not invoke fetch");
    assert.ok(observedSignals.every((signal) => signal.aborted), "initialization signals were not aborted");
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("discards a failed shared adaptive client initialization and creates a new client on retry", async () => {
  const originalFetch = globalThis.fetch;
  const originalAbortSignalTimeout = AbortSignal.timeout;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const initRequests: string[] = [];
  let phase: "hanging" | "available" = "available";
  const waitUntilAbort = (init: RequestInit | undefined): Promise<Response> => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal ?? undefined;
    if (!signal) {
      reject(new Error("missing AbortSignal"));
      return;
    }
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const stubbedFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequests.push(url);
      if (phase === "hanging") {
        return waitUntilAbort(init);
      }
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    if (phase === "hanging") {
      return waitUntilAbort(init);
    }
    return Promise.reject(new Error("getBasicInfo request failed"));
  };
  globalThis.fetch = stubbedFetch;
  AbortSignal.timeout = (milliseconds: number): AbortSignal => originalAbortSignalTimeout.call(
    AbortSignal,
    milliseconds === YOUTUBE_CLIENT_INIT_TIMEOUT_MS ? 50 : milliseconds,
  );
  try {
    // 前のテストの共有クライアントが残っていれば、先に非タイムアウトエラーで破棄する。
    const warmup = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveInitWarmup", {
      timeoutMs: 1_000,
    });
    assert.deepEqual(warmup, { status: "fallback", reason: "adaptive_fetch_error" });

    phase = "hanging";
    const initRequestsBefore = initRequests.length;
    const first = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveInitFail", {
      timeoutMs: 5_000,
    });
    assert.deepEqual(first, { status: "fallback", reason: "adaptive_timeout" });
    assert.ok(initRequests.length > initRequestsBefore, "the first call did not start initialization");

    phase = "available";
    const initRequestsAfterFirst = initRequests.length;
    const second = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptiveInitRecovered", {
      timeoutMs: 1_000,
    });
    assert.deepEqual(second, { status: "fallback", reason: "adaptive_fetch_error" });
    assert.ok(
      initRequests.length > initRequestsAfterFirst,
      "the failed initialization was not discarded before the retry",
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
    AbortSignal.timeout = originalAbortSignalTimeout;
  }
});
