import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  fetchGoogleVideoBuffer,
  googleVideoContentLength,
  runParallelGoogleVideoDownload,
  type ChunkSink,
} from "./googleVideoDownload.js";
import { downloadGoogleVideoToFile } from "./googleVideoFileDownload.js";

const MIB = 1024 * 1024;

// Range に応じて video の該当範囲を返す、googlevideo の代わり
function makeRangeServer(video: Buffer, options: { ignoreRange?: boolean } = {}) {
  const ranges: string[] = [];
  const fetcher = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    if (!range || options.ignoreRange) {
      ranges.push("full");
      return new Response(video, {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(video.byteLength) },
      });
    }
    ranges.push(range);
    const [start, rawEnd] = range.replace("bytes=", "").split("-").map(Number) as [number, number];
    const end = Math.min(rawEnd, video.byteLength - 1);
    return new Response(video.subarray(start, end + 1), {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes ${start}-${end}/${video.byteLength}`,
      },
    });
  };
  return { fetcher: fetcher as typeof fetch, ranges };
}

function makeVideo(bytes: number): Buffer {
  return Buffer.from(Array.from({ length: bytes }, (_unused, index) => index % 251));
}

test("googleVideoContentLength reads clen and rejects missing or invalid values", () => {
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback?clen=1234"), 1234);
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback"), null);
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback?clen=-1"), null);
  assert.equal(googleVideoContentLength("not a url"), null);
});

test("fetchGoogleVideoBuffer downloads ranges in parallel and reassembles the video in order", async () => {
  const video = makeVideo(5 * MIB + 7);
  const server = makeRangeServer(video);
  const url = `https://rr.googlevideo.com/videoplayback?clen=${video.byteLength}`;

  const result = await fetchGoogleVideoBuffer(url, { fetcher: server.fetcher, maxBytes: 10 * MIB });

  assert.ok(result);
  assert.equal(result.contentType, "video/mp4");
  assert.ok(result.buffer.equals(video));
  assert.equal(server.ranges.length, 3);
  assert.ok(server.ranges.every((range) => range.startsWith("bytes=")));
});

test("fetchGoogleVideoBuffer pipelines parallel ranges even when clen is absent from the URL", async () => {
  const video = makeVideo(5 * MIB + 13);
  const server = makeRangeServer(video);
  const url = "https://rr.googlevideo.com/videoplayback";

  const result = await fetchGoogleVideoBuffer(url, { fetcher: server.fetcher, maxBytes: 10 * MIB });

  assert.ok(result);
  assert.ok(result.buffer.equals(video));
  assert.equal(server.ranges.length, 3);
  assert.ok(server.ranges.every((range) => range.startsWith("bytes=")));
});

test("fetchGoogleVideoBuffer falls back to a single request when the server ignores Range", async () => {
  const video = makeVideo(3 * MIB);
  const server = makeRangeServer(video, { ignoreRange: true });
  const url = `https://rr.googlevideo.com/videoplayback?clen=${video.byteLength}`;

  const result = await fetchGoogleVideoBuffer(url, { fetcher: server.fetcher, maxBytes: 10 * MIB });

  assert.ok(result);
  assert.ok(result.buffer.equals(video));
  assert.equal(server.ranges.at(-1), "full");
});

test("fetchGoogleVideoBuffer skips oversized and uses a single request for small videos", async () => {
  const video = makeVideo(3 * MIB);
  const oversized = makeRangeServer(video);
  const oversizedRes = await fetchGoogleVideoBuffer(
    `https://rr.googlevideo.com/v?clen=${video.byteLength}`,
    { fetcher: oversized.fetcher, maxBytes: MIB },
  );
  assert.equal(oversizedRes, undefined);
  assert.deepEqual(oversized.ranges, []);

  const small = makeRangeServer(video);
  await fetchGoogleVideoBuffer("https://rr.googlevideo.com/v?clen=100", {
    fetcher: small.fetcher,
    maxBytes: 10 * MIB,
  });
  assert.deepEqual(small.ranges, ["full"]);
});

test("downloadGoogleVideoToFile writes parallel chunks directly to disk without clen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "google-video-file-"));
  const outPath = join(dir, "video.mp4");
  try {
    const video = makeVideo(5 * MIB + 19);
    const server = makeRangeServer(video);

    const result = await downloadGoogleVideoToFile("https://rr.googlevideo.com/videoplayback", outPath, {
      fetcher: server.fetcher,
      maxBytes: 10 * MIB,
    });

    assert.equal(result.status, "ok");
    if (result.status === "ok") {
      assert.equal(result.contentLength, video.byteLength);
    }
    const written = await readFile(outPath);
    assert.ok(written.equals(video));
    assert.equal(server.ranges.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToFile stops immediately on 403 when allowSingleFallback is false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "google-video-no-fb-"));
  const outPath = join(dir, "video.mp4");
  try {
    const video = makeVideo(5 * MIB);
    let fullCalls = 0;
    const fetcher = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      if (!range) {
        fullCalls += 1;
        return new Response(video, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(video.byteLength) },
        });
      }
      if (range.startsWith("bytes=0-")) {
        return new Response(video.subarray(0, 2 * MIB), {
          status: 206,
          headers: { "content-type": "video/mp4", "content-range": `bytes 0-${2 * MIB - 1}/${video.byteLength}` },
        });
      }
      return new Response(null, { status: 403 });
    };

    const result = await downloadGoogleVideoToFile(`https://rr.googlevideo.com/v?clen=${video.byteLength}`, outPath, {
      fetcher: fetcher as typeof fetch,
      maxBytes: 10 * MIB,
      allowSingleFallback: false,
    });
    assert.deepEqual(result, { status: "error", reason: "download_error" });
    assert.equal(fullCalls, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToFile aborts before writing when beforeWrite rejects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "google-video-reject-"));
  const outPath = join(dir, "video.mp4");
  try {
    const video = makeVideo(5 * MIB);
    const server = makeRangeServer(video);

    const result = await downloadGoogleVideoToFile("https://rr.googlevideo.com/v", outPath, {
      fetcher: server.fetcher,
      maxBytes: 10 * MIB,
      beforeWrite: () => "insufficient_disk_space",
    });
    assert.deepEqual(result, { status: "error", reason: "insufficient_disk_space" });
    assert.equal(server.ranges.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToFile falls back cleanly to single stream after mid-chunk failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "google-video-fallback-"));
  const outPath = join(dir, "video.mp4");
  try {
    const video = makeVideo(5 * MIB);
    const fetcher = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      if (!range) {
        return new Response(video, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(video.byteLength) },
        });
      }
      if (range.startsWith("bytes=0-")) {
        return new Response(video.subarray(0, 2 * MIB), {
          status: 206,
          headers: { "content-type": "video/mp4", "content-range": `bytes 0-${2 * MIB - 1}/${video.byteLength}` },
        });
      }
      return new Response(null, { status: 403 });
    };

    const result = await downloadGoogleVideoToFile(`https://rr.googlevideo.com/v?clen=${video.byteLength}`, outPath, {
      fetcher: fetcher as typeof fetch,
      maxBytes: 10 * MIB,
    });
    assert.equal(result.status, "ok");
    const written = await readFile(outPath);
    assert.ok(written.equals(video));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mid-download AbortSignal abort never returns ok for buffer or file paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "google-video-abort-"));
  const outPath = join(dir, "video.mp4");
  try {
    const video = makeVideo(6 * MIB);
    const controller = new AbortController();
    let servedChunks = 0;
    const abortingFetcher = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
      assert.ok(match);
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), video.byteLength - 1);
      servedChunks += 1;
      if (servedChunks === 1) {
        // 1チャンク返却直後に外部から中断する（書き込み中の競合を再現）
        controller.abort(new Error("timeout"));
      }
      return new Response(video.subarray(start, end + 1), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${start}-${end}/${video.byteLength}`,
        },
      });
    };

    await assert.rejects(
      () => fetchGoogleVideoBuffer(`https://rr.googlevideo.com/v?clen=${video.byteLength}`, {
        fetcher: abortingFetcher as typeof fetch,
        maxBytes: 10 * MIB,
        signal: controller.signal,
      }),
    );

    const fileController = new AbortController();
    servedChunks = 0;
    const fileResult = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/v?clen=${video.byteLength}`,
      outPath,
      {
        fetcher: async (_input, init) => {
          const range = (init?.headers as Record<string, string> | undefined)?.Range;
          const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
          assert.ok(match);
          const start = Number(match[1]);
          const end = Math.min(Number(match[2]), video.byteLength - 1);
          servedChunks += 1;
          if (servedChunks === 1) {
            fileController.abort(new Error("timeout"));
          }
          return new Response(video.subarray(start, end + 1), {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes ${start}-${end}/${video.byteLength}`,
            },
          });
        },
        maxBytes: 10 * MIB,
        signal: fileController.signal,
        allowSingleFallback: false,
      },
    );
    assert.equal(fileResult.status, "error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Content-Range mismatch fails cleanly when single fallback is disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "google-video-mismatch-"));
  const outPath = join(dir, "video.mp4");
  try {
    const video = makeVideo(4 * MIB);
    const result = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/v?clen=${video.byteLength}`,
      outPath,
      {
        fetcher: async () => new Response(video.subarray(0, 2 * MIB), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-${2 * MIB - 1}/${video.byteLength + 100}`,
          },
        }),
        maxBytes: 10 * MIB,
        allowSingleFallback: false,
      },
    );
    assert.equal(result.status, "error");

    // 206 応答に Content-Range ヘッダが欠落している場合も拒否する
    const missingHeaderResult = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/v?clen=${video.byteLength}`,
      outPath,
      {
        fetcher: async () => new Response(video.subarray(0, 2 * MIB), {
          status: 206,
          headers: { "content-type": "video/mp4" },
        }),
        maxBytes: 10 * MIB,
        allowSingleFallback: false,
      },
    );
    assert.equal(missingHeaderResult.status, "error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runParallelGoogleVideoDownload preserves prepare/close and status semantics for known and unknown sizes", async () => {
  const video = makeVideo(4 * MIB);

  // サイズ既知: beforeWrite が拒否したときは prepare を呼ばずに close のみ行う。
  let prepareCount = 0;
  let closeCount = 0;
  const trackingSink: ChunkSink = {
    prepare: async () => {
      prepareCount += 1;
    },
    write: async () => undefined,
    close: async () => {
      closeCount += 1;
    },
  };
  const knownServer = makeRangeServer(video);
  const knownRejected = await runParallelGoogleVideoDownload(
    `https://rr.googlevideo.com/v?clen=${video.byteLength}`,
    trackingSink,
    {
      fetcher: knownServer.fetcher,
      maxBytes: 10 * MIB,
      beforeWrite: () => "quota_exceeded",
    },
  );
  assert.deepEqual(knownRejected, { status: "rejected", reason: "quota_exceeded" });
  assert.equal(prepareCount, 0);
  assert.equal(closeCount, 1);

  // サイズ不明: 200 応答は single_response として返し、sink は触らない。
  prepareCount = 0;
  closeCount = 0;
  const fullServer = makeRangeServer(video, { ignoreRange: true });
  const singleRes = await runParallelGoogleVideoDownload("https://rr.googlevideo.com/v", trackingSink, {
    fetcher: fullServer.fetcher,
    maxBytes: 10 * MIB,
  });
  assert.equal(singleRes.status, "single_response");
  if (singleRes.status === "single_response") {
    await singleRes.response.body?.cancel();
  }
  assert.equal(prepareCount, 0);
  assert.equal(closeCount, 0);

  // サイズ不明: 416 は fallback、動画/音声以外の Content-Type は rejected を返す。
  const range416 = await runParallelGoogleVideoDownload("https://rr.googlevideo.com/v", trackingSink, {
    fetcher: async () => new Response(null, { status: 416 }),
    maxBytes: 10 * MIB,
  });
  assert.deepEqual(range416, { status: "fallback" });

  const invalidType = await runParallelGoogleVideoDownload("https://rr.googlevideo.com/v", trackingSink, {
    fetcher: async () => new Response("<html>err</html>", {
      status: 206,
      headers: {
        "content-type": "text/html",
        "content-range": `bytes 0-${2 * MIB - 1}/${video.byteLength}`,
      },
    }),
    maxBytes: 10 * MIB,
  });
  assert.deepEqual(invalidType, { status: "rejected", reason: "invalid_source_content_type" });
});
