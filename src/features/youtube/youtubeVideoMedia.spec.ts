import assert from "node:assert/strict";
import {
  createReusableYouTubeClientFactory,
  resolveYouTubeVideoMedia,
  resolveYouTubeVideoMediaWithRetry,
  setYouTubeMediaLogger,
  type YouTubeStreamingClient,
  type YouTubeStreamingFormat,
} from "./youtubeVideoMedia.js";

type StreamingCall = {
  videoId: string;
  options: {
    type: "video+audio";
    format: "mp4";
    quality: string;
  };
};

function makeClient(
  formats: Record<string, YouTubeStreamingFormat | Error>,
  calls: StreamingCall[],
): YouTubeStreamingClient {
  return {
    async getStreamingData(videoId, options) {
      calls.push({ videoId, options });
      const format = formats[options.quality];
      if (format instanceof Error) throw format;
      if (!format) throw new Error("quality not found");
      return format;
    },
  };
}

function factoryFor(client: YouTubeStreamingClient): () => Promise<YouTubeStreamingClient> {
  return async () => client;
}

async function run(): Promise<void> {
  const positiveCalls: StreamingCall[] = [];
  const positive = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=inner-tube", {
    maxBytes: 50 * 1024 * 1024,
    timeoutMs: 4_321,
    clientFactory: factoryFor(makeClient({
      "720p": {
        url: "https://rr.example.googlevideo.com/video-720.mp4",
        mime_type: "video/mp4; codecs=\"avc1, mp4a\"",
        height: 720,
        has_video: true,
        has_audio: true,
        content_length: 20 * 1024 * 1024,
      },
    }, positiveCalls)),
  });
  assert.deepEqual(positive, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/video-720.mp4",
  });
  assert.deepEqual(positiveCalls, [{
    videoId: "inner-tube",
    options: { type: "video+audio", format: "mp4", quality: "720p" },
  }]);

  const sizeCalls: StreamingCall[] = [];
  const sizeLimited = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=size-limited", {
    maxBytes: 10 * 1024 * 1024,
    clientFactory: factoryFor(makeClient({
      "720p": {
        url: "https://rr.example.googlevideo.com/video-720.mp4",
        mime_type: "video/mp4",
        height: 720,
        has_video: true,
        has_audio: true,
        content_length: 30 * 1024 * 1024,
      },
      "480p": {
        url: "https://rr.example.googlevideo.com/video-480.mp4",
        mime_type: "video/mp4",
        height: 480,
        has_video: true,
        has_audio: true,
        content_length: 9 * 1024 * 1024,
      },
    }, sizeCalls)),
  });
  assert.deepEqual(sizeLimited, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/video-480.mp4",
  });
  assert.deepEqual(sizeCalls.map((call) => call.options.quality), ["720p", "480p"]);

  const fallbackCases: Array<{
    name: string;
    url: string;
    reason: "invalid_url" | "no_suitable_format" | "inner_tube_error" | "timeout";
    client?: YouTubeStreamingClient;
    timeoutMs?: number;
  }> = [
    {
      name: "HTTP URL",
      url: "http://www.youtube.com/watch?v=http",
      reason: "invalid_url",
    },
    {
      name: "video only",
      url: "https://www.youtube.com/watch?v=video-only",
      reason: "no_suitable_format",
      client: makeClient({
        "720p": {
          url: "https://rr.example.googlevideo.com/video-only.mp4",
          mime_type: "video/mp4",
          height: 720,
          has_video: true,
          has_audio: false,
        },
      }, []),
    },
    {
      name: "webm only",
      url: "https://www.youtube.com/watch?v=webm-only",
      reason: "no_suitable_format",
      client: makeClient({
        "720p": {
          url: "https://rr.example.googlevideo.com/video-only.webm",
          mime_type: "video/webm",
          height: 720,
          has_video: true,
          has_audio: true,
        },
      }, []),
    },
    {
      name: "InnerTube error",
      url: "https://www.youtube.com/watch?v=inner-tube-error",
      reason: "inner_tube_error",
      client: makeClient({
        "720p": new Error("blocked"),
        "480p": new Error("blocked"),
        "360p": new Error("blocked"),
        "240p": new Error("blocked"),
        "144p": new Error("blocked"),
      }, []),
    },
  ];

  for (const fallbackCase of fallbackCases) {
    const result = await resolveYouTubeVideoMedia(fallbackCase.url, {
      clientFactory: fallbackCase.client ? factoryFor(fallbackCase.client) : undefined,
      timeoutMs: fallbackCase.timeoutMs,
    });
    assert.deepEqual(result, { status: "fallback", reason: fallbackCase.reason }, fallbackCase.name);
  }

  const timeoutClient: YouTubeStreamingClient = {
    getStreamingData: () => new Promise<YouTubeStreamingFormat>(() => undefined),
  };
  const timeout = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=timeout", {
    clientFactory: factoryFor(timeoutClient),
    timeoutMs: 10,
  });
  assert.deepEqual(timeout, { status: "fallback", reason: "timeout" });

  let now = 1_000;
  let cacheFactoryCalls = 0;
  let cacheClientCalls = 0;
  const cacheClient: YouTubeStreamingClient = {
    async getStreamingData(_videoId, _options) {
      cacheClientCalls += 1;
      return {
        url: `https://rr.example.googlevideo.com/cache-${cacheClientCalls}.mp4`,
        mime_type: "video/mp4",
        height: 360,
        has_video: true,
        has_audio: true,
      };
    },
  };
  const cacheOptions = {
    clientFactory: async () => {
      cacheFactoryCalls += 1;
      return cacheClient;
    },
    nowMs: () => now,
  };
  const cacheUrl = "https://www.youtube.com/watch?v=cache-me";
  assert.equal((await resolveYouTubeVideoMedia(cacheUrl, cacheOptions)).status, "ok");
  assert.equal((await resolveYouTubeVideoMedia(cacheUrl, cacheOptions)).status, "ok");
  assert.equal(cacheFactoryCalls, 1);
  assert.equal(cacheClientCalls, 1);
  now += 5 * 60 * 1000 + 1;
  assert.equal((await resolveYouTubeVideoMedia(cacheUrl, cacheOptions)).status, "ok");
  assert.equal(cacheFactoryCalls, 2);
  assert.equal(cacheClientCalls, 2);

  const bypassUrl = "https://www.youtube.com/watch?v=bypass-fallback-cache";
  const fallbackClient = makeClient({
    "720p": {
      url: "https://rr.example.googlevideo.com/video-only.mp4",
      mime_type: "video/mp4",
      height: 720,
      has_video: true,
      has_audio: false,
    },
  }, []);
  assert.equal((await resolveYouTubeVideoMedia(bypassUrl, {
    clientFactory: factoryFor(fallbackClient),
  })).status, "fallback");
  const bypassed = await resolveYouTubeVideoMedia(bypassUrl, {
    bypassCache: true,
    clientFactory: factoryFor(makeClient({
      "720p": {
        url: "https://rr.example.googlevideo.com/bypass-success.mp4",
        mime_type: "video/mp4",
        height: 720,
        has_video: true,
        has_audio: true,
      },
    }, [])),
  });
  assert.deepEqual(bypassed, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/bypass-success.mp4",
  });

  const retryCalls: Array<{ bypassCache?: boolean }> = [];
  const waits: number[] = [];
  const retried = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=retry-success",
    { timeoutMs: 1234 },
    {
      resolver: async (_url, options) => {
        retryCalls.push({ bypassCache: options?.bypassCache });
        return retryCalls.length === 1
          ? { status: "fallback", reason: "inner_tube_error" }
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
  assert.deepEqual(exception, { status: "fallback", reason: "inner_tube_error" });
  assert.equal(exceptionAttempts, 2);

  // 使い回している接続が拒否されたら、作り直して取得し、拒否の理由をログに残す
  const warnings: unknown[] = [];
  setYouTubeMediaLogger({ warn: (details: unknown) => { warnings.push(details); } });
  const rejectedError = new Error("Streaming data not available");
  const rejectedClient: YouTubeStreamingClient = {
    ...makeClient({
      "720p": rejectedError,
      "480p": rejectedError,
      "360p": rejectedError,
      "240p": rejectedError,
      "144p": rejectedError,
    }, []),
    getBasicInfo: async () => ({
      playability_status: { status: "LOGIN_REQUIRED", reason: "sign in" },
    }),
  };
  const freshClient = makeClient({
    "720p": {
      url: "https://rr.example.googlevideo.com/fresh.mp4",
      mime_type: "video/mp4",
      height: 360,
      has_video: true,
      has_audio: true,
    },
  }, []);
  let createdClients = 0;
  const reusableFactory = createReusableYouTubeClientFactory(async () => {
    createdClients += 1;
    return createdClients === 1 ? rejectedClient : freshClient;
  });

  const recovered = await resolveYouTubeVideoMediaWithRetry(
    "https://www.youtube.com/watch?v=stale-client",
    { clientFactory: reusableFactory },
    { wait: async () => undefined },
  );
  assert.deepEqual(recovered, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/fresh.mp4",
  });
  assert.deepEqual(warnings, [{
    videoId: "stale-client",
    reason: "inner_tube_error",
    errors: ["720p", "480p", "360p", "240p", "144p"]
      .map((quality) => `${quality}: Streaming data not available`),
    playability: "LOGIN_REQUIRED: sign in",
  }]);

  // 成功した接続は、次の動画でも使い回す
  await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=reuse-client", {
    clientFactory: reusableFactory,
  });
  assert.equal(createdClients, 2);
}

run()
  .then(() => {
    console.log("youtubeVideoMedia.spec.ts: all assertions passed");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
