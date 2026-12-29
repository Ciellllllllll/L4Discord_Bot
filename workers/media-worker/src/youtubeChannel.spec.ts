import assert from "node:assert/strict";
import test from "node:test";
import type { Innertube } from "youtubei.js";
import {
  createYouTubeChannelClient,
  fetchYouTubeChannelVideos,
  isYouTubeVideoPubliclyPlayable,
} from "./youtubeChannel.js";
import { YOUTUBE_CLIENT_INIT_TIMEOUT_MS } from "./youtubeMedia.js";
import { createYouTubeFetch } from "./youtubeRequestSignal.js";

test("times out isYouTubeVideoPubliclyPlayable at timeoutMs and aborts the request signal", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let capturedSignal: AbortSignal | undefined;
  try {
    const startedAt = Date.now();
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("timeout-video", {
        timeoutMs: 50,
        getInfo: async () => {
          const fetchWithRequestSignal = createYouTubeFetch({
            fetchImpl: (_input, init) => {
              capturedSignal = init?.signal ?? undefined;
              return new Promise<Response>(() => undefined);
            },
          });
          await fetchWithRequestSignal("https://www.youtube.com/youtubei/v1/player");
          return await new Promise(() => undefined);
        },
      }),
      (error: unknown) => error instanceof Error && error.name === "TimeoutError",
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 30, `playability check returned too quickly: ${elapsed}ms`);
    assert.ok(elapsed < 1_000, `playability check did not time out promptly: ${elapsed}ms`);
    assert.equal(capturedSignal?.aborted, true, "request signal was not aborted on timeout");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("clears the operation timeout after a successful playability check", async () => {
  let capturedSignal: AbortSignal | undefined;
  const result = await isYouTubeVideoPubliclyPlayable("clear-timeout-video", {
    timeoutMs: 30,
    getInfo: async () => {
      const requestFetch = createYouTubeFetch({
        fetchImpl: (_input, init) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve(new Response(null, { status: 200 }));
        },
      });
      await requestFetch("https://www.youtube.com/youtubei/v1/player", {});
      return {
        playability_status: { status: "OK" },
        basic_info: { is_private: false, is_unlisted: false, is_upcoming: false },
      } as unknown as Awaited<ReturnType<Innertube["getBasicInfo"]>>;
    },
  });

  assert.equal(result, true);
  assert.ok(capturedSignal, "the playability check did not capture an AbortSignal");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    capturedSignal.aborted,
    false,
    "the operation timeout aborted the signal after success",
  );
});

test("applies each call's timeout independently to the cached client fetch", async () => {
  const originalFetch = globalThis.fetch;
  const operationSignals: AbortSignal[] = [];
  let fetchCount = 0;
  const stubbedFetch: typeof fetch = (_input, init) => {
    fetchCount += 1;
    // 最初の2回は共有クライアント生成時のセッション取得。失敗してもローカル生成に切り替わる。
    if (fetchCount <= 2) {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    const signal = init?.signal ?? undefined;
    if (signal) {
      operationSignals.push(signal);
    }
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
  };
  const keepAlive = setTimeout(() => undefined, 5_000);
  globalThis.fetch = stubbedFetch;
  try {
    const firstStartedAt = Date.now();
    const first = await fetchYouTubeChannelVideos("UCfirst", { timeoutMs: 50 });
    const firstElapsed = Date.now() - firstStartedAt;
    assert.equal(first.ok, false);
    assert.match(first.ok ? "" : first.error, /タイムアウト/);
    const firstCallSignals = operationSignals.splice(0);
    assert.ok(firstCallSignals.length > 0, "the first call did not invoke fetch");
    assert.ok(firstCallSignals.every((signal) => signal.aborted), "first call signals were not aborted");

    const secondStartedAt = Date.now();
    const second = await fetchYouTubeChannelVideos("UCsecond", { timeoutMs: 250 });
    const secondElapsed = Date.now() - secondStartedAt;
    assert.equal(second.ok, false);
    assert.match(second.ok ? "" : second.error, /タイムアウト/);
    assert.ok(operationSignals.length > 0, "the second call did not invoke fetch");
    assert.ok(operationSignals.every((signal) => signal.aborted), "second call signals were not aborted");

    assert.ok(firstElapsed >= 30, `first call returned too quickly: ${firstElapsed}ms`);
    assert.ok(secondElapsed >= 180, `second call did not wait for its own timeout: ${secondElapsed}ms`);
    assert.ok(
      secondElapsed > firstElapsed + 100,
      `timeouts were not independent: first=${firstElapsed}ms second=${secondElapsed}ms`,
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("recreates the shared client after a non-timeout channel fetch error", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  const stubbedFetch: typeof fetch = () => {
    fetchCount += 1;
    if (fetchCount % 3 === 0) {
      return Promise.reject(new Error("channel fetch failed"));
    }
    return Promise.resolve(new Response(null, { status: 500 }));
  };
  globalThis.fetch = stubbedFetch;
  try {
    const first = await fetchYouTubeChannelVideos("UCfirst", { timeoutMs: 1_000 });
    assert.equal(first.ok, false);
    assert.match(first.ok ? "" : first.error, /取得に失敗/);
    const afterFirst = fetchCount;

    const second = await fetchYouTubeChannelVideos("UCsecond", { timeoutMs: 1_000 });
    assert.equal(second.ok, false);
    assert.match(second.ok ? "" : second.error, /取得に失敗/);
    assert.ok(
      fetchCount - afterFirst >= 3,
      `the shared client was not recreated: only ${fetchCount - afterFirst} fetches`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps a newer shared client when an earlier call fails late", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const initCalls: string[] = [];
  let rejectFirstChannel!: (error: Error) => void;
  let resolveFirstChannelRequest!: () => void;
  const firstChannelRequested = new Promise<void>((resolve) => {
    resolveFirstChannelRequest = resolve;
  });
  const hangingUntilAbort = (init: RequestInit | undefined): Promise<Response> => new Promise<Response>((_resolve, reject) => {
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
  const browseIdOf = (init: RequestInit | undefined): string | undefined => {
    try {
      const parsed = JSON.parse(String(init?.body)) as { browseId?: unknown };
      return typeof parsed.browseId === "string" ? parsed.browseId : undefined;
    } catch {
      return undefined;
    }
  };
  const stubbedFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initCalls.push(url);
      return new Response(null, { status: 500 });
    }
    const browseId = browseIdOf(init);
    if (browseId === "UCreset") {
      throw new Error("reset channel fetch failed");
    }
    if (browseId === "UCa") {
      return await new Promise<Response>((_resolve, reject) => {
        rejectFirstChannel = reject;
        resolveFirstChannelRequest();
      });
    }
    if (browseId === "UCb") {
      throw new Error("B channel fetch failed");
    }
    // UCc と UCd は呼び出し元の期限切れまで応答しない。
    return await hangingUntilAbort(init);
  };
  globalThis.fetch = stubbedFetch;
  try {
    // 前のテストの共有クライアントが残っていても、最初に非タイムアウトエラーで破棄させる。
    const reset = await fetchYouTubeChannelVideos("UCreset", { timeoutMs: 1_000 });
    assert.equal(reset.ok, false);

    const callA = fetchYouTubeChannelVideos("UCa", { timeoutMs: 5_000 });
    await firstChannelRequested;
    const resultB = await fetchYouTubeChannelVideos("UCb", { timeoutMs: 1_000 });
    assert.equal(resultB.ok, false);
    assert.match(resultB.ok ? "" : resultB.error, /取得に失敗/);

    const initCallsBeforeC = initCalls.length;
    const resultC = await fetchYouTubeChannelVideos("UCc", { timeoutMs: 100 });
    assert.equal(resultC.ok, false);
    assert.match(resultC.ok ? "" : resultC.error, /タイムアウト/);
    const initCallsAfterC = initCalls.length;
    assert.ok(initCallsAfterC > initCallsBeforeC, "C did not create a new shared client");

    rejectFirstChannel(new Error("A channel fetch failed late"));
    const resultA = await callA;
    assert.equal(resultA.ok, false);
    assert.match(resultA.ok ? "" : resultA.error, /取得に失敗/);

    const resultD = await fetchYouTubeChannelVideos("UCd", { timeoutMs: 100 });
    assert.equal(resultD.ok, false);
    assert.match(resultD.ok ? "" : resultD.error, /タイムアウト/);
    assert.equal(
      initCalls.length,
      initCallsAfterC,
      "A's late failure discarded the newer shared client created by C",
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
      createYouTubeChannelClient(50),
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

test("times out the production getBasicInfo path through clientFactory and aborts the request signal", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let capturedSignal: AbortSignal | undefined;
  try {
    const startedAt = Date.now();
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("factory-timeout-video", {
        timeoutMs: 50,
        clientFactory: async () => ({
          getBasicInfo: (async () => {
            const fetchWithRequestSignal = createYouTubeFetch({
              fetchImpl: (_input, init) => {
                capturedSignal = init?.signal ?? undefined;
                return new Promise<Response>(() => undefined);
              },
            });
            await fetchWithRequestSignal("https://www.youtube.com/youtubei/v1/player");
            return await new Promise(() => undefined);
          }) as Innertube["getBasicInfo"],
        }),
      }),
      (error: unknown) => error instanceof Error
        && (error.name === "TimeoutError" || error.name === "AbortError"),
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 30, `playability check returned too quickly: ${elapsed}ms`);
    assert.ok(elapsed < 1_000, `playability check did not time out promptly: ${elapsed}ms`);
    assert.equal(capturedSignal?.aborted, true, "request signal was not aborted on timeout");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("keeps the shared client after a non-timeout playability check error", async () => {
  const originalFetch = globalThis.fetch;
  const initRequests: string[] = [];
  const stubbedFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequests.push(url);
      return new Response(null, { status: 500 });
    }
    throw new Error("player request failed");
  };
  globalThis.fetch = stubbedFetch;
  try {
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("shared-reset-video", { timeoutMs: 1_000 }),
      /player request failed/,
    );
    const initCallsAfterFirst = initRequests.length;
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("shared-reset-video-2", { timeoutMs: 1_000 }),
      /player request failed/,
    );
    assert.equal(
      initRequests.length,
      initCallsAfterFirst,
      "the shared client was recreated after a non-timeout playability error",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps the shared client when a playability check times out", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const initRequests: string[] = [];
  const stubbedFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequests.push(url);
      return new Response(null, { status: 500 });
    }
    const signal = init?.signal;
    if (!signal) {
      return await new Promise<Response>(() => undefined);
    }
    return await new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  globalThis.fetch = stubbedFetch;
  try {
    const firstStartedAt = Date.now();
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("shared-timeout-video", { timeoutMs: 50 }),
      (error: unknown) => error instanceof Error
        && (error.name === "TimeoutError" || error.name === "AbortError"),
    );
    const firstElapsed = Date.now() - firstStartedAt;
    assert.ok(firstElapsed >= 30, `playability check returned too quickly: ${firstElapsed}ms`);
    const initCallsAfterFirst = initRequests.length;

    const secondStartedAt = Date.now();
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("shared-timeout-video-2", { timeoutMs: 100 }),
      (error: unknown) => error instanceof Error
        && (error.name === "TimeoutError" || error.name === "AbortError"),
    );
    const secondElapsed = Date.now() - secondStartedAt;
    assert.ok(secondElapsed >= 60, `second playability check returned too quickly: ${secondElapsed}ms`);
    assert.equal(
      initRequests.length,
      initCallsAfterFirst,
      "the shared client was recreated after a timeout",
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("aborts isYouTubeVideoPubliclyPlayable immediately when the caller signal aborts", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  const controller = new AbortController();
  let capturedSignal: AbortSignal | undefined;
  let getInfoStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    getInfoStarted = resolve;
  });
  try {
    const startedAt = Date.now();
    const promise = isYouTubeVideoPubliclyPlayable("caller-abort-video", {
      timeoutMs: 5_000,
      signal: controller.signal,
      getInfo: async () => {
        const fetchWithRequestSignal = createYouTubeFetch({
          fetchImpl: (_input, init) => {
            capturedSignal = init?.signal ?? undefined;
            return new Promise<Response>(() => undefined);
          },
        });
        const request = fetchWithRequestSignal("https://www.youtube.com/youtubei/v1/player");
        getInfoStarted();
        await request;
        return await new Promise(() => undefined);
      },
    });
    await started;
    controller.abort();
    await assert.rejects(
      promise,
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1_000, `playability check waited for timeoutMs after abort: ${elapsed}ms`);
    assert.equal(capturedSignal?.aborted, true, "request signal was not aborted by caller abort");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("aborts fetchYouTubeChannelVideos immediately when the caller signal aborts", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const controller = new AbortController();
  let channelStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    channelStarted = resolve;
  });
  const stubbedFetch: typeof fetch = (input, init) => {
    const url = String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    channelStarted();
    const signal = init?.signal ?? undefined;
    if (!signal) {
      return Promise.reject(new Error("missing AbortSignal"));
    }
    if (signal.aborted) {
      return Promise.reject(signal.reason);
    }
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  globalThis.fetch = stubbedFetch;
  try {
    const startedAt = Date.now();
    const promise = fetchYouTubeChannelVideos("UCcallerAbort", {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    await started;
    controller.abort();
    const result = await promise;
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, false);
    assert.ok(elapsed < 1_000, `channel fetch waited for timeoutMs after abort: ${elapsed}ms`);
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("keeps the shared client when YouTube reports a video is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  const initRequests: string[] = [];
  const stubbedFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/sw.js_data") || url.includes("/youtubei/v1/config")) {
      initRequests.push(url);
      return new Response(null, { status: 500 });
    }
    throw new Error("This video is unavailable");
  };
  globalThis.fetch = stubbedFetch;
  try {
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("unavailable-video-1", { timeoutMs: 1_000 }),
      /This video is unavailable/,
    );
    const initRequestsAfterFirst = initRequests.length;
    await assert.rejects(
      isYouTubeVideoPubliclyPlayable("unavailable-video-2", { timeoutMs: 1_000 }),
      /This video is unavailable/,
    );
    assert.equal(
      initRequests.length,
      initRequestsAfterFirst,
      "the shared client was recreated after an unavailable error",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("isYouTubeVideoPubliclyPlayable rejects private, unlisted and upcoming videos", async () => {
  const baseInfo = {
    playability_status: { status: "OK" },
    basic_info: {
      is_private: false,
      is_unlisted: false,
      is_upcoming: false,
    },
  };
  const cases = [
    { label: "private", basicInfo: { ...baseInfo.basic_info, is_private: true } },
    { label: "unlisted", basicInfo: { ...baseInfo.basic_info, is_unlisted: true } },
    { label: "upcoming", basicInfo: { ...baseInfo.basic_info, is_upcoming: true } },
  ];
  for (const testCase of cases) {
    const result = await isYouTubeVideoPubliclyPlayable("visibility-video", {
      timeoutMs: 1_000,
      getInfo: async () => ({
        ...baseInfo,
        basic_info: testCase.basicInfo,
      }) as unknown as Awaited<ReturnType<Innertube["getBasicInfo"]>>,
    });
    assert.equal(result, false, testCase.label);
  }
});

test("discards a failed shared client initialization and creates a new client on retry", async () => {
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
    const url = String(input);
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
    return Promise.reject(new Error("channel fetch failed"));
  };
  globalThis.fetch = stubbedFetch;
  AbortSignal.timeout = (milliseconds: number): AbortSignal => originalAbortSignalTimeout.call(
    AbortSignal,
    milliseconds === YOUTUBE_CLIENT_INIT_TIMEOUT_MS ? 50 : milliseconds,
  );
  try {
    // 前のテストの共有クライアントが残っていれば、先に非タイムアウトエラーで破棄する。
    const warmup = await fetchYouTubeChannelVideos("UCinitWarmup", { timeoutMs: 1_000 });
    assert.equal(warmup.ok, false);

    phase = "hanging";
    const initRequestsBefore = initRequests.length;
    const first = await fetchYouTubeChannelVideos("UCinitFail", { timeoutMs: 5_000 });
    assert.equal(first.ok, false);
    assert.match(first.ok ? "" : first.error, /タイムアウト/);
    assert.ok(initRequests.length > initRequestsBefore, "the first call did not start initialization");

    phase = "available";
    const initRequestsAfterFirst = initRequests.length;
    const second = await fetchYouTubeChannelVideos("UCinitRecovered", { timeoutMs: 1_000 });
    assert.equal(second.ok, false);
    assert.match(second.ok ? "" : second.error, /取得に失敗/);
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

test("completes initialization when /sw.js_data hangs and reuses the shared client", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const swRequests: string[] = [];
  let playerRequests = 0;
  const playerResponse = {
    playabilityStatus: { status: "OK" },
    videoDetails: {
      videoId: "fallback-init-video",
      title: "fallback init video",
      lengthSeconds: "60",
      viewCount: "1",
      author: "test",
      isPrivate: false,
      isUnlisted: false,
      isUpcoming: false,
    },
    microformat: {
      playerMicroformatRenderer: {
        isUnlisted: false,
      },
    },
  };
  const stubbedFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/sw.js_data")) {
      swRequests.push(url);
      return new Promise<Response>((_resolve, reject) => {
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
    }
    if (url.includes("/youtubei/v1/config")) {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    if (url.includes("/youtubei/v1/player")) {
      playerRequests += 1;
      return Promise.resolve(new Response(JSON.stringify(playerResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    }
    return Promise.resolve(new Response(null, { status: 500 }));
  };
  globalThis.fetch = stubbedFetch;
  try {
    const firstStartedAt = Date.now();
    const first = await isYouTubeVideoPubliclyPlayable("fallback-init-video", {
      timeoutMs: 500,
      initRequestTimeoutMs: 40,
    });
    const firstElapsed = Date.now() - firstStartedAt;
    assert.equal(first, true);
    assert.ok(
      firstElapsed >= 20,
      `initialization did not wait for the hanging request: ${firstElapsed}ms`,
    );
    assert.ok(
      firstElapsed < 400,
      `initialization did not proceed after the hanging request: ${firstElapsed}ms`,
    );
    const swRequestsAfterFirst = swRequests.length;
    assert.ok(swRequestsAfterFirst > 0, "initialization did not request /sw.js_data");

    const secondStartedAt = Date.now();
    const second = await isYouTubeVideoPubliclyPlayable("fallback-init-video-2", {
      timeoutMs: 500,
      initRequestTimeoutMs: 40,
    });
    const secondElapsed = Date.now() - secondStartedAt;
    assert.equal(second, true);
    assert.equal(swRequests.length, swRequestsAfterFirst, "the shared client was recreated");
    assert.equal(playerRequests, 2);
    assert.ok(
      secondElapsed < 200,
      `the shared client was not reused promptly: ${secondElapsed}ms`,
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});

test("times out /sw.js_data when its body stalls after headers and reuses the shared client", async () => {
  const originalFetch = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 5_000);
  const swRequests: string[] = [];
  let playerRequests = 0;
  let shouldStallBody = false;
  const playerResponse = {
    playabilityStatus: { status: "OK" },
    videoDetails: {
      videoId: "stalled-body-init-video",
      title: "stalled body init video",
      lengthSeconds: "60",
      viewCount: "1",
      author: "test",
      isPrivate: false,
      isUnlisted: false,
      isUpcoming: false,
    },
    microformat: {
      playerMicroformatRenderer: {
        isUnlisted: false,
      },
    },
  };
  const stubbedFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/sw.js_data")) {
      swRequests.push(url);
      if (!shouldStallBody) {
        return Promise.resolve(new Response(null, { status: 500 }));
      }
      // ヘッダーだけ即返し、本文は終わらないストリームを返す。
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>(), { status: 200 }));
    }
    if (url.includes("/youtubei/v1/config")) {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    if (url.includes("/youtubei/v1/player")) {
      playerRequests += 1;
      return Promise.resolve(new Response(JSON.stringify(playerResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    }
    if (String(init?.body ?? "").includes("UCreset")) {
      return Promise.reject(new Error("reset channel fetch failed"));
    }
    return Promise.resolve(new Response(null, { status: 500 }));
  };
  globalThis.fetch = stubbedFetch;
  try {
    // 前のテストの共有クライアントが残っていれば、先に非タイムアウトエラーで破棄する。
    const warmup = await fetchYouTubeChannelVideos("UCreset", { timeoutMs: 1_000 });
    assert.equal(warmup.ok, false);
    swRequests.length = 0;

    shouldStallBody = true;
    const firstStartedAt = Date.now();
    const first = await isYouTubeVideoPubliclyPlayable("stalled-body-init-video", {
      timeoutMs: 500,
      initRequestTimeoutMs: 40,
    });
    const firstElapsed = Date.now() - firstStartedAt;
    assert.equal(first, true);
    assert.ok(
      firstElapsed >= 20,
      `initialization did not wait for the stalled body: ${firstElapsed}ms`,
    );
    assert.ok(
      firstElapsed < 400,
      `initialization did not proceed after the stalled body: ${firstElapsed}ms`,
    );
    const swRequestsAfterFirst = swRequests.length;
    assert.ok(swRequestsAfterFirst > 0, "initialization did not request /sw.js_data");

    const secondStartedAt = Date.now();
    const second = await isYouTubeVideoPubliclyPlayable("stalled-body-init-video-2", {
      timeoutMs: 500,
      initRequestTimeoutMs: 40,
    });
    const secondElapsed = Date.now() - secondStartedAt;
    assert.equal(second, true);
    assert.equal(swRequests.length, swRequestsAfterFirst, "the shared client was recreated");
    assert.equal(playerRequests, 2);
    assert.ok(
      secondElapsed < 200,
      `the shared client was not reused promptly: ${secondElapsed}ms`,
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = originalFetch;
  }
});
