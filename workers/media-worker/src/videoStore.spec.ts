import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { persistYouTubeVideo } from "./videoStore.js";

const publicBaseUrl = "https://media.example/adhd/";

function publicResponse(): Response {
  return new Response(null, {
    status: 200,
    headers: {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
    },
  });
}

function publicRangeResponse(total: number): Response {
  return new Response(Buffer.from("x"), {
    status: 206,
    headers: {
      "content-type": "video/mp4",
      "content-range": `bytes 0-0/${total}`,
    },
  });
}

function verifiedPublicResponse(init: RequestInit | undefined, total: number): Response {
  return init?.method === "HEAD" ? publicResponse() : publicRangeResponse(total);
}

function mediaFetcher(videoBody: string): typeof fetch {
  const total = Buffer.byteLength(videoBody);
  return async (input, init) => {
    if (String(input).includes("googlevideo.com")) {
      return new Response(Buffer.from(videoBody), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(total) },
      });
    }
    return verifiedPublicResponse(init, total);
  };
}

test("persistYouTubeVideo retries 360p URL resolution after the first attempt fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-retry-"));
  try {
    let resolverCalls = 0;
    const result = await persistYouTubeVideo(
      { videoId: "retry-video", videoUrl: "https://www.youtube.com/watch?v=retry-video" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        mediaResolver: async () => {
          resolverCalls += 1;
          return resolverCalls === 1
            ? { status: "fallback", reason: "inner_tube_error" }
            : { status: "ok", mediaUrl: "https://rr.example.googlevideo.com/retry-video.mp4" };
        },
        fetcher: mediaFetcher("retry-video-bytes"),
      },
    );

    assert.equal(resolverCalls, 2);
    assert.deepEqual(result, {
      status: "cached",
      mediaUrl: "https://media.example/adhd/retry-video.mp4",
      evictedVideoIds: [],
    });
    assert.equal((await readFile(join(directory, "retry-video.mp4"))).toString(), "retry-video-bytes");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo reports adaptive fallback reasons as structured logs", async () => {
  const cases = [
    {
      label: "ffmpeg unavailable",
      checkFfmpeg: async () => false,
      adaptiveMediaResolver: async () => ({ status: "fallback" as const, reason: "unused" }),
      expectedReason: "ffmpeg_unavailable",
    },
    {
      label: "720p URL resolution failure",
      checkFfmpeg: async () => true,
      adaptiveMediaResolver: async () => ({ status: "fallback" as const, reason: "adaptive_timeout" }),
      expectedReason: "adaptive_timeout",
    },
  ] as const;
  const originalWarn = console.warn;
  const loggedWarnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    loggedWarnings.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    for (const testCase of cases) {
      loggedWarnings.length = 0;
      const directory = await mkdtemp(join(tmpdir(), "media-worker-adaptive-log-"));
      try {
        const reportedReasons: string[] = [];
        const result = await persistYouTubeVideo(
          { videoId: "adaptive-log", videoUrl: "https://www.youtube.com/watch?v=adaptive-log" },
          {
            directory,
            publicBaseUrl,
            timeoutMs: 2_000,
            minFreeBytes: 0,
            checkFfmpeg: testCase.checkFfmpeg,
            adaptiveMediaResolver: testCase.adaptiveMediaResolver,
            onAdaptiveFallback: (reason) => {
              reportedReasons.push(reason);
            },
            statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
            mediaResolver: async () => ({
              status: "ok",
              mediaUrl: "https://rr.example.googlevideo.com/adaptive-log.mp4",
            }),
            fetcher: mediaFetcher("adaptive-log-bytes"),
          },
        );

        assert.equal(result.status, "cached", testCase.label);
        assert.deepEqual(reportedReasons, [testCase.expectedReason], testCase.label);
        const fallbackLogs = loggedWarnings
          .map((line) => {
            try {
              return JSON.parse(line) as { event?: string; reason?: string };
            } catch {
              return null;
            }
          })
          .filter((entry): entry is { event: string; reason?: string } => (
            entry?.event === "youtube_adaptive_fallback"
          ));
        assert.deepEqual(
          fallbackLogs.map((entry) => entry.reason),
          [testCase.expectedReason],
          testCase.label,
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});
