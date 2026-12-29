import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanupYouTubeVideoCache,
  persistYouTubeVideo,
  youtubeVideoPublicUrl,
} from "./youtubeWatcherVideoStore.js";

const baseUrl = "http://media-worker.test:8788";

test("youtubeVideoPublicUrl builds an HTTPS URL and refuses other schemes", () => {
  assert.equal(
    youtubeVideoPublicUrl("https://media.example/adhd/", "video_1-abc"),
    "https://media.example/adhd/video_1-abc.mp4",
  );
  assert.equal(
    youtubeVideoPublicUrl("https://media.example/adhd", "video_1-abc"),
    "https://media.example/adhd/video_1-abc.mp4",
  );
  assert.equal(youtubeVideoPublicUrl("http://media.example/adhd/", "video_1-abc"), null);
  assert.equal(youtubeVideoPublicUrl("not a url", "video_1-abc"), null);
});

test("persistYouTubeVideo sends the save settings to media-worker and returns its result", async () => {
  let requestedUrl = "";
  let requestedBody: Record<string, unknown> = {};
  const result = await persistYouTubeVideo({
    videoId: "video_1-abc",
    videoUrl: "https://www.youtube.com/watch?v=video_1-abc",
  }, {
    baseUrl,
    publicBaseUrl: "https://media.example/adhd/",
    timeoutMs: 1_000,
    minFreeBytes: 100,
    cacheMaxBytes: 2_000,
    retentionDays: 30,
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        status: "cached",
        mediaUrl: "https://media.example/adhd/video_1-abc.mp4",
        evictedVideoIds: [],
      }), { status: 200 });
    },
  });
  assert.equal(requestedUrl, `${baseUrl}/youtube/persist`);
  assert.deepEqual(requestedBody, {
    videoId: "video_1-abc",
    videoUrl: "https://www.youtube.com/watch?v=video_1-abc",
    publicBaseUrl: "https://media.example/adhd/",
    timeoutMs: 1_000,
    minFreeBytes: 100,
    cacheMaxBytes: 2_000,
    retentionDays: 30,
  });
  assert.deepEqual(result, {
    status: "cached",
    mediaUrl: "https://media.example/adhd/video_1-abc.mp4",
    evictedVideoIds: [],
  });
});

test("persistYouTubeVideo falls back safely when media-worker is unavailable", async () => {
  const result = await persistYouTubeVideo({
    videoId: "video-1",
    videoUrl: "https://www.youtube.com/watch?v=video-1",
  }, {
    baseUrl,
    publicBaseUrl: "https://media.example/adhd/",
    timeoutMs: 1_000,
    minFreeBytes: 100,
    fetcher: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(result, {
    status: "fallback",
    reason: "media_worker_unavailable",
    evictedVideoIds: [],
  });
});

test("cleanupYouTubeVideoCache sends cleanup settings to media-worker and returns evicted ids", async () => {
  let requestedUrl = "";
  let requestedBody: Record<string, unknown> = {};
  const result = await cleanupYouTubeVideoCache({
    baseUrl,
    cacheMaxBytes: 4,
    retentionDays: 30,
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ evictedVideoIds: ["expired", "oldest"] }), { status: 200 });
    },
  });
  assert.equal(requestedUrl, `${baseUrl}/youtube/cache/cleanup`);
  assert.deepEqual(requestedBody, { cacheMaxBytes: 4, retentionDays: 30 });
  assert.deepEqual(result, { status: "ok", evictedVideoIds: ["expired", "oldest"] });
});

test("cleanupYouTubeVideoCache marks the worker unavailable when media-worker cannot be reached", async () => {
  const result = await cleanupYouTubeVideoCache({
    baseUrl,
    fetcher: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(result, { status: "unavailable" });
});
