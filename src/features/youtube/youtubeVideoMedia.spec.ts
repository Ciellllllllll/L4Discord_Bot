import assert from "node:assert/strict";
import {
  resolveYouTubeAdaptiveVideoMedia,
  type YouTubeAdaptiveClient,
} from "./youtubeAdaptiveMedia.js";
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
      if (!format) throw new Error("No matching formats found");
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
      "best": {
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
    options: { type: "video+audio", format: "mp4", quality: "best" },
  }]);

  const sizeCalls: StreamingCall[] = [];
  const sizeLimited = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=size-limited", {
    maxBytes: 10 * 1024 * 1024,
    clientFactory: factoryFor(makeClient({
      "best": {
        url: "https://rr.example.googlevideo.com/video-720.mp4",
        mime_type: "video/mp4",
        height: 720,
        has_video: true,
        has_audio: true,
        content_length: 30 * 1024 * 1024,
      },
    }, sizeCalls)),
  });
  assert.deepEqual(sizeLimited, { status: "fallback", reason: "no_suitable_format" });
  assert.deepEqual(sizeCalls.map((call) => call.options.quality), ["best", "360p"]);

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
        "best": {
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
        "best": {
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
        "best": new Error("blocked"),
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

  // 期限切れの記録は、別の動画をキャッシュするときにまとめて消す
  {
    let pruneNow = 10_000;
    const deletedCacheKeys: string[] = [];
    const mapPrototype = Map.prototype as unknown as {
      delete(this: Map<unknown, unknown>, key: unknown): boolean;
    };
    const originalDelete = mapPrototype.delete;
    mapPrototype.delete = function patchedDelete(this: Map<unknown, unknown>, key: unknown): boolean {
      deletedCacheKeys.push(String(key));
      return originalDelete.call(this, key);
    };
    try {
      const staleUrl = "https://www.youtube.com/watch?v=cache-prune-stale";
      const freshUrl = "https://www.youtube.com/watch?v=cache-prune-fresh";
      await resolveYouTubeVideoMedia(staleUrl, {
        nowMs: () => pruneNow,
        clientFactory: async () => cacheClient,
      });
      pruneNow += 5 * 60 * 1000 + 1;
      await resolveYouTubeVideoMedia(freshUrl, {
        nowMs: () => pruneNow,
        clientFactory: async () => cacheClient,
      });
      assert.ok(
        deletedCacheKeys.some((key) => key.includes("cache-prune-stale")),
        "期限切れのメディアキャッシュが残っている",
      );
    } finally {
      mapPrototype.delete = originalDelete;
    }
  }

  const bypassUrl = "https://www.youtube.com/watch?v=bypass-fallback-cache";
  const fallbackClient = makeClient({
    "best": {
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
      "best": {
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
      "best": rejectedError,
    }, []),
    getBasicInfo: async () => ({
      playability_status: { status: "LOGIN_REQUIRED", reason: "sign in" },
    }),
  };
  const freshClient = makeClient({
    "best": {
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
    errors: ["best: Streaming data not available"],
    playability: "LOGIN_REQUIRED: sign in",
  }]);

  // 成功した接続は、次の動画でも使い回す
  await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=reuse-client", {
    clientFactory: reusableFactory,
  });
  assert.equal(createdClients, 2);

  // best がサイズ超過のときだけ 360p へフォールバックする
  const fallbackQualityCalls: StreamingCall[] = [];
  const oversizedBestClient = makeClient({
    "best": {
      url: "https://rr.example.googlevideo.com/too-big-720p.mp4",
      mime_type: "video/mp4",
      height: 720,
      has_video: true,
      has_audio: true,
      content_length: 25 * 1024 * 1024,
    },
    "360p": {
      url: "https://rr.example.googlevideo.com/fits-360p.mp4",
      mime_type: "video/mp4",
      height: 360,
      has_video: true,
      has_audio: true,
      content_length: 5 * 1024 * 1024,
    },
  }, fallbackQualityCalls);
  const downgraded = await resolveYouTubeVideoMedia("https://www.youtube.com/watch?v=downgrade-360p", {
    maxBytes: 10 * 1024 * 1024,
    clientFactory: factoryFor(oversizedBestClient),
  });
  assert.deepEqual(downgraded, {
    status: "ok",
    mediaUrl: "https://rr.example.googlevideo.com/fits-360p.mp4",
  });
  assert.deepEqual(fallbackQualityCalls.map((call) => call.options.quality), ["best", "360p"]);

  // adaptive 解決は Discord で無音になる AC-3/E-AC-3 を除外し、予算内の最高画質 H.264 と AAC を選ぶ
  const adaptiveClient: YouTubeAdaptiveClient = {
    getBasicInfo: async () => ({
      streaming_data: {
        adaptive_formats: [
          {
            url: "https://rr.example.googlevideo.com/audio-ec3.m4a",
            mime_type: "audio/mp4; codecs=\"ec-3\"",
            has_audio: true,
            bitrate: 384_000,
            content_length: 3_000_000,
          },
          {
            url: "https://rr.example.googlevideo.com/audio-dubbed.m4a",
            mime_type: "audio/mp4; codecs=\"mp4a.40.2\"",
            has_audio: true,
            bitrate: 256_000,
            content_length: 2_500_000,
            audio_track: { audio_is_default: false },
            is_dubbed: true,
          },
          {
            url: "https://rr.example.googlevideo.com/audio-low.m4a",
            mime_type: "audio/mp4; codecs=\"mp4a.40.2\"",
            has_audio: true,
            bitrate: 64_000,
            content_length: 1_000_000,
            audio_track: { audio_is_default: true },
          },
          {
            url: "https://rr.example.googlevideo.com/audio-high.m4a",
            mime_type: "audio/mp4; codecs=\"mp4a.40.2\"",
            has_audio: true,
            bitrate: 128_000,
            content_length: 2_000_000,
            audio_track: { audio_is_default: true },
          },
          {
            url: "https://rr.example.googlevideo.com/video-1080p.mp4",
            mime_type: "video/mp4; codecs=\"avc1.640028\"",
            has_video: true,
            has_audio: false,
            height: 1080,
            content_length: 10_000_000,
          },
          {
            url: "https://rr.example.googlevideo.com/video-720p.mp4",
            mime_type: "video/mp4; codecs=\"avc1.4d401f\"",
            has_video: true,
            has_audio: false,
            height: 720,
            content_length: 12_000_000,
          },
          {
            url: "https://rr.example.googlevideo.com/video-480p.mp4",
            mime_type: "video/mp4; codecs=\"avc1.4d401e\"",
            has_video: true,
            has_audio: false,
            height: 480,
            content_length: 6_000_000,
          },
        ],
      },
    }),
  };
  const adaptiveOk = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptive-ok", {
    maxBytes: 20_000_000,
    clientFactory: async () => adaptiveClient,
  });
  assert.deepEqual(adaptiveOk, {
    status: "ok",
    videoUrl: "https://rr.example.googlevideo.com/video-720p.mp4",
    videoBytes: 12_000_000,
    audioUrl: "https://rr.example.googlevideo.com/audio-high.m4a",
    audioBytes: 2_000_000,
    shortSide: 720,
  });
  // 予算が 720p に足りないときは 480p へ落ちる
  const adaptiveBudget480 = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=adaptive-480", {
    maxBytes: 12_000_000,
    clientFactory: async () => adaptiveClient,
  });
  assert.equal(adaptiveBudget480.status, "ok");
  if (adaptiveBudget480.status === "ok") {
    assert.equal(adaptiveBudget480.shortSide, 480);
  }

  // Shorts 縦動画（width < height）は短辺 720p 以下を許可し、360p・非 googlevideo・.m3u8・吹替音声を除外する
  const shortsClient: YouTubeAdaptiveClient = {
    getBasicInfo: async () => ({
      streaming_data: {
        adaptive_formats: [
          {
            url: "https://rr.example.googlevideo.com/audio-auto-dub.m4a",
            mime_type: "audio/mp4; codecs=\"mp4a.40.2\"",
            has_audio: true,
            bitrate: 256_000,
            content_length: 1_500_000,
            audio_track: { audio_is_default: true },
            is_auto_dubbed: true,
          },
          {
            url: "https://rr.example.googlevideo.com/audio-orig.m4a",
            mime_type: "audio/mp4; codecs=\"mp4a.40.2\"",
            has_audio: true,
            bitrate: 128_000,
            content_length: 1_000_000,
            is_original: true,
          },
          {
            url: "https://evil.example.com/video-720.mp4",
            mime_type: "video/mp4; codecs=\"avc1.4d401f\"",
            has_video: true,
            has_audio: false,
            width: 720,
            height: 1280,
            content_length: 5_000_000,
          },
          {
            url: "https://rr.example.googlevideo.com/playlist.m3u8",
            mime_type: "video/mp4; codecs=\"avc1.4d401f\"",
            has_video: true,
            has_audio: false,
            width: 720,
            height: 1280,
            content_length: 5_000_000,
          },
          {
            url: "https://rr.example.googlevideo.com/shorts-360.mp4",
            mime_type: "video/mp4; codecs=\"avc1.4d401e\"",
            has_video: true,
            has_audio: false,
            width: 360,
            height: 640,
            content_length: 2_000_000,
          },
          {
            url: "https://rr.example.googlevideo.com/shorts-720.mp4",
            mime_type: "video/mp4; codecs=\"avc1.4d401f\"",
            has_video: true,
            has_audio: false,
            width: 720,
            height: 1280,
            content_length: 6_000_000,
          },
        ],
      },
    }),
  };
  const shortsOk = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/shorts/shorts-720", {
    maxBytes: 20_000_000,
    clientFactory: async () => shortsClient,
  });
  assert.deepEqual(shortsOk, {
    status: "ok",
    videoUrl: "https://rr.example.googlevideo.com/shorts-720.mp4",
    videoBytes: 6_000_000,
    audioUrl: "https://rr.example.googlevideo.com/audio-orig.m4a",
    audioBytes: 1_000_000,
    shortSide: 720,
  });

  // タイムアウト時は adaptive_timeout を返す
  const adaptiveTimeout = await resolveYouTubeAdaptiveVideoMedia("https://www.youtube.com/watch?v=slow-adaptive", {
    timeoutMs: 20,
    clientFactory: async () => ({
      getBasicInfo: async () => await new Promise(() => undefined),
    }),
  });
  assert.deepEqual(adaptiveTimeout, { status: "fallback", reason: "adaptive_timeout" });
}

run()
  .then(() => {
    console.log("youtubeVideoMedia.spec.ts: all assertions passed");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
