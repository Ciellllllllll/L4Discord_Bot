import assert from "node:assert/strict";
import test from "node:test";
import { downloadGoogleVideoToBuffer, googleVideoContentLength } from "./googleVideoDownload.js";

test("googleVideoContentLength reads clen and rejects missing or invalid values", () => {
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback?clen=1234"), 1234);
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback"), null);
  assert.equal(googleVideoContentLength("https://rr.googlevideo.com/videoplayback?clen=-1"), null);
});

test("download rejects a redirect to a non-https localhost address and cancels its body", async () => {
  let bodyCanceled = false;
  const redirectBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() {
      bodyCanceled = true;
    },
  });
  const fetcher = async (): Promise<Response> => new Response(redirectBody, {
    status: 302,
    headers: { location: "http://127.0.0.1:8788/secret" },
  });

  const result = await downloadGoogleVideoToBuffer("https://rr.googlevideo.com/videoplayback?clen=100", {
    fetcher: fetcher as typeof fetch,
    maxBytes: 10 * 1024 * 1024,
  });

  assert.equal(result.status, "error");
  assert.equal(bodyCanceled, true);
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
