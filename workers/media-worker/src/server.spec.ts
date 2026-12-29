import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Limiter } from "./limiter.js";
import { createMediaServer, type MediaServerOptions } from "./server.js";

type RunningServer = {
  baseUrl: string;
  close: () => Promise<void>;
};

async function startServer(options: MediaServerOptions): Promise<RunningServer> {
  const server = createMediaServer(options);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    }),
  };
}

async function withTempVideoDir<T>(run: (videoDir: string) => Promise<T>): Promise<T> {
  const videoDir = await mkdtemp(join(tmpdir(), "media-worker-spec-"));
  try {
    return await run(videoDir);
  } finally {
    await rm(videoDir, { recursive: true, force: true });
  }
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function hasFfmpeg(): boolean {
  return spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
}

async function makeTestMedia(dir: string): Promise<{ video: Buffer; audio: Buffer }> {
  const videoPath = join(dir, "video.mp4");
  const audioPath = join(dir, "audio.mp4");
  const make = (args: string[]): void => {
    const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "ignore" });
    assert.equal(made.status, 0);
  };
  make(["-f", "lavfi", "-i", "testsrc=duration=1:size=64x64:rate=10", "-c:v", "mpeg4", "-an", videoPath]);
  make(["-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", "-vn", audioPath]);
  return {
    video: await readFile(videoPath),
    audio: await readFile(audioPath),
  };
}

function buildMuxBody(video: Buffer, audio?: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(video.byteLength, 0);
  return Buffer.concat([header, video, ...(audio ? [audio] : [])]);
}

test("GET /health returns ok", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const response = await fetch(`${server.baseUrl}/health`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
    } finally {
      await server.close();
    }
  });
});

test("cache endpoints check existence and evict expired videos", async () => {
  await withTempVideoDir(async (videoDir) => {
    await mkdir(videoDir, { recursive: true });
    const cachedPath = join(videoDir, "dQw4w9WgXcQ.mp4");
    await writeFile(cachedPath, Buffer.from("video"));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(cachedPath, oldTime, oldTime);

    const server = await startServer({ videoDir });
    try {
      const missing = await postJson(`${server.baseUrl}/youtube/cache/exists`, { videoId: "missing12345" });
      assert.equal(missing.status, 200);
      assert.deepEqual(await missing.json(), { exists: false });

      const present = await postJson(`${server.baseUrl}/youtube/cache/exists`, { videoId: "dQw4w9WgXcQ" });
      assert.equal(present.status, 200);
      assert.deepEqual(await present.json(), { exists: true });

      const invalid = await postJson(`${server.baseUrl}/youtube/cache/exists`, { videoId: "../etc/passwd" });
      assert.equal(invalid.status, 400);

      const cleanup = await postJson(`${server.baseUrl}/youtube/cache/cleanup`, { retentionDays: 1 });
      assert.equal(cleanup.status, 200);
      assert.deepEqual(await cleanup.json(), { evictedVideoIds: ["dQw4w9WgXcQ"] });

      const after = await postJson(`${server.baseUrl}/youtube/cache/exists`, { videoId: "dQw4w9WgXcQ" });
      assert.deepEqual(await after.json(), { exists: false });
    } finally {
      await server.close();
    }
  });
});

test("download endpoint rejects non-googlevideo URLs before downloading", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const rejectedUrls = [
        "http://rr1---sn.googlevideo.com/videoplayback",
        "https://example.com/video.mp4",
        "https://googlevideo.com.evil.example/video.mp4",
        "https://evilgooglevideo.com/video.mp4",
        "https://googlevideo.com@evil.example/video.mp4",
      ];
      for (const mediaUrl of rejectedUrls) {
        const response = await postJson(`${server.baseUrl}/youtube/download`, { mediaUrl, maxBytes: 1024 });
        assert.equal(response.status, 400, mediaUrl);
        assert.deepEqual(await response.json(), { error: "invalid_media_url" });
      }
    } finally {
      await server.close();
    }
  });
});

test("heavy endpoint returns 503 when the limiter queue is full", async () => {
  await withTempVideoDir(async (videoDir) => {
    const limiter = new Limiter({ maxConcurrent: 1, maxQueue: 0 });
    const release = await limiter.acquire();
    const server = await startServer({ videoDir, limiter });
    try {
      const response = await postJson(`${server.baseUrl}/youtube/download`, {
        mediaUrl: "https://rr1---sn.googlevideo.com/videoplayback",
        maxBytes: 1024,
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "worker_busy" });
    } finally {
      release();
      await server.close();
    }
  });
});

test("JSON endpoints reject invalid JSON and oversized bodies", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const invalid = await fetch(`${server.baseUrl}/youtube/persist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      });
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { error: "invalid_json" });

      const oversized = await postJson(`${server.baseUrl}/youtube/persist`, {
        padding: "x".repeat(70 * 1024),
      });
      assert.equal(oversized.status, 413);
      assert.deepEqual(await oversized.json(), { error: "payload_too_large" });
    } finally {
      await server.close();
    }
  });
});

test("JSON endpoint rejects a chunked body over the size limit with 413", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const payload = Buffer.alloc(70 * 1024, 0x78);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      });
      const response = await fetch(`${server.baseUrl}/youtube/persist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "payload_too_large" });
    } finally {
      await server.close();
    }
  });
});

test("download endpoint rejects maxBytes above the 100MB attachment limit", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const response = await postJson(`${server.baseUrl}/youtube/download`, {
        mediaUrl: "https://rr1---sn.googlevideo.com/videoplayback",
        maxBytes: 100 * 1024 * 1024 + 1,
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_request" });
    } finally {
      await server.close();
    }
  });
});

test("download endpoint propagates request disconnects as aborted signals", async () => {
  await withTempVideoDir(async (videoDir) => {
    let receivedSignal: AbortSignal | undefined;
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    let signalAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      signalAborted = resolve;
    });
    const downloadVideo: NonNullable<MediaServerOptions["downloadVideo"]> = async (
      _url,
      requestOptions,
    ) => {
      const signal = requestOptions.signal;
      receivedSignal = signal;
      handlerStarted();
      if (!signal) {
        return { status: "error", reason: "missing_signal" };
      }
      if (signal.aborted) {
        signalAborted();
        return { status: "error", reason: "aborted" };
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          signalAborted();
          resolve();
        }, { once: true });
      });
      return { status: "error", reason: "aborted" };
    };
    const server = await startServer({ videoDir, downloadVideo });
    try {
      const payload = JSON.stringify({
        mediaUrl: "https://rr1---sn.googlevideo.com/videoplayback",
        maxBytes: 1024,
      });
      const clientRequest = httpRequest(`${server.baseUrl}/youtube/download`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      });
      clientRequest.on("error", () => undefined);
      clientRequest.end(payload);
      await started;
      assert.ok(receivedSignal);
      assert.equal(receivedSignal.aborted, false);
      clientRequest.destroy();
      const timeout = setTimeout(() => {
        throw new Error("download did not propagate the request abort");
      }, 2_000);
      try {
        await aborted;
      } finally {
        clearTimeout(timeout);
      }
      assert.equal(receivedSignal.aborted, true);
    } finally {
      await server.close();
    }
  });
});

test("download endpoint aborts the download signal on timeout while the client stays connected", async () => {
  await withTempVideoDir(async (videoDir) => {
    let receivedSignal: AbortSignal | undefined;
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    let signalAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      signalAborted = resolve;
    });
    const downloadVideo: NonNullable<MediaServerOptions["downloadVideo"]> = async (
      _url,
      requestOptions,
    ) => {
      const signal = requestOptions.signal;
      receivedSignal = signal;
      handlerStarted();
      if (!signal) {
        return { status: "error", reason: "missing_signal" };
      }
      if (signal.aborted) {
        signalAborted();
        return { status: "error", reason: "aborted" };
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          signalAborted();
          resolve();
        }, { once: true });
      });
      return { status: "error", reason: "aborted" };
    };
    const server = await startServer({ videoDir, downloadVideo });
    const clientAbort = new AbortController();
    try {
      const responsePromise = fetch(`${server.baseUrl}/youtube/download`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mediaUrl: "https://rr1---sn.googlevideo.com/videoplayback",
          maxBytes: 1024,
          timeoutMs: 40,
        }),
        signal: clientAbort.signal,
      });
      // 検証失敗時に finally で切断したときの拒否を未処理にしない。
      responsePromise.catch(() => undefined);
      await started;
      assert.ok(receivedSignal);
      assert.equal(receivedSignal.aborted, false);
      let deadline: NodeJS.Timeout | undefined;
      const timedOut = new Promise<boolean>((resolve) => {
        deadline = setTimeout(() => resolve(false), 500);
      });
      try {
        const wasAborted = await Promise.race([aborted.then(() => true), timedOut]);
        assert.equal(wasAborted, true);
      } finally {
        clearTimeout(deadline);
      }
      assert.equal(receivedSignal.aborted, true);
      const response = await responsePromise;
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { ok: false, reason: "aborted" });
    } finally {
      clientAbort.abort();
      await server.close();
    }
  });
});

test("persist endpoint serializes concurrent requests for the same video id", async () => {
  await withTempVideoDir(async (videoDir) => {
    let activeCount = 0;
    let maxActiveCount = 0;
    let callCount = 0;
    const persistVideo: NonNullable<MediaServerOptions["persistVideo"]> = async (input, options) => {
      assert.ok(input.videoId.length > 0);
      assert.ok(options.signal instanceof AbortSignal);
      activeCount += 1;
      callCount += 1;
      maxActiveCount = Math.max(maxActiveCount, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 80));
      activeCount -= 1;
      return {
        status: "cached",
        mediaUrl: "https://media.example.com/videos/dQw4w9WgXcQ.mp4",
        evictedVideoIds: [],
      };
    };
    const server = await startServer({ videoDir, persistVideo });
    try {
      const body = {
        videoId: "dQw4w9WgXcQ",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        publicBaseUrl: "https://media.example.com/videos/",
        timeoutMs: 5_000,
        minFreeBytes: 0,
      };
      const [first, second] = await Promise.all([
        postJson(`${server.baseUrl}/youtube/persist`, body),
        postJson(`${server.baseUrl}/youtube/persist`, body),
      ]);
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(callCount, 2);
      assert.equal(maxActiveCount, 1);
    } finally {
      await server.close();
    }
  });
});

test("persist endpoint validates video ids and returns fallback for an invalid public base URL", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const invalid = await postJson(`${server.baseUrl}/youtube/persist`, {
        videoId: "../../etc/passwd",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        publicBaseUrl: "https://media.example.com/videos/",
        timeoutMs: 1_000,
        minFreeBytes: 0,
      });
      assert.equal(invalid.status, 400);

      const invalidPublicBaseUrls = [
        "http://media.example.com/videos/",
        "https://127.0.0.1/v/",
        "https://localhost/v/",
        "https://169.254.169.254/v/",
        "https://10.0.0.1/v/",
      ];
      for (const publicBaseUrl of invalidPublicBaseUrls) {
        const fallback = await postJson(`${server.baseUrl}/youtube/persist`, {
          videoId: "dQw4w9WgXcQ",
          videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          publicBaseUrl,
          timeoutMs: 1_000,
          minFreeBytes: 0,
        });
        assert.equal(fallback.status, 200, publicBaseUrl);
        const body = await fallback.json() as { status: string; reason: string; evictedVideoIds: string[] };
        assert.equal(body.status, "fallback", publicBaseUrl);
        assert.equal(body.reason, "invalid_public_base_url", publicBaseUrl);
        assert.deepEqual(body.evictedVideoIds, [], publicBaseUrl);
      }
    } finally {
      await server.close();
    }
  });
});

test("persist endpoint respects the configured allowed public origins", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({
      videoDir,
      allowedPublicOrigins: new Set(["https://media.example"]),
    });
    try {
      const response = await postJson(`${server.baseUrl}/youtube/persist`, {
        videoId: "dQw4w9WgXcQ",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        publicBaseUrl: "https://other.example/videos/",
        timeoutMs: 1_000,
        minFreeBytes: 0,
      });
      assert.equal(response.status, 200);
      const body = await response.json() as { status: string; reason: string };
      assert.equal(body.status, "fallback");
      assert.equal(body.reason, "invalid_public_base_url");
    } finally {
      await server.close();
    }
  });
});

test("channel-videos and playability endpoints propagate request disconnects as aborted signals", async () => {
  await withTempVideoDir(async (videoDir) => {
    for (const endpoint of ["channel-videos", "playability"] as const) {
      let receivedSignal: AbortSignal | undefined;
      let handlerStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        handlerStarted = resolve;
      });
      let signalAborted!: () => void;
      const aborted = new Promise<void>((resolve) => {
        signalAborted = resolve;
      });
      const waitForAbort = async (signal: AbortSignal | undefined): Promise<void> => {
        receivedSignal = signal;
        handlerStarted();
        if (!signal) {
          throw new Error("missing AbortSignal");
        }
        if (signal.aborted) {
          signalAborted();
          return;
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            signalAborted();
            resolve();
          }, { once: true });
        });
      };
      const fetchChannelVideos: NonNullable<MediaServerOptions["fetchChannelVideos"]> = async (
        _channelId,
        requestOptions,
      ) => {
        await waitForAbort(requestOptions?.signal);
        return { ok: false, error: "aborted" };
      };
      const checkPlayability: NonNullable<MediaServerOptions["checkPlayability"]> = async (
        _videoId,
        requestOptions,
      ) => {
        await waitForAbort(requestOptions?.signal);
        return false;
      };
      const server = await startServer(endpoint === "channel-videos"
        ? { videoDir, fetchChannelVideos }
        : { videoDir, checkPlayability });
      try {
        const payload = JSON.stringify(
          endpoint === "channel-videos" ? { channelId: "UCtest" } : { videoId: "test-video" },
        );
        const clientRequest = httpRequest(`${server.baseUrl}/youtube/${endpoint}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
          },
        });
        clientRequest.on("error", () => undefined);
        clientRequest.end(payload);
        await started;
        assert.ok(receivedSignal, endpoint);
        assert.equal(receivedSignal.aborted, false, endpoint);
        clientRequest.destroy();
        const timeout = setTimeout(() => {
          throw new Error(`${endpoint} did not propagate the request abort`);
        }, 2_000);
        try {
          await aborted;
        } finally {
          clearTimeout(timeout);
        }
        assert.equal(receivedSignal.aborted, true, endpoint);
      } finally {
        await server.close();
      }
    }
  });
});

test("resolve-media endpoint propagates request disconnects as aborted signals", async () => {
  await withTempVideoDir(async (videoDir) => {
    let receivedSignal: AbortSignal | undefined;
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    let signalAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      signalAborted = resolve;
    });
    const resolveMedia: NonNullable<MediaServerOptions["resolveMedia"]> = async (_url, requestOptions) => {
      const signal = requestOptions?.signal;
      receivedSignal = signal;
      handlerStarted();
      if (!signal) {
        return { status: "fallback", reason: "missing_signal" };
      }
      if (signal.aborted) {
        signalAborted();
        return { status: "fallback", reason: "aborted" };
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          signalAborted();
          resolve();
        }, { once: true });
      });
      return { status: "fallback", reason: "aborted" };
    };
    const server = await startServer({ videoDir, resolveMedia });
    try {
      const payload = JSON.stringify({ url: "https://www.youtube.com/watch?v=disconnect-video" });
      const clientRequest = httpRequest(`${server.baseUrl}/youtube/resolve-media`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      });
      clientRequest.on("error", () => undefined);
      clientRequest.end(payload);
      await started;
      assert.ok(receivedSignal);
      assert.equal(receivedSignal.aborted, false);
      clientRequest.destroy();
      const timeout = setTimeout(() => {
        throw new Error("resolve-media did not propagate the request abort");
      }, 2_000);
      try {
        await aborted;
      } finally {
        clearTimeout(timeout);
      }
      assert.equal(receivedSignal.aborted, true);
    } finally {
      await server.close();
    }
  });
});

test("resolve-media endpoint reports invalid URLs as fallback", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const response = await postJson(`${server.baseUrl}/youtube/resolve-media`, {
        url: "https://example.com/not-youtube",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: "fallback", reason: "invalid_url" });
    } finally {
      await server.close();
    }
  });
});

test("mux endpoint validates content type, header, and body format", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const wrongType = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-max-output-bytes": "1024" },
        body: Buffer.from([0, 0, 0, 1, 2]),
      });
      assert.equal(wrongType.status, 400);

      const missingHeader = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: Buffer.from([0, 0, 0, 1, 2]),
      });
      assert.equal(missingHeader.status, 400);
      assert.deepEqual(await missingHeader.json(), { error: "invalid_max_output_bytes" });

      const zeroHeader = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-max-output-bytes": "0" },
        body: Buffer.from([0, 0, 0, 1, 2]),
      });
      assert.equal(zeroHeader.status, 400);

      const tooBigHeader = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-max-output-bytes": String(100 * 1024 * 1024 + 1) },
        body: Buffer.from([0, 0, 0, 1, 2]),
      });
      assert.equal(tooBigHeader.status, 400);

      const shortBody = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-max-output-bytes": "1024" },
        body: Buffer.from([0, 0]),
      });
      assert.equal(shortBody.status, 400);

      const invalidLength = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-max-output-bytes": "1024" },
        body: Buffer.from([0, 0, 0, 50, 1, 2, 3]),
      });
      assert.equal(invalidLength.status, 400);
    } finally {
      await server.close();
    }
  });
});

test("mux endpoint rejects a request body over the size limit with 413", async () => {
  await withTempVideoDir(async (videoDir) => {
    const server = await startServer({ videoDir });
    try {
      const maxOutputBytes = 1024;
      const body = Buffer.alloc(4 + maxOutputBytes + 4 * 1024 * 1024 + 16);
      body.writeUInt32BE(maxOutputBytes, 0);
      const response = await fetch(`${server.baseUrl}/media/mux`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-max-output-bytes": String(maxOutputBytes) },
        body,
      });
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "payload_too_large" });
    } finally {
      await server.close();
    }
  });
});

test("mux endpoint muxes video and audio into an mp4", async (t) => {
  if (!hasFfmpeg()) {
    t.skip("ffmpeg is not installed in this environment");
    return;
  }
  const tempDir = await mkdtemp(join(tmpdir(), "media-worker-mux-"));
  try {
    const { video, audio } = await makeTestMedia(tempDir);
    await withTempVideoDir(async (videoDir) => {
      const server = await startServer({ videoDir });
      try {
        const response = await fetch(`${server.baseUrl}/media/mux`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-max-output-bytes": String(10 * 1024 * 1024) },
          body: buildMuxBody(video, audio),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "video/mp4");
        const output = Buffer.from(await response.arrayBuffer());
        assert.ok(output.byteLength > 0);

        const outputPath = join(tempDir, "muxed.mp4");
        await writeFile(outputPath, output);
        const probe = spawnSync("ffprobe", [
          "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", outputPath,
        ], { encoding: "utf8" });
        if (probe.status === 0) {
          assert.deepEqual(probe.stdout.trim().split(/\r?\n/).sort(), ["audio", "video"]);
        }

        const videoOnly = await fetch(`${server.baseUrl}/media/mux`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-max-output-bytes": String(10 * 1024 * 1024) },
          body: buildMuxBody(video),
        });
        assert.equal(videoOnly.status, 200);
        assert.ok((await videoOnly.arrayBuffer()).byteLength > 0);

        const tooLarge = await fetch(`${server.baseUrl}/media/mux`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-max-output-bytes": "1" },
          body: buildMuxBody(video, audio),
        });
        assert.equal(tooLarge.status, 422);
        assert.deepEqual(await tooLarge.json(), { ok: false, reason: "too_large" });

        const corrupt = await fetch(`${server.baseUrl}/media/mux`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-max-output-bytes": "1024" },
          body: buildMuxBody(Buffer.from("not a video")),
        });
        assert.equal(corrupt.status, 422);
        assert.deepEqual(await corrupt.json(), { ok: false, reason: "ffmpeg_failed" });
      } finally {
        await server.close();
      }
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
