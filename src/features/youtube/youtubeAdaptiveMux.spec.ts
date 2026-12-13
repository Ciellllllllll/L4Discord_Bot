import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { downloadAndMuxAdaptiveYouTubeVideo, isFfmpegAvailable } from "./youtubeAdaptiveMux.js";

test("downloadAndMuxAdaptiveYouTubeVideo rejects oversized video+audio before downloading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "adaptive-mux-oversized-"));
  try {
    let fetchCalls = 0;
    const result = await downloadAndMuxAdaptiveYouTubeVideo({
      videoUrl: "https://rr.example.googlevideo.com/v.mp4",
      videoBytes: 8_000_000,
      audioUrl: "https://rr.example.googlevideo.com/a.m4a",
      audioBytes: 3_000_000,
      outputPath: join(dir, "out.mp4.part"),
      maxBytes: 10_000_000,
      checkFfmpeg: async () => true,
      fetcher: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      },
    });
    assert.deepEqual(result, { status: "error", reason: "video_too_large" });
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadAndMuxAdaptiveYouTubeVideo skips downloading when ffmpeg is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "adaptive-mux-no-ffmpeg-"));
  try {
    let fetchCalls = 0;
    const result = await downloadAndMuxAdaptiveYouTubeVideo({
      videoUrl: "https://rr.example.googlevideo.com/v.mp4",
      videoBytes: 2_000_000,
      audioUrl: "https://rr.example.googlevideo.com/a.m4a",
      audioBytes: 500_000,
      outputPath: join(dir, "out.mp4.part"),
      maxBytes: 10_000_000,
      checkFfmpeg: async () => false,
      fetcher: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      },
    });
    assert.deepEqual(result, { status: "error", reason: "ffmpeg_unavailable" });
    assert.equal(fetchCalls, 0);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadAndMuxAdaptiveYouTubeVideo aborts sibling download and cleans up temp files on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "adaptive-mux-abort-"));
  try {
    let audioAborted = false;
    const result = await downloadAndMuxAdaptiveYouTubeVideo({
      videoUrl: "https://rr.example.googlevideo.com/v.mp4",
      videoBytes: 4_000_000,
      audioUrl: "https://rr.example.googlevideo.com/a.m4a",
      audioBytes: 4_000_000,
      outputPath: join(dir, "out.mp4.part"),
      maxBytes: 10_000_000,
      checkFfmpeg: async () => true,
      fetcher: async (url, init) => {
        if (url.includes("v.mp4")) {
          return new Response(null, { status: 403 });
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            audioAborted = true;
            reject(new Error("aborted"));
          });
        });
      },
    });
    assert.equal(result.status, "error");
    assert.equal(audioAborted, true);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadAndMuxAdaptiveYouTubeVideo removes temp files and output when ffmpeg fails on invalid inputs", async (t) => {
  if (!(await isFfmpegAvailable())) {
    t.skip("ffmpeg is not installed in this environment");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "adaptive-mux-bad-input-"));
  try {
    const result = await downloadAndMuxAdaptiveYouTubeVideo({
      videoUrl: "https://rr.example.googlevideo.com/v.mp4",
      videoBytes: 12,
      audioUrl: "https://rr.example.googlevideo.com/a.m4a",
      audioBytes: 12,
      outputPath: join(dir, "out.mp4.part"),
      maxBytes: 10_000_000,
      checkFfmpeg: async () => true,
      fetcher: async () => new Response(Buffer.from("not-a-valid!"), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "12" },
      }),
    });
    assert.deepEqual(result, { status: "error", reason: "adaptive_mux_error" });
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
