import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { downloadGoogleVideoToBuffer } from "./googleVideoBufferDownload.js";
import { googleVideoContentLength } from "./googleVideoDownload.js";
import { downloadGoogleVideoToFile } from "./googleVideoFileDownload.js";

test("googleVideoContentLength reads clen and rejects missing or invalid values", () => {
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback?clen=1234"), 1234);
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback"), null);
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback?clen=-1"), null);
});

test("download rejects a redirect to a non-https localhost address and cancels its body", async () => {
  const redirectLocations = [
    "http://127.0.0.1:8788/secret",
    "https://evil.example/x",
  ];
  for (const location of redirectLocations) {
    let calls = 0;
    let bodyCanceled = false;
    const redirectBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        bodyCanceled = true;
      },
    });
    const video = Buffer.from("redirected-video-bytes");
    const fetcher = async (): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        return new Response(redirectBody, {
          status: 302,
          headers: { location },
        });
      }
      return new Response(video, {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(video.byteLength) },
      });
    };

    const result = await downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback?clen=100", {
      fetcher: fetcher as unknown as typeof fetch,
      maxBytes: 10 * 1024 * 1024,
    });

    assert.equal(result.status, "error", location);
    assert.equal(calls, 1, `${location}: redirect target must not be requested`);
    assert.equal(bodyCanceled, true, `${location}: redirect body must be canceled`);
  }
});

test("download rejects a single response whose content type is not video or audio", async () => {
  let bodyCanceled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() {
      bodyCanceled = true;
    },
  });
  const fetcher = async (): Promise<Response> => new Response(body, {
    status: 200,
    headers: { "content-type": "text/html" },
  });

  const result = await downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 10 * 1024 * 1024,
  });

  assert.deepEqual(result, { status: "error", reason: "invalid_source_content_type" });
  assert.equal(bodyCanceled, true);
});

test("download rejects a single response whose Content-Length exceeds maxBytes", async () => {
  let bodyCanceled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() {
      bodyCanceled = true;
    },
  });
  const fetcher = async (): Promise<Response> => new Response(body, {
    status: 200,
    headers: { "content-type": "video/mp4", "content-length": "11" },
  });

  const result = await downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 10,
  });

  assert.deepEqual(result, { status: "error", reason: "video_too_large" });
  assert.equal(bodyCanceled, true);
});

test("download rejects a single response without Content-Length when the body exceeds maxBytes", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      controller.enqueue(new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16]));
      controller.close();
    },
  });
  const fetcher = async (): Promise<Response> => new Response(body, {
    status: 200,
    headers: { "content-type": "video/mp4" },
  });

  const result = await downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 10,
  });

  assert.deepEqual(result, { status: "error", reason: "video_too_large" });
});

test("download rejects a single response with HTTP 500", async () => {
  let bodyCanceled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() {
      bodyCanceled = true;
    },
  });
  const fetcher = async (): Promise<Response> => new Response(body, {
    status: 500,
    headers: { "content-type": "video/mp4" },
  });

  const result = await downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 10 * 1024 * 1024,
  });

  assert.deepEqual(result, { status: "error", reason: "source_http_500" });
  assert.equal(bodyCanceled, true);
});

test("downloadGoogleVideoToBuffer reports aborted when the signal aborts during a single response body", async () => {
  const controller = new AbortController();
  let bodyReadingStarted!: () => void;
  const readingStarted = new Promise<void>((resolve) => {
    bodyReadingStarted = resolve;
  });
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      bodyController = streamController;
      streamController.enqueue(new Uint8Array([1, 2, 3, 4]));
    },
    pull() {
      bodyReadingStarted();
      // 中断されるまで次のチャンクを返さず、本文の受信中に留める。
      return new Promise<void>(() => undefined);
    },
  });
  const fetcher = async (_input: string, init?: RequestInit): Promise<Response> => {
    init?.signal?.addEventListener("abort", () => {
      bodyController.error(new Error("body aborted"));
    }, { once: true });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "4" },
    });
  };

  const download = downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback?clen=100", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 1024,
    signal: controller.signal,
  });
  await readingStarted;
  controller.abort();
  const result = await download;

  assert.deepEqual(result, { status: "error", reason: "aborted" });
});

test("download follows a redirect within googlevideo.com over https", async () => {
  const calls: string[] = [];
  const video = Buffer.from("video-bytes");
  const fetcher = async (url: string): Promise<Response> => {
    calls.push(url);
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://rr2.googlevideo.com/videoplayback?clen=100" },
      });
    }
    return new Response(video, {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": String(video.byteLength) },
    });
  };

  const result = await downloadGoogleVideoToBuffer("https://rr1.googlevideo.com/videoplayback?clen=100", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 10 * 1024 * 1024,
  });

  assert.equal(result.status, "ok");
  assert.equal(calls.length, 2);
  assert.ok(calls[1]?.startsWith("https://rr2.googlevideo.com/"));
});

test("downloadGoogleVideoToBuffer stops a redirect chain after 5 redirects", async () => {
  const requestedUrls: string[] = [];
  // 上限が外れたとき無限ループで止まらないよう、想定より多くの要求が来たら失敗させる。
  const REQUEST_SAFETY_LIMIT = 20;
  const fetcher = async (url: string): Promise<Response> => {
    requestedUrls.push(url);
    if (requestedUrls.length > REQUEST_SAFETY_LIMIT) {
      throw new Error("redirect loop was not stopped");
    }
    const hostIndex = Number(/rr(\d+)\.googlevideo\.com/.exec(url)?.[1] ?? 0);
    const nextHostIndex = (hostIndex % 9) + 1;
    return new Response(null, {
      status: 302,
      headers: { location: `https://rr${nextHostIndex}.googlevideo.com/v` },
    });
  };

  // clen を 1MiB 以下にすると単一リクエスト経路に入り、再試行を挟まず 1 本のリダイレクト連鎖だけを数えられる。
  const result = await downloadGoogleVideoToBuffer("https://rr1.googlevideo.com/v?clen=100", {
    fetcher: fetcher as unknown as typeof fetch,
    maxBytes: 10 * 1024 * 1024,
  });

  assert.deepEqual(result, { status: "error", reason: "download_error" });
  assert.equal(requestedUrls.length, 6);
  assert.equal(requestedUrls[0], "https://rr1.googlevideo.com/v?clen=100");
});

const RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
const RANGE_TEST_MAX_BYTES = 10 * 1024 * 1024;

type RangeRequestRecord = {
  range: string;
  url: string;
};

// チャンクごとに異なるバイト列になるよう、位置に応じた値で埋める。
function makePatternBytes(totalBytes: number): Buffer {
  const bytes = Buffer.allocUnsafe(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) {
    bytes[i] = (i * 31 + (i >>> 8)) & 0xff;
  }
  return bytes;
}

function rangeResponseFetcher(
  data: Buffer,
  requests: RangeRequestRecord[],
): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
    requests.push({ range, url });
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      return new Response(null, { status: 400 });
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes ${start}-${end}/${data.byteLength}`,
      },
    });
  };
}

test("downloadGoogleVideoToBuffer restores known-size 206 parallel ranges at their offsets", async () => {
  const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
  const requests: RangeRequestRecord[] = [];
  const result = await downloadGoogleVideoToBuffer(
    `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
    {
      fetcher: rangeResponseFetcher(data, requests),
      maxBytes: RANGE_TEST_MAX_BYTES,
    },
  );

  assert.equal(result.status, "ok");
  if (result.status === "ok") {
    assert.equal(result.buffer.equals(data), true, "parallel chunks were not restored at their offsets");
    assert.equal(result.contentType, "video/mp4");
  }
  assert.deepEqual(requests.map((request) => request.range), [
    `bytes=0-${RANGE_CHUNK_BYTES - 1}`,
    `bytes=${RANGE_CHUNK_BYTES}-${2 * RANGE_CHUNK_BYTES - 1}`,
    `bytes=${2 * RANGE_CHUNK_BYTES}-${data.byteLength - 1}`,
  ]);
});

test("downloadGoogleVideoToFile restores known-size 206 parallel ranges at their offsets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-range-download-"));
  try {
    const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
    const requests: RangeRequestRecord[] = [];
    const filePath = join(directory, "video.mp4");
    const result = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
      filePath,
      {
        fetcher: rangeResponseFetcher(data, requests),
        maxBytes: RANGE_TEST_MAX_BYTES,
      },
    );

    assert.deepEqual(result, {
      status: "ok",
      contentLength: data.byteLength,
      contentType: "video/mp4",
    });
    assert.equal((await readFile(filePath)).equals(data), true, "file chunks were not restored at their offsets");
    assert.equal(requests.length, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToBuffer restores an unknown-size 206 parallel download", async () => {
  const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
  const requests: RangeRequestRecord[] = [];
  const result = await downloadGoogleVideoToBuffer(
    "https://rr.googlevideo.com/videoplayback",
    {
      fetcher: rangeResponseFetcher(data, requests),
      maxBytes: RANGE_TEST_MAX_BYTES,
    },
  );

  assert.equal(result.status, "ok");
  if (result.status === "ok") {
    assert.equal(result.buffer.equals(data), true, "unknown-size chunks were not restored at their offsets");
  }
  assert.equal(requests.length, 3);
  assert.equal(requests[0]?.range, `bytes=0-${RANGE_CHUNK_BYTES - 1}`);
});

test("downloadGoogleVideoToBuffer rejects an unknown-size total that exceeds maxBytes", async () => {
  const totalBytes = 3 * 1024 * 1024;
  const maxBytes = 2 * 1024 * 1024;
  const requests: RangeRequestRecord[] = [];
  const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
    requests.push({ range, url });
    return new Response(null, {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-${RANGE_CHUNK_BYTES - 1}/${totalBytes}`,
      },
    });
  };

  const result = await downloadGoogleVideoToBuffer(
    "https://rr.googlevideo.com/videoplayback",
    { fetcher, maxBytes },
  );

  assert.deepEqual(result, { status: "error", reason: "video_too_large" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.range, `bytes=0-${RANGE_CHUNK_BYTES - 1}`);
});

test("downloadGoogleVideoToFile rejects a parallel response whose Content-Range end mismatches", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-range-mismatch-"));
  try {
    const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
    const requests: RangeRequestRecord[] = [];
    const filePath = join(directory, "video.mp4");
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      requests.push({ range, url });
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(match);
      const start = Number(match[1]);
      const end = Number(match[2]) - 1;
      return new Response(data.subarray(start, end + 1), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${start}-${end}/${data.byteLength}`,
        },
      });
    };

    const result = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
      filePath,
      {
        fetcher,
        maxBytes: RANGE_TEST_MAX_BYTES,
        allowSingleFallback: false,
      },
    );

    assert.deepEqual(result, { status: "error", reason: "download_error" });
    assert.ok(requests.length >= 1);
    assert.ok(requests.every((request) => request.range.startsWith("bytes=")));
    const fileExists = await readFile(filePath).then(() => true, () => false);
    assert.equal(fileExists, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToFile rejects a parallel response whose Content-Range start mismatches", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-range-start-mismatch-"));
  try {
    const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
    const requests: RangeRequestRecord[] = [];
    const filePath = join(directory, "video.mp4");
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      requests.push({ range, url });
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(match);
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(null, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${start + 1}-${end}/${data.byteLength}`,
        },
      });
    };

    const result = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
      filePath,
      {
        fetcher,
        maxBytes: RANGE_TEST_MAX_BYTES,
        allowSingleFallback: false,
      },
    );

    assert.deepEqual(result, { status: "error", reason: "download_error" });
    assert.ok(requests.length >= 1);
    const fileExists = await readFile(filePath).then(() => true, () => false);
    assert.equal(fileExists, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToFile rejects a parallel response whose Content-Range total mismatches", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-range-total-mismatch-"));
  try {
    const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
    const requests: RangeRequestRecord[] = [];
    const filePath = join(directory, "video.mp4");
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      requests.push({ range, url });
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(match);
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(null, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${start}-${end}/${data.byteLength + 1}`,
        },
      });
    };

    const result = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
      filePath,
      {
        fetcher,
        maxBytes: RANGE_TEST_MAX_BYTES,
        allowSingleFallback: false,
      },
    );

    assert.deepEqual(result, { status: "error", reason: "download_error" });
    assert.ok(requests.length >= 1);
    const fileExists = await readFile(filePath).then(() => true, () => false);
    assert.equal(fileExists, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToFile rejects a 206 parallel response whose Content-Type is not audio or video", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-range-content-type-"));
  try {
    const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
    const requests: RangeRequestRecord[] = [];
    const filePath = join(directory, "video.mp4");
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      requests.push({ range, url });
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(match);
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response("blocked", {
        status: 206,
        headers: {
          "content-type": "text/html",
          "content-range": `bytes ${start}-${end}/${data.byteLength}`,
        },
      });
    };

    const result = await downloadGoogleVideoToFile(
      `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
      filePath,
      {
        fetcher,
        maxBytes: RANGE_TEST_MAX_BYTES,
        allowSingleFallback: false,
      },
    );

    assert.deepEqual(result, { status: "error", reason: "invalid_source_content_type" });
    assert.ok(requests.length >= 1);
    const fileExists = await readFile(filePath).then(() => true, () => false);
    assert.equal(fileExists, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("downloadGoogleVideoToBuffer fails without a single-request fallback when beforeWrite rejects", async () => {
  const data = makePatternBytes(2 * RANGE_CHUNK_BYTES + 64 * 1024);
  const requests: RangeRequestRecord[] = [];
  const seenMeta: Array<{ totalBytes: number | null; contentType: string | null }> = [];
  const result = await downloadGoogleVideoToBuffer(
    `https://rr.googlevideo.com/videoplayback?clen=${data.byteLength}`,
    {
      fetcher: rangeResponseFetcher(data, requests),
      maxBytes: RANGE_TEST_MAX_BYTES,
      beforeWrite: (meta) => {
        seenMeta.push(meta);
        return "rejected_by_policy";
      },
    },
  );

  assert.deepEqual(result, { status: "error", reason: "rejected_by_policy" });
  assert.equal(seenMeta.length, 1);
  assert.deepEqual(seenMeta[0], { totalBytes: data.byteLength, contentType: "video/mp4" });
  assert.ok(requests.length >= 1);
  assert.ok(requests.every((request) => request.range.startsWith("bytes=")));
});
