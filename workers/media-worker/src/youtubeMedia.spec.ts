import assert from "node:assert/strict";
import test from "node:test";
import {
  createDefaultYouTubeClient,
  createReusableYouTubeClientFactory,
  createYouTubeTimeout,
  resolveYouTubeVideoMedia,
  resolveYouTubeVideoMediaWithRetry,
  type YouTubeClientFactory,
  type YouTubeStreamingClient,
} from "./youtubeMedia.js";
import { createYouTubeFetch } from "./youtubeRequestSignal.js";

test("keeps the shared client creation running when one caller aborts", async () => {
  let factoryCalls = 0;
  let resetCalls = 0;
  let resolveClient!: (client: YouTubeStreamingClient) => void;
  const pendingClient = new Promise<YouTubeStreamingClient>((resolve) => {
    resolveClient = resolve;
  });
  let sharedClient: Promise<YouTubeStreamingClient> | undefined;
  const factory: YouTubeClientFactory = Object.assign(() => {
    if (!sharedClient) {
      factoryCalls += 1;
      sharedClient = pendingClient;
    }
    return sharedClient;
  }, {
    reset: () => {
      resetCalls += 1;
      sharedClient = undefined;
    },
  });

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 50);
  const firstPromise = resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=sharedCreationA", {
    timeoutMs: 1_500,
    clientFactory: factory,
    bypassCache: true,
    signal: controller.signal,
  });
  const secondPromise = resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=sharedCreationB", {
    timeoutMs: 1_500,
    clientFactory: factory,
    bypassCache: true,
  });

  const first = await firstPromise;
  clearTimeout(abortTimer);
  assert.deepEqual(first, { status: "fallback", reason: "aborted" });
  assert.equal(factoryCalls, 1);
  assert.equal(resetCalls, 0);

  resolveClient({
    getStreamingData: async () => ({
      url: "https://rr.example.googlevideo.com/shared-ok.mp4",
      mime_type: "video/mp4",
      height: 360,
      has_audio: true,
      has_video: true,
    }),
  });
  const second = await secondPromise;
  assert.deepEqual(second, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/shared-ok.mp4",
  });
  assert.equal(factoryCalls, 1);
  assert.equal(resetCalls, 0);
});

test("keeps the shared client recreated by another call when an earlier failure arrives late", async () => {
  let createCalls = 0;
  let rejectLateFailure!: (error: Error) => void;
  let lateFailureStarted!: () => void;
  const lateFailureRequested = new Promise<void>((resolve) => {
    lateFailureStarted = resolve;
  });
  const factory = createReusableYouTubeClientFactory(async () => {
    createCalls += 1;
    const clientName = `client-${createCalls}`;
    return {
      getStreamingData: async (videoId: string) => {
        if (videoId === "lateFailureA") {
          lateFailureStarted();
          await new Promise<void>((_resolve, reject) => {
            rejectLateFailure = reject;
          });
        }
        if (videoId === "failureB") {
          throw new Error("client fetch failed");
        }
        return {
          url: `https://rr.example.googlevideo.com/${clientName}-${videoId}.mp4`,
          mime_type: "video/mp4",
          height: 360,
          has_audio: true,
          has_video: true,
        };
      },
    };
  });

  const callA = resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=lateFailureA", {
    timeoutMs: 2_000,
    clientFactory: factory,
    bypassCache: true,
  });
  await lateFailureRequested;

  const resultB = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=failureB", {
    timeoutMs: 2_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(resultB, { status: "fallback", reason: "inner_tube_error" });

  const resultC = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=successC", {
    timeoutMs: 2_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(resultC, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/client-2-successC.mp4",
  });
  assert.equal(createCalls, 2);

  rejectLateFailure(new Error("A failed late"));
  const resultA = await callA;
  assert.deepEqual(resultA, { status: "fallback", reason: "inner_tube_error" });

  const resultD = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=afterD", {
    timeoutMs: 2_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(resultD, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/client-2-afterD.mp4",
  });
  assert.equal(createCalls, 2, "B's late failure discarded the newer shared client created by C");
});

test("resets the client factory when client creation itself fails", async () => {
  let factoryCalls = 0;
  let resetCalls = 0;
  const factory: YouTubeClientFactory = Object.assign(async () => {
    factoryCalls += 1;
    if (factoryCalls === 1) {
      throw new Error("client creation failed");
    }
    return {
      getStreamingData: async () => ({
        url: "https://rr.example.googlevideo.com/recovered.mp4",
        mime_type: "video/mp4",
        height: 360,
        has_audio: true,
        has_video: true,
      }),
    };
  }, {
    reset: () => {
      resetCalls += 1;
    },
  });

  const first = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=failedFactory", {
    timeoutMs: 1_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(first, { status: "fallback", reason: "inner_tube_error" });
  assert.equal(resetCalls, 1);

  const second = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=failedFactory", {
    timeoutMs: 1_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(second, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/recovered.mp4",
  });
  assert.equal(factoryCalls, 2);
});

test("createReusableYouTubeClientFactory recreates the client after a failed creation", async () => {
  let createCalls = 0;
  const factory = createReusableYouTubeClientFactory(async () => {
    createCalls += 1;
    if (createCalls === 1) {
      throw new Error("client creation failed");
    }
    return {
      getStreamingData: async () => ({
        url: "https://rr.example.googlevideo.com/recovered.mp4",
        mime_type: "video/mp4",
        height: 360,
        has_audio: true,
        has_video: true,
      }),
    };
  });

  await assert.rejects(factory(), /client creation failed/);
  const client = await factory();
  assert.equal(createCalls, 2);
  assert.equal(typeof client.getStreamingData, "function");
});

test("recreates the shared client and recovers when YouTube reports a video is unavailable", async () => {
  let createCalls = 0;
  const qualities: string[] = [];
  const factory = createReusableYouTubeClientFactory(async () => {
    createCalls += 1;
    const clientNumber = createCalls;
    return {
      getStreamingData: async (_videoId: string, options) => {
        qualities.push(`${clientNumber}:${options.quality}`);
        if (clientNumber === 1) {
          throw new Error("This video is unavailable");
        }
        return {
          url: "https://rr.example.googlevideo.com/recovered.mp4",
          mime_type: "video/mp4",
          height: 360,
          has_audio: true,
          has_video: true,
        };
      },
    };
  });

  const first = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=unavailableOne", {
    timeoutMs: 2_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(first, { status: "fallback", reason: "inner_tube_error" });
  assert.deepEqual(qualities, ["1:best"]);

  const second = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=unavailableTwo", {
    timeoutMs: 2_000,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(second, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/recovered.mp4",
  });
  assert.deepEqual(qualities, ["1:best", "2:best"]);
  assert.equal(createCalls, 2, "the shared client was not recreated after an unavailable error");
});

test("createYouTubeTimeout clear cancels the pending timer so the signal is not aborted", async () => {
  const timeout = createYouTubeTimeout(20);
  timeout.clear();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(timeout.signal.aborted, false);
});

test("clears the resolve timeout after a successful result so the request signal is not aborted later", async () => {
  let capturedSignal: AbortSignal | undefined;
  const clientFetch = createYouTubeFetch({
    fetchImpl: (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return Promise.resolve(new Response(null, { status: 200 }));
    },
  });
  const factory: YouTubeClientFactory = Object.assign(async () => ({
    getStreamingData: async () => {
      await clientFetch("https://example.invalid/streaming", {});
      return {
        url: "https://rr.example.googlevideo.com/timeout-cleared.mp4",
        mime_type: "video/mp4",
        height: 360,
        has_audio: true,
        has_video: true,
      };
    },
  }), {
    reset: () => undefined,
  });

  const result = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=timeoutCleared", {
    timeoutMs: 30,
    clientFactory: factory,
    bypassCache: true,
  });
  assert.deepEqual(result, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/timeout-cleared.mp4",
  });
  assert.ok(capturedSignal);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(capturedSignal.aborted, false);
});

test("propagates the caller abort signal to getStreamingData", async () => {
  const controller = new AbortController();
  let operationSignal: AbortSignal | undefined;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const clientFetch = createYouTubeFetch({
    fetchImpl: (_input, init) => {
      const signal = init?.signal ?? undefined;
      operationSignal = signal;
      signalStarted();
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
  const factory: YouTubeClientFactory = Object.assign(async () => ({
    getStreamingData: async () => {
      await clientFetch("https://example.invalid/streaming", {});
      return {};
    },
  }), {
    reset: () => undefined,
  });

  const promise = resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=callerAbortOperation", {
    timeoutMs: 1_000,
    clientFactory: factory,
    bypassCache: true,
    signal: controller.signal,
  });
  await started;
  assert.ok(operationSignal);
  assert.equal(operationSignal.aborted, false);
  controller.abort();
  const result = await promise;
  assert.deepEqual(result, { status: "fallback", reason: "aborted" });
  assert.equal(operationSignal.aborted, true);
});

test("does not abort the shared Innertube fetch when a caller times out while creating the client", async () => {
  const originalFetch = globalThis.fetch;
  const observedSignals: AbortSignal[] = [];
  let rejectFirstFetch!: (error: unknown) => void;
  let resolveThirdFetch!: () => void;
  const thirdFetch = new Promise<void>((resolve) => {
    resolveThirdFetch = resolve;
  });
  let fetchCount = 0;
  const stubbedFetch: typeof fetch = (_input, init) => {
    fetchCount += 1;
    const signal = init?.signal ?? undefined;
    if (signal) {
      observedSignals.push(signal);
    }
    if (fetchCount === 1) {
      return new Promise<Response>((_resolve, reject) => {
        rejectFirstFetch = reject;
        if (signal) {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }
      });
    }
    if (fetchCount === 3) {
      resolveThirdFetch();
    }
    return Promise.resolve(new Response(null, { status: 500 }));
  };
  const keepAlive = setTimeout(() => undefined, 5_000);
  globalThis.fetch = stubbedFetch;
  try {
    const result = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=sharedInitTimeout", {
      timeoutMs: 40,
      bypassCache: true,
    });
    assert.deepEqual(result, { status: "fallback", reason: "timeout" });
    assert.ok(observedSignals.length > 0, "Innertube.create did not invoke fetch");
    assert.ok(
      observedSignals.every((signal) => !signal.aborted),
      "the shared client creation followed the caller's timeout",
    );
    rejectFirstFetch(new Error("test cleanup"));
    await thirdFetch;
    await new Promise((resolve) => setTimeout(resolve, 10));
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
      createDefaultYouTubeClient(50),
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

test("returns immediately without resolving or waiting when the caller signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let resolverCalls = 0;
  let waitCalls = 0;
  const result = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=alreadyAborted",
    { signal: controller.signal },
    {
      resolver: async () => {
        resolverCalls += 1;
        return { status: "fallback", reason: "inner_tube_error" };
      },
      wait: async () => {
        waitCalls += 1;
      },
    },
  );

  assert.deepEqual(result, { status: "fallback", reason: "aborted" });
  assert.equal(resolverCalls, 0);
  assert.equal(waitCalls, 0);
});

test("returns immediately without waiting or retrying after an aborted first attempt result", async () => {
  let resolverCalls = 0;
  let waitCalls = 0;
  const result = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=abortedFirstAttempt",
    {},
    {
      resolver: async () => {
        resolverCalls += 1;
        return { status: "fallback", reason: "aborted" };
      },
      wait: async () => {
        waitCalls += 1;
      },
    },
  );

  assert.deepEqual(result, { status: "fallback", reason: "aborted" });
  assert.equal(resolverCalls, 1);
  assert.equal(waitCalls, 0);
});

test("retries a transient resolve failure and returns the recovered media URL", async () => {
  let resolverCalls = 0;
  let waitCalls = 0;
  const result = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=retryRecover",
    {},
    {
      resolver: async () => {
        resolverCalls += 1;
        if (resolverCalls === 1) {
          return { status: "fallback", reason: "inner_tube_error" };
        }
        return { status: "ok", mediaUrl: "https://rr.example.googlevideo.com/retry-recovered.mp4" };
      },
      wait: async () => {
        waitCalls += 1;
      },
    },
  );

  assert.deepEqual(result, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/retry-recovered.mp4",
  });
  assert.equal(resolverCalls, 2);
  assert.equal(waitCalls, 1);
});

test("returns immediately when the caller signal aborts during the first attempt", async () => {
  const controller = new AbortController();
  let resolverCalls = 0;
  let waitCalls = 0;
  const result = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=abortedDuringAttempt",
    { signal: controller.signal },
    {
      resolver: async () => {
        resolverCalls += 1;
        controller.abort();
        return { status: "fallback", reason: "inner_tube_error" };
      },
      wait: async () => {
        waitCalls += 1;
      },
    },
  );

  assert.deepEqual(result, { status: "fallback", reason: "aborted" });
  assert.equal(resolverCalls, 1);
  assert.equal(waitCalls, 0);
});

test("aborts during the retry wait and does not call the resolver a second time", async () => {
  const controller = new AbortController();
  let resolverCalls = 0;
  const abortTimer = setTimeout(() => controller.abort(), 30);
  try {
    const startedAt = Date.now();
    const result = await resolveYouTubeVideoMediaWithRetry(
      "https://www.youtube.com/watch?v=abortedDuringRetryWait",
      { signal: controller.signal },
      {
        resolver: async () => {
          resolverCalls += 1;
          return { status: "fallback", reason: "inner_tube_error" };
        },
      },
    );
    const elapsed = Date.now() - startedAt;

    assert.deepEqual(result, { status: "fallback", reason: "aborted" });
    assert.equal(resolverCalls, 1);
    assert.ok(elapsed < 100, `retry wait did not abort promptly: ${elapsed}ms`);
  } finally {
    clearTimeout(abortTimer);
  }
});

test("does not cache an aborted resolve and resolves the same video again", async () => {
  let streamingCalls = 0;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const controller = new AbortController();
  const factory = createReusableYouTubeClientFactory(async () => ({
    getStreamingData: async () => {
      streamingCalls += 1;
      if (streamingCalls === 1) {
        await new Promise<void>((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          markStarted();
        });
      }
      return {
        url: "https://rr.example.googlevideo.com/aborted-not-cached.mp4",
        mime_type: "video/mp4",
        height: 360,
        has_audio: true,
        has_video: true,
      };
    },
  }));

  const url = "https://www.youtube.com/watch?v=abortedNotCached";
  const firstPromise = resolveYouTubeVideoMedia(url, {
    timeoutMs: 2_000,
    clientFactory: factory,
    signal: controller.signal,
  });
  await started;
  controller.abort();
  const first = await firstPromise;
  assert.deepEqual(first, { status: "fallback", reason: "aborted" });
  assert.equal(streamingCalls, 1);

  const second = await resolveYouTubeVideoMedia(url, {
    timeoutMs: 2_000,
    clientFactory: factory,
  });

  assert.deepEqual(second, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/aborted-not-cached.mp4",
  });
  assert.equal(streamingCalls, 2);
});
