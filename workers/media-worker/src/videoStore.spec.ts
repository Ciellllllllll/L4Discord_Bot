import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cleanupYouTubeVideoCache,
  persistYouTubeVideo,
  requestPinnedAddress,
  validatePublicBaseUrl,
  youtubeVideoPublicUrl,
} from "./videoStore.js";
import { verifyPublicVideo } from "./publicVideoUrl.js";

const publicBaseUrl = "https://media.example/adhd/";
const lookupPublicHost = async () => [{ address: "93.184.216.34", family: 4 }];

// 接続先を 127.0.0.1 に固定しつつ、実在しないホスト名の証明書検証を通すためのテスト用証明書。
const pinnedTestCert = `-----BEGIN CERTIFICATE-----
MIIDPTCCAiWgAwIBAgIUH/3lNrgizeALq5qVOSNNftpQCTowDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTcGlubmVkLXRlc3QuaW52YWxpZDAeFw0yNjEyMjkwNDAy
NTdaFw0zNjEyMjYwNDAyNTdaMB4xHDAaBgNVBAMME3Bpbm5lZC10ZXN0LmludmFs
aWQwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC5gr/zUMlO6Ch/UUzM
rnGHIAS2NVKjFYpP32wTh5tCRqnEohTVv1o94MeqFRNTLRkoSekJteg+52/TBQX3
sxCHXew14SNfFXVLK0MAqq1XEhlApsbOMjg4WlxQXQL9BVuXyyLEgRfks+zpjL6k
GqlKa2Citd3Qwk7GWcCGasKdNwB+4/OeT7XQiYNL4u8olqR9BYrkdg9ORLZQW4Rc
TiPWcnGCSFhr6Tk4dxMpAutfj8rpfrM9tEoUx+5zka0m6SJzJuiutSORtDmDX4HG
H8qPUvnTypCU0Qabv7KeOkw1NQnnOcOdbLSfjqLs7SZYxIQur5+Rr+okxvLq8eGw
mMkxAgMBAAGjczBxMB0GA1UdDgQWBBSr0qtiav1d50ijm20zW8sm6KWLFzAfBgNV
HSMEGDAWgBSr0qtiav1d50ijm20zW8sm6KWLFzAPBgNVHRMBAf8EBTADAQH/MB4G
A1UdEQQXMBWCE3Bpbm5lZC10ZXN0LmludmFsaWQwDQYJKoZIhvcNAQELBQADggEB
AE24AAUtQq0wrEjQc51FCV1qa/X+17PaOD2Ou1Lut5OfwR1IAVXC1pHrVOMmHdYF
xaMmtsaiZgvTFfRp6I5Lo+HFypYHGOjGCBHixF8E9lqGSL2xHCPMq+5IS+YsdHAd
6INeD4CpHwh7ha4lOCi+rp0C0NO9sN7LoBsjX0Pf/ZZUeDdXGrdBYb3f70NR5IAK
QQ4F81ROFsoBTBiCm7u/qT4vkF/RiFoDiWHjy2GGc4o6RkO4zZAAwLsR7sdatt4x
lqlMVA1pKm0nXbOkFDLvq3U0qTM9tinrs13v41Z+MKb1Z81lo+Huqu5XNmHPkAjw
KosJ7zVnbjAbto/m2WaJeqg=
-----END CERTIFICATE-----
`;
const pinnedTestKey = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC5gr/zUMlO6Ch/
UUzMrnGHIAS2NVKjFYpP32wTh5tCRqnEohTVv1o94MeqFRNTLRkoSekJteg+52/T
BQX3sxCHXew14SNfFXVLK0MAqq1XEhlApsbOMjg4WlxQXQL9BVuXyyLEgRfks+zp
jL6kGqlKa2Citd3Qwk7GWcCGasKdNwB+4/OeT7XQiYNL4u8olqR9BYrkdg9ORLZQ
W4RcTiPWcnGCSFhr6Tk4dxMpAutfj8rpfrM9tEoUx+5zka0m6SJzJuiutSORtDmD
X4HGH8qPUvnTypCU0Qabv7KeOkw1NQnnOcOdbLSfjqLs7SZYxIQur5+Rr+okxvLq
8eGwmMkxAgMBAAECggEAGo+peyWUhTtBXSVfWSka8S147zvIRrh1UsVbHJq8dKtY
cGKCmC4rNhPikqws1apt4TJf7veANs19Wdnsxk/5rGAay4YeQeV5I1eg4s4NPpvF
SNf4PBq9qPfrIsiGfoLPX/cCVd9j8+d9It13iFiW56RjNDjU9yhzDfxY0AYmMkso
2V7dnhtHo4qcs3Eh6qpmPvI7RQ5Qs1qL8jWmXf51yMdSJ8ILeH2izqP0jOqLblgz
gbx5EUHyjzKQNRX/9jAq+jBaW754IVi5YfNttF79mmQoL8wHDULS1X3o3mpf6YTd
h4EgpEEoBVQfcVNVQhaXgq2S7YfxLX4IEWGBuzZqbwKBgQDdx2SbUxO31+51sWUe
+CrteTc+leBPhKMY/du3x0WtH6pRe0aWF6xFQt7ANoZ1/IzbcsvJ5HCwSNfZ7zip
vCL07I1sqLLfPK3tDd6Z7ky2GTse9dCqK7JGIlW8A9Z2761n0Y4z2/fmzAqbi+2U
BqiGWAEU1mpunYGbRnC6FdLcPwKBgQDWIrWmYCKV/axbXoDG9bASe1Qfqnfa1UKj
UTpdUpC6uKlMXzsua0nV5piv5ndD9/QcmnPQUyqInmMk78c+pBqD8fjjWeRQljSC
DLEG1z8MgwgHgGgtf9zufYNhVbN5R6L3487jPdqO36N9urUabrR0NSEqACXwXXSi
SdE83We+jwKBgCe4wMI5HPz+hc06mpvzYuzpmwVwnp5faT7eqO2/mTEqzLyPUdMs
JkS5d2AB5A9Zzni3lNxyN+S7Bz4XZJSyB6jKfYIKrQ7itVwR8d6sGb07w6UF7fus
m9+H4scsAMuIngxMMiYDreD+hp/ZbhHnJ2P4eykaRjHNsBr5gNMzeXLNAoGAYR0Y
uL28sb18H2v6h0EBe0BHZJ0RAkPZluvNxmkdjjEVRrehxWmO8N1FvfCNglu/cAF0
KLSvA4qheCzudbBC/jgNIj6wVwPoCFrtJicURv5d89j+ZjQo5Fgz7z7IyGX+uOGu
AE0bA9TU9r5oR/aRDGrUAZJTonEf5kIIDMx0sm0CgYEA2HI3XZkih614MjIiK23N
JM5ygqhrRFSDEvICc4UxZvLxZ1OzGBmhBUHhNE5JiIXYKM8vVt96G+64lWyjQUSV
NCWyIUHh3dkulJJZJ4WKBsMIFFZ5gtCfdYFHTg7s6mj8DuxrTVtpv5B+6hhZx1Zq
ez+PT44QuGVhtLyZ3Ak/4OM=
-----END PRIVATE KEY-----
`;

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

async function withLocalHttpsServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer({ key: pinnedTestKey, cert: pinnedTestCert }, handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

// 実ファイルシステムと同じく、書きかけの .part も含めたディレクトリ内全ファイルの合計を空き容量から引く。
function makeDiskStatfs(directory: string, totalFreeBytes: number) {
  return async () => {
    const entries = await readdir(directory);
    let used = 0;
    for (const name of entries) {
      const metadata = await stat(join(directory, name)).catch(() => null);
      if (metadata?.isFile()) {
        used += metadata.size;
      }
    }
    return { bavail: totalFreeBytes - used, bsize: 1 };
  };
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

test("requestPinnedAddress connects to the pinned IPv4 address with Node.js autoSelectFamily", async () => {
  const server = createServer({ key: pinnedTestKey, cert: pinnedTestCert }, (request, response) => {
    if (request.method === "HEAD") {
      response.writeHead(200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
      });
      response.end();
      return;
    }
    response.writeHead(206, {
      "content-type": "video/mp4",
      "content-range": "bytes 0-0/4",
      "content-length": "1",
    });
    response.end("x");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    const response = await requestPinnedAddress(
      `https://pinned-test.invalid:${port}/video.mp4`,
      { method: "HEAD" },
      [{ address: "127.0.0.1", family: 4 }],
      controller.signal,
      pinnedTestCert,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "video/mp4");
    assert.equal(response.headers.get("accept-ranges"), "bytes");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

test("requestPinnedAddress falls back to a later reachable address", async () => {
  await withLocalHttpsServer((request, response) => {
    if (request.method === "HEAD") {
      response.writeHead(200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
      });
      response.end();
      return;
    }
    response.writeHead(206, {
      "content-type": "video/mp4",
      "content-range": "bytes 0-0/4",
      "content-length": "1",
    });
    response.end("x");
  }, async (port) => {
    const controller = new AbortController();
    const response = await requestPinnedAddress(
      `https://pinned-test.invalid:${port}/video.mp4`,
      { method: "HEAD" },
      [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
      controller.signal,
      pinnedTestCert,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "video/mp4");
  });
});

test("requestPinnedAddress closes the response stream after reading headers", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let responseClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    responseClosed = resolve;
  });
  try {
    await withLocalHttpsServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
      });
      response.flushHeaders();
      response.on("close", responseClosed);
    }, async (port) => {
      const controller = new AbortController();
      const result = await requestPinnedAddress(
        `https://pinned-test.invalid:${port}/video.mp4`,
        { method: "GET", headers: { Range: "bytes=0-0" } },
        [{ address: "127.0.0.1", family: 4 }],
        controller.signal,
        pinnedTestCert,
      );
      assert.equal(result.status, 200);
      const closedAt = Date.now();
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          closed,
          new Promise<never>((_resolve, reject) => {
            closeTimer = setTimeout(() => reject(new Error("server response was not closed")), 1_000);
          }),
        ]);
      } finally {
        if (closeTimer) {
          clearTimeout(closeTimer);
        }
      }
      assert.ok(Date.now() - closedAt < 1_000, "server response stayed open after requestPinnedAddress returned");
    });
  } finally {
    clearTimeout(keepAlive);
  }
});

test("persistYouTubeVideo verifies a cached video through the pinned HTTPS address without a custom fetcher", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-pinned-verify-"));
  const requests: Array<{ method: string | undefined; headers: IncomingHttpHeaders }> = [];
  try {
    await writeFile(join(directory, "pinned-video.mp4"), "test");
    await withLocalHttpsServer((request, response) => {
      requests.push({ method: request.method, headers: request.headers });
      if (request.method === "HEAD") {
        response.writeHead(200, {
          "content-type": "video/mp4",
          "accept-ranges": "bytes",
        });
        response.end();
        return;
      }
      response.writeHead(206, {
        "content-type": "video/mp4",
        "content-range": "bytes 0-0/4",
        "content-length": "1",
      });
      response.end("x");
    }, async (port) => {
      const result = await persistYouTubeVideo(
        { videoId: "pinned-video", videoUrl: "https://www.youtube.com/watch?v=pinned-video" },
        {
          directory,
          publicBaseUrl: `https://pinned-test.invalid:${port}/`,
          timeoutMs: 2_000,
          minFreeBytes: 0,
          checkFfmpeg: async () => false,
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
          mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
          publicVerifyCa: pinnedTestCert,
        },
      );
      assert.deepEqual(result, {
        status: "cached",
        mediaUrl: `https://pinned-test.invalid:${port}/pinned-video.mp4`,
        evictedVideoIds: [],
      });
    });
    assert.deepEqual(requests.map((request) => request.method).sort(), ["GET", "HEAD"]);
    for (const request of requests) {
      assert.equal(request.headers["user-agent"], "node");
      assert.equal(request.headers.accept, "*/*");
    }
    assert.equal(requests.find((request) => request.method === "GET")?.headers.range, "bytes=0-0");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo verifies a new video through the pinned HTTPS address without a custom fetcher", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-pinned-new-"));
  try {
    await withLocalHttpsServer((request, response) => {
      if (request.method === "HEAD") {
        response.writeHead(200, {
          "content-type": "video/mp4",
          "accept-ranges": "bytes",
        });
        response.end();
        return;
      }
      response.writeHead(206, {
        "content-type": "video/mp4",
        "content-range": "bytes 0-0/4",
        "content-length": "1",
      });
      response.end("x");
    }, async (port) => {
      const result = await persistYouTubeVideo(
        { videoId: "pinned-new", videoUrl: "https://www.youtube.com/watch?v=pinned-new" },
        {
          directory,
          publicBaseUrl: `https://pinned-test.invalid:${port}/v/`,
          timeoutMs: 2_000,
          minFreeBytes: 0,
          checkFfmpeg: async () => true,
          adaptiveMediaResolver: async () => ({
            status: "ok",
            videoUrl: "https://rr.example.googlevideo.com/pinned-new-video.mp4",
            videoBytes: 2,
            audioUrl: "https://rr.example.googlevideo.com/pinned-new-audio.mp4",
            audioBytes: 2,
            shortSide: 720,
          }),
          adaptiveMuxer: async ({ outputPath }) => {
            await writeFile(outputPath, Buffer.from("test"));
            return { status: "ok", sizeBytes: 4 };
          },
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
          mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
          publicVerifyCa: pinnedTestCert,
        },
      );
      assert.deepEqual(result, {
        status: "cached",
        mediaUrl: `https://pinned-test.invalid:${port}/v/pinned-new.mp4`,
        evictedVideoIds: [],
      });
    });
    assert.equal((await readFile(join(directory, "pinned-new.mp4"))).toString(), "test");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects reusing a cached file that changed during public verification", async () => {
  const cases = [
    {
      label: "removed",
      sabotage: async (filePath: string) => {
        await rm(filePath, { force: true });
      },
    },
    {
      label: "replaced with a different size",
      sabotage: async (filePath: string) => {
        await writeFile(filePath, "different-size");
      },
    },
  ];
  for (const testCase of cases) {
    const directory = await mkdtemp(join(tmpdir(), "media-worker-reuse-changed-"));
    try {
      const finalPath = join(directory, "reuse-changed.mp4");
      await writeFile(finalPath, "test");
      let sabotaged = false;
      const fetcher: typeof fetch = async (_input, init) => {
        if (!sabotaged) {
          sabotaged = true;
          await testCase.sabotage(finalPath);
        }
        return verifiedPublicResponse(init, 4);
      };
      const result = await persistYouTubeVideo(
        { videoId: "reuse-changed", videoUrl: "https://www.youtube.com/watch?v=reuse-changed" },
        {
          directory,
          publicBaseUrl,
          timeoutMs: 2_000,
          minFreeBytes: 0,
          checkFfmpeg: async () => false,
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: lookupPublicHost,
          mediaResolver: async () => ({
            status: "ok",
            mediaUrl: "https://rr.example.googlevideo.com/reuse-changed.mp4",
          }),
          fetcher,
        },
      );
      assert.equal(result.status, "fallback", testCase.label);
      if (result.status === "fallback") {
        assert.equal(result.reason, "cache_evicted_during_verify", testCase.label);
        assert.equal(
          result.googleVideoUrl,
          "https://rr.example.googlevideo.com/reuse-changed.mp4",
          testCase.label,
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("persistYouTubeVideo rejects a redirect through the pinned HTTPS address", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-pinned-redirect-"));
  try {
    await writeFile(join(directory, "pinned-redirect.mp4"), "test");
    await withLocalHttpsServer((_request, response) => {
      response.writeHead(302, { location: "http://127.0.0.1/internal" });
      response.end();
    }, async (port) => {
      const result = await persistYouTubeVideo(
        { videoId: "pinned-redirect", videoUrl: "https://www.youtube.com/watch?v=pinned-redirect" },
        {
          directory,
          publicBaseUrl: `https://pinned-test.invalid:${port}/`,
          timeoutMs: 2_000,
          minFreeBytes: 0,
          checkFfmpeg: async () => false,
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
          mediaResolver: async () => ({
            status: "ok",
            mediaUrl: "https://rr.example.googlevideo.com/pinned-redirect.mp4",
          }),
          publicVerifyCa: pinnedTestCert,
        },
      );
      assert.equal(result.status, "fallback");
      if (result.status === "fallback") {
        assert.equal(result.reason, "public_http_302");
      }
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo aborts a hanging pinned HTTPS verification when the caller aborts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-pinned-abort-"));
  try {
    await writeFile(join(directory, "pinned-hang.mp4"), "test");
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    await withLocalHttpsServer((_request, _response) => {
      requestStarted();
    }, async (port) => {
      const controller = new AbortController();
      const persist = persistYouTubeVideo(
        { videoId: "pinned-hang", videoUrl: "https://www.youtube.com/watch?v=pinned-hang" },
        {
          directory,
          publicBaseUrl: `https://pinned-test.invalid:${port}/`,
          timeoutMs: 5_000,
          minFreeBytes: 0,
          checkFfmpeg: async () => false,
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
          mediaResolver: async () => ({
            status: "ok",
            mediaUrl: "https://rr.example.googlevideo.com/pinned-hang.mp4",
          }),
          publicVerifyCa: pinnedTestCert,
          signal: controller.signal,
        },
      );
      await started;
      const abortedAt = Date.now();
      controller.abort();
      const result = await persist;
      assert.ok(Date.now() - abortedAt < 1_000, "caller abort did not cancel the hanging verification");
      assert.equal(result.status, "fallback");
      if (result.status === "fallback") {
        assert.equal(result.reason, "public_unavailable");
      }
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo aborts a hanging public verification after a new download when the caller aborts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-new-verify-abort-"));
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    let verifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      verifyStarted = resolve;
    });
    const fetcher: typeof fetch = (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        return Promise.resolve(new Response(Buffer.from("video-bytes"), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "11" },
        }));
      }
      verifyStarted();
      const signal = init?.signal ?? undefined;
      if (!signal) {
        return Promise.reject(new Error("missing AbortSignal"));
      }
      if (signal.aborted) {
        return Promise.reject(signal.reason);
      }
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const controller = new AbortController();
    const persist = persistYouTubeVideo(
      { videoId: "new-verify-hang", videoUrl: "https://www.youtube.com/watch?v=new-verify-hang" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 5_000,
        minFreeBytes: 0,
        cacheMaxBytes: 1024,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/new-verify-hang.mp4",
        }),
        fetcher,
        signal: controller.signal,
      },
    );
    await started;
    const abortedAt = Date.now();
    controller.abort();
    const result = await persist;
    assert.ok(Date.now() - abortedAt < 1_000, "caller abort did not cancel the hanging verification");
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_unavailable");
    }
    assert.deepEqual(await readdir(directory), []);
  } finally {
    clearTimeout(keepAlive);
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo passes options.signal to the 360p mediaResolver", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-resolver-signal-"));
  try {
    const controller = new AbortController();
    let resolverSignal: AbortSignal | undefined;
    const result = await persistYouTubeVideo(
      { videoId: "resolver-signal", videoUrl: "https://www.youtube.com/watch?v=resolver-signal" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async (_url, resolverOptions) => {
          resolverSignal = resolverOptions?.signal;
          return {
            status: "ok",
            mediaUrl: "https://rr.example.googlevideo.com/resolver-signal.mp4",
          };
        },
        fetcher: mediaFetcher("test"),
        signal: controller.signal,
      },
    );
    assert.equal(result.status, "cached");
    assert.equal(resolverSignal, controller.signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo propagates caller aborts to adaptiveMediaResolver", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-adaptive-signal-"));
  try {
    const controller = new AbortController();
    let adaptiveSignal: AbortSignal | undefined;
    const result = await persistYouTubeVideo(
      { videoId: "adaptive-signal", videoUrl: "https://www.youtube.com/watch?v=adaptive-signal" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => true,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        adaptiveMediaResolver: async (_url, resolverOptions) => {
          adaptiveSignal = resolverOptions.signal;
          return { status: "fallback", reason: "adaptive_test" };
        },
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/adaptive-signal.mp4",
        }),
        fetcher: mediaFetcher("test"),
        signal: controller.signal,
      },
    );
    assert.equal(result.status, "cached");
    assert.ok(adaptiveSignal, "adaptiveMediaResolver did not receive an AbortSignal");
    assert.equal(adaptiveSignal.aborted, false);
    controller.abort();
    assert.equal(adaptiveSignal.aborted, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo propagates caller aborts to the 360p download fetcher", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-download-signal-"));
  try {
    const controller = new AbortController();
    const baseFetcher = mediaFetcher("test");
    let downloadSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        downloadSignal = init?.signal ?? undefined;
      }
      return baseFetcher(input, init);
    };
    const result = await persistYouTubeVideo(
      { videoId: "download-signal", videoUrl: "https://www.youtube.com/watch?v=download-signal" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/download-signal.mp4",
        }),
        fetcher,
        signal: controller.signal,
      },
    );
    assert.equal(result.status, "cached");
    assert.ok(downloadSignal, "360p download fetcher did not receive an AbortSignal");
    assert.equal(downloadSignal.aborted, false);
    controller.abort();
    assert.equal(downloadSignal.aborted, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("youtubeVideoPublicUrl rejects internal hosts and respects allowed origins", () => {
  const rejectedBaseUrls = [
    "https://127.0.0.1/v/",
    "https://localhost/v/",
    "https://localhost../v/",
    "https://sub.localhost/v/",
    "https://169.254.169.254/v/",
    "https://10.0.0.1/v/",
    "https://172.16.0.1/v/",
    "https://192.168.1.1/v/",
    "https://192.0.0.1/v/",
    "https://192.0.2.1/v/",
    "https://192.88.99.1/v/",
    "https://198.51.100.1/v/",
    "https://203.0.113.1/v/",
    "https://100.64.0.1/v/",
    "https://198.18.0.1/v/",
    "https://[::1]/v/",
    "https://[::127.0.0.1]/v/",
    "https://[::a9fe:a9fe]/v/",
    "https://[64:ff9b:1::1]/v/",
    "https://[100::1]/v/",
    "https://[100:0:0:1::1]/v/",
    "https://[2001::1]/v/",
    "https://[2001:2::1]/v/",
    "https://[2001:5::1]/v/",
    "https://[2001:10::1]/v/",
    "https://[2001:20::1]/v/",
    "https://[2001:100::1]/v/",
    "https://[2001:1ff::1]/v/",
    "https://[2001:db8::1]/v/",
    "https://[3fff::1]/v/",
    "https://[4000::1]/v/",
    "https://[5f00::1]/v/",
    "https://[::ffff:127.0.0.1]/v/",
    "https://[::ffff:0:7f00:1]/v/",
    "https://[fc00::1]/v/",
    "https://[fe80::1]/v/",
    "https://[64:ff9b::7f00:1]/v/",
    "https://[2002:7f00:1::]/v/",
    "https://media.internal/v/",
    "https://media.internal../v/",
    "https://media.local/v/",
    "https://internal/v/",
    "https://nas.home.arpa/v/",
    "https://localhost.localdomain/v/",
    "https://media.lan/v/",
    "https://x.test/v/",
    "https://user:pass@media.example/v/",
    "https://user@media.example.com/v/",
    "https://:pass@media.example.com/v/",
  ];
  for (const baseUrl of rejectedBaseUrls) {
    assert.equal(youtubeVideoPublicUrl(baseUrl, "video"), null, baseUrl);
  }

  const allowedOrigins = new Set(["https://media.example", "https://cdn.example:8443"]);
  assert.equal(
    youtubeVideoPublicUrl("https://media.example/v/", "video"),
    "https://media.example/v/video.mp4",
  );
  assert.equal(
    youtubeVideoPublicUrl("https://media.example/v/", "video", allowedOrigins),
    "https://media.example/v/video.mp4",
  );
  assert.equal(youtubeVideoPublicUrl("https://other.example/v/", "video", allowedOrigins), null);
  assert.equal(
    validatePublicBaseUrl("https://cdn.example:8443/v/", allowedOrigins)?.origin,
    "https://cdn.example:8443",
  );
  assert.equal(validatePublicBaseUrl("https://cdn.example/v/", allowedOrigins), null);
  assert.equal(
    youtubeVideoPublicUrl("https://[2606:4700:4700::1111]/v/", "video"),
    "https://[2606:4700:4700::1111]/v/video.mp4",
  );
  assert.equal(
    youtubeVideoPublicUrl("https://[2001:200::1]/v/", "video"),
    "https://[2001:200::1]/v/video.mp4",
  );
});

test("validatePublicBaseUrl rejects reserved and multicast addresses", () => {
  const rejectedBaseUrls = [
    "https://0.0.0.1/v/",
    "https://224.0.0.1/v/",
    "https://240.0.0.1/v/",
    "https://[fec0::1]/v/",
    "https://[ff02::1]/v/",
  ];
  for (const baseUrl of rejectedBaseUrls) {
    assert.equal(validatePublicBaseUrl(baseUrl, undefined), null, baseUrl);
  }
});

test("persistYouTubeVideo and verifyPublicVideo respect allowed public origins", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-allowed-origins-"));
  try {
    const allowedOrigins = new Set(["https://media.example"]);
    let fetchCalls = 0;
    const result = await persistYouTubeVideo(
      { videoId: "origins-video", videoUrl: "https://www.youtube.com/watch?v=origins-video" },
      {
        directory,
        publicBaseUrl: "https://other.example/v/",
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        allowedPublicOrigins: allowedOrigins,
        fetcher: async () => {
          fetchCalls += 1;
          return publicResponse();
        },
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "invalid_public_base_url");
    }
    assert.equal(fetchCalls, 0);

    const verified = await verifyPublicVideo({
      mediaUrl: "https://other.example/video.mp4",
      timeoutMs: 1_000,
      expectedSize: 4,
      lookupHost: lookupPublicHost,
      allowedPublicOrigins: allowedOrigins,
      fetcher: async () => {
        fetchCalls += 1;
        return publicResponse();
      },
    });
    assert.deepEqual(verified, { status: "fallback", reason: "public_host_blocked" });
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("verifyPublicVideo clears its timeout timer after a successful verification", async () => {
  const signals: AbortSignal[] = [];
  const mediaUrl = `${publicBaseUrl}video.mp4`;
  const verified = await verifyPublicVideo({
    mediaUrl,
    timeoutMs: 30,
    expectedSize: 1,
    lookupHost: lookupPublicHost,
    fetcher: async (_input, init) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      return verifiedPublicResponse(init, 1);
    },
  });
  assert.deepEqual(verified, { status: "cached", mediaUrl });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(signals.length > 0);
  assert.ok(signals.every((signal) => signal.aborted === false));
});

test("persistYouTubeVideo refuses redirects when verifying a cached public video", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-redirect-"));
  try {
    await writeFile(join(directory, "redirect-video.mp4"), "cached");
    const seenInits: RequestInit[] = [];
    const redirectingFetcher: typeof fetch = async (_input, init) => {
      seenInits.push(init ?? {});
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/internal" },
      });
    };
    const result = await persistYouTubeVideo(
      { videoId: "redirect-video", videoUrl: "https://www.youtube.com/watch?v=redirect-video" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: redirectingFetcher,
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_http_302");
    }
    assert.ok(seenInits.length > 0);
    assert.ok(seenInits.every((init) => init.redirect === "manual"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup and persist evictions do not overlap in the cache lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-cache-lock-"));
  try {
    const oldPersistPath = join(directory, "old-persist.mp4");
    await writeFile(oldPersistPath, Buffer.alloc(100, 0x61));
    let resolveDownloadReached!: () => void;
    const downloadReached = new Promise<void>((resolve) => {
      resolveDownloadReached = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let resolveCleanupStarted!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      resolveCleanupStarted = resolve;
    });
    let activeMoves = 0;
    let maxActiveMoves = 0;
    const slowMoveFile = async (fromPath: string, toPath: string): Promise<void> => {
      activeMoves += 1;
      maxActiveMoves = Math.max(maxActiveMoves, activeMoves);
      try {
        if (fromPath.endsWith("old-cleanup.mp4")) {
          resolveCleanupStarted();
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        await rename(fromPath, toPath);
      } finally {
        activeMoves -= 1;
      }
    };
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        resolveDownloadReached();
        await fetchGate;
        return new Response(Buffer.alloc(100, 0x62), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "100" },
        });
      }
      return verifiedPublicResponse(init, 100);
    };

    const persistPromise = persistYouTubeVideo(
      { videoId: "new-video", videoUrl: "https://www.youtube.com/watch?v=new-video" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 150,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/new-video.mp4",
        }),
        fetcher,
        moveFile: slowMoveFile,
      },
    );

    await downloadReached;
    const oldCleanupPath = join(directory, "old-cleanup.mp4");
    await writeFile(oldCleanupPath, Buffer.alloc(100, 0x63));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(oldCleanupPath, oldTime, oldTime);
    const cleanupPromise = cleanupYouTubeVideoCache({
      directory,
      retentionDays: 1,
      now: () => Date.now(),
      moveFile: slowMoveFile,
    });
    await cleanupStarted;
    releaseFetch();

    const [persistResult, cleanupResult] = await Promise.all([persistPromise, cleanupPromise]);
    assert.equal(maxActiveMoves, 1);
    assert.equal(persistResult.status, "cached");
    if (persistResult.status === "cached") {
      assert.deepEqual(persistResult.evictedVideoIds, ["old-persist"]);
    }
    assert.deepEqual(cleanupResult.evictedVideoIds, ["old-cleanup"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo waits for the cache lock before renaming while cleanup commits an eviction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-cache-lock-rename-"));
  let releaseDownload: (() => void) | undefined;
  let releaseCommit: (() => void) | undefined;
  try {
    let downloadReached!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      downloadReached = resolve;
    });
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        downloadReached();
        await downloadGate;
        return new Response(Buffer.alloc(100, 0x62), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "100" },
        });
      }
      return verifiedPublicResponse(init, 100);
    };

    const persistPromise = persistYouTubeVideo(
      { videoId: "incoming-video", videoUrl: "https://www.youtube.com/watch?v=incoming-video" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 1_024,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/incoming-video.mp4",
        }),
        fetcher,
      },
    );

    await downloadStarted;
    const oldPath = join(directory, "old-cleanup-victim.mp4");
    await writeFile(oldPath, Buffer.alloc(100, 0x61));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(oldPath, oldTime, oldTime);
    let commitStartedResolve!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      commitStartedResolve = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const cleanupPromise = cleanupYouTubeVideoCache({
      directory,
      retentionDays: 1,
      now: () => Date.now(),
      commitEviction: async () => {
        commitStartedResolve();
        await commitGate;
      },
    });
    await commitStarted;

    releaseDownload();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const savedBeforeLockRelease = await stat(join(directory, "incoming-video.mp4")).then(
      () => true,
      () => false,
    );
    assert.equal(
      savedBeforeLockRelease,
      false,
      "persistYouTubeVideo renamed the file while cleanup still held the cache lock",
    );

    releaseCommit();
    const [persistResult, cleanupResult] = await Promise.all([persistPromise, cleanupPromise]);
    assert.equal(persistResult.status, "cached");
    assert.deepEqual(cleanupResult.evictedVideoIds, ["old-cleanup-victim"]);
    assert.equal((await stat(join(directory, "incoming-video.mp4"))).size, 100);
  } finally {
    releaseDownload?.();
    releaseCommit?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects a public hostname that resolves to a private address", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-dns-"));
  try {
    await writeFile(join(directory, "dns-video.mp4"), "cached");
    let fetchCalls = 0;
    const result = await persistYouTubeVideo(
      { videoId: "dns-video", videoUrl: "https://www.youtube.com/watch?v=dns-video" },
      {
        directory,
        publicBaseUrl: "https://127.0.0.1.nip.io/videos/",
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: async () => {
          fetchCalls += 1;
          return publicResponse();
        },
      },
    );

    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_host_blocked");
    }
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects a public hostname when DNS resolution fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-dns-error-"));
  try {
    await writeFile(join(directory, "dns-error.mp4"), "cached");
    let fetchCalls = 0;
    const result = await persistYouTubeVideo(
      { videoId: "dns-error", videoUrl: "https://www.youtube.com/watch?v=dns-error" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: async () => {
          throw new Error("DNS lookup failed");
        },
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: async () => {
          fetchCalls += 1;
          return publicResponse();
        },
      },
    );

    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_unavailable");
    }
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo uses the default DNS lookup when lookupHost is omitted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-default-dns-"));
  try {
    await writeFile(join(directory, "default-dns.mp4"), "cached");
    let fetchCalls = 0;
    const result = await persistYouTubeVideo(
      { videoId: "default-dns", videoUrl: "https://www.youtube.com/watch?v=default-dns" },
      {
        directory,
        publicBaseUrl: "https://nonexistent-media-worker-test.invalid/v/",
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: async () => {
          fetchCalls += 1;
          return publicResponse();
        },
      },
    );

    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_unavailable");
    }
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects a hostname resolving to public and private addresses", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-dns-mixed-"));
  try {
    await writeFile(join(directory, "dns-mixed.mp4"), "cached");
    let fetchCalls = 0;
    const result = await persistYouTubeVideo(
      { videoId: "dns-mixed", videoUrl: "https://www.youtube.com/watch?v=dns-mixed" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: async () => {
          fetchCalls += 1;
          return publicResponse();
        },
      },
    );

    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_host_blocked");
    }
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("times out a hanging DNS lookup without blocking later saves or cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-dns-timeout-"));
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    let lookupStarted!: () => void;
    const hangingLookupStarted = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    let publicFetchCalls = 0;
    const firstStartedAt = Date.now();
    const firstPersist = persistYouTubeVideo(
      { videoId: "dns-hang", videoUrl: "https://www.youtube.com/watch?v=dns-hang" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 800,
        minFreeBytes: 0,
        cacheMaxBytes: 1024,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: () => {
          lookupStarted();
          return new Promise(() => undefined);
        },
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/dns-hang.mp4",
        }),
        fetcher: async (input, init) => {
          if (String(input).includes("googlevideo.com")) {
            return new Response(Buffer.alloc(10, 0x61), {
              status: 200,
              headers: { "content-type": "video/mp4", "content-length": "10" },
            });
          }
          publicFetchCalls += 1;
          return verifiedPublicResponse(init, 10);
        },
      },
    );

    await hangingLookupStarted;
    const laterStartedAt = Date.now();
    const [second, cleanup] = await Promise.all([
      persistYouTubeVideo(
        { videoId: "after-hang", videoUrl: "https://www.youtube.com/watch?v=after-hang" },
        {
          directory,
          publicBaseUrl,
          timeoutMs: 2_000,
          minFreeBytes: 0,
          cacheMaxBytes: 1024,
          checkFfmpeg: async () => false,
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: lookupPublicHost,
          mediaResolver: async () => ({
            status: "ok",
            mediaUrl: "https://rr.example.googlevideo.com/after-hang.mp4",
          }),
          fetcher: mediaFetcher("after-hang-bytes"),
        },
      ),
      cleanupYouTubeVideoCache({ directory }),
    ]);
    const laterElapsed = Date.now() - laterStartedAt;
    assert.equal(second.status, "cached");
    assert.deepEqual(cleanup.evictedVideoIds, []);
    assert.ok(laterElapsed < 600, `later save or cleanup waited for hanging lookup: ${laterElapsed}ms`);

    const first = await firstPersist;
    const firstElapsed = Date.now() - firstStartedAt;
    assert.equal(first.status, "fallback");
    if (first.status === "fallback") {
      assert.equal(first.reason, "public_unavailable");
    }
    assert.ok(firstElapsed >= 700, `hanging lookup returned too quickly: ${firstElapsed}ms`);
    assert.ok(firstElapsed < 2_500, `hanging lookup did not time out promptly: ${firstElapsed}ms`);
    assert.equal(publicFetchCalls, 0);
    const entries = await readdir(directory);
    assert.ok(!entries.includes("dns-hang.mp4"), "failed save left the final file behind");
  } finally {
    clearTimeout(keepAlive);
    await rm(directory, { recursive: true, force: true });
  }
});

test("aborts a hanging DNS lookup when the caller signal aborts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-dns-abort-"));
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    await writeFile(join(directory, "dns-abort.mp4"), "cached");
    const controller = new AbortController();
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const startedAt = Date.now();
    const persist = persistYouTubeVideo(
      { videoId: "dns-abort", videoUrl: "https://www.youtube.com/watch?v=dns-abort" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 5_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: () => {
          lookupStarted();
          return new Promise(() => undefined);
        },
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: async () => publicResponse(),
        signal: controller.signal,
      },
    );
    await started;
    controller.abort();
    const result = await persist;
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_unavailable");
    }
    assert.ok(Date.now() - startedAt < 1_000, "caller abort did not cancel the hanging lookup");
  } finally {
    clearTimeout(keepAlive);
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo stores a video when the remaining free space stays above minFreeBytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-disk-space-single-"));
  try {
    const statfs = makeDiskStatfs(directory, 250);
    const result = await persistYouTubeVideo(
      { videoId: "disk-single", videoUrl: "https://www.youtube.com/watch?v=disk-single" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 100,
        cacheMaxBytes: 1024,
        checkFfmpeg: async () => false,
        statfs,
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/disk-single.mp4",
        }),
        fetcher: mediaFetcher("x".repeat(100)),
      },
    );

    assert.equal(result.status, "cached");
    assert.equal((await stat(join(directory, "disk-single.mp4"))).size, 100);
    const remainingFreeBytes = (await statfs()).bavail;
    assert.ok(remainingFreeBytes >= 100, `free disk space dropped below minFreeBytes: ${remainingFreeBytes}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects a concurrent save when free disk space would drop below minFreeBytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-disk-space-"));
  try {
    const statfs = makeDiskStatfs(directory, 250);
    let secondRequestReached!: () => void;
    const secondReached = new Promise<void>((resolve) => {
      secondRequestReached = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("googlevideo.com")) {
        if (url.includes("disk-second")) {
          secondRequestReached();
          await secondGate;
        } else {
          await secondReached;
        }
        return new Response(Buffer.alloc(100, 0x62), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "100" },
        });
      }
      return verifiedPublicResponse(init, 100);
    };
    const persistOptions = {
      directory,
      publicBaseUrl,
      timeoutMs: 2_000,
      minFreeBytes: 100,
      cacheMaxBytes: 1024,
      checkFfmpeg: async () => false,
      statfs,
      lookupHost: lookupPublicHost,
      mediaResolver: async (url: string) => ({
        status: "ok" as const,
        mediaUrl: `https://rr.example.googlevideo.com/${new URL(url).searchParams.get("v")}.mp4`,
      }),
      fetcher,
    };

    const firstPersist = persistYouTubeVideo(
      { videoId: "disk-first", videoUrl: "https://www.youtube.com/watch?v=disk-first" },
      persistOptions,
    );
    const secondPersist = persistYouTubeVideo(
      { videoId: "disk-second", videoUrl: "https://www.youtube.com/watch?v=disk-second" },
      persistOptions,
    );
    await secondReached;
    const first = await firstPersist;
    releaseSecond();
    const second = await secondPersist;

    assert.equal(first.status, "cached");
    assert.equal(second.status, "fallback");
    if (second.status === "fallback") {
      assert.equal(second.reason, "insufficient_disk_space");
    }
    const remainingFreeBytes = (await statfs()).bavail;
    assert.ok(remainingFreeBytes >= 100, `free disk space dropped below minFreeBytes: ${remainingFreeBytes}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("removes the saved file when public verification fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-verify-failure-"));
  try {
    let publicRequests = 0;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        return new Response(Buffer.from("video-bytes"), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "11" },
        });
      }
      publicRequests += 1;
      return new Response(null, { status: 500 });
    };
    const result = await persistYouTubeVideo(
      { videoId: "verify-failure", videoUrl: "https://www.youtube.com/watch?v=verify-failure" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/verify-failure.mp4",
        }),
        fetcher,
      },
    );

    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_http_500");
    }
    assert.ok(publicRequests > 0, "public verification was not attempted");
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo evaluates cache capacity under the lock for concurrent saves", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-concurrent-cache-"));
  try {
    await writeFile(join(directory, "old-video.mp4"), Buffer.alloc(100, 0x61));
    let downloadRequests = 0;
    let releaseDownloads!: () => void;
    const downloadsGate = new Promise<void>((resolve) => {
      releaseDownloads = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        downloadRequests += 1;
        if (downloadRequests === 2) {
          releaseDownloads();
        }
        await downloadsGate;
        return new Response(Buffer.alloc(100, 0x62), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "100" },
        });
      }
      return verifiedPublicResponse(init, 100);
    };
    const persistOptions = {
      directory,
      publicBaseUrl,
      timeoutMs: 2_000,
      minFreeBytes: 0,
      cacheMaxBytes: 150,
      checkFfmpeg: async () => false,
      statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
      lookupHost: lookupPublicHost,
      mediaResolver: async (url: string) => ({
        status: "ok" as const,
        mediaUrl: `https://rr.example.googlevideo.com/${new URL(url).searchParams.get("v")}.mp4`,
      }),
      fetcher,
    };

    const [first, second] = await Promise.all([
      persistYouTubeVideo(
        { videoId: "first-video", videoUrl: "https://www.youtube.com/watch?v=first-video" },
        persistOptions,
      ),
      persistYouTubeVideo(
        { videoId: "second-video", videoUrl: "https://www.youtube.com/watch?v=second-video" },
        persistOptions,
      ),
    ]);

    const results = [first, second];
    assert.equal(results.filter((result) => result.status === "cached").length, 1);
    const evicted = results.find((result) => result.status === "fallback");
    assert.ok(evicted && evicted.status === "fallback");
    if (evicted?.status === "fallback") {
      assert.equal(evicted.reason, "cache_evicted_during_verify");
    }
    const entries = await readdir(directory);
    const savedBytes = await Promise.all(entries
      .filter((name) => name.endsWith(".mp4"))
      .map(async (name) => (await stat(join(directory, name))).size));
    assert.ok(savedBytes.reduce((total, size) => total + size, 0) <= 150);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo does not return cached for a video evicted during public verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-evicted-verify-"));
  try {
    let downloadRequests = 0;
    let releaseDownloads!: () => void;
    const downloadsGate = new Promise<void>((resolve) => {
      releaseDownloads = resolve;
    });
    const verifiedPaths = new Set<string>();
    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => {
      releaseVerification = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("googlevideo.com")) {
        downloadRequests += 1;
        if (downloadRequests === 2) {
          releaseDownloads();
        }
        await downloadsGate;
        return new Response(Buffer.alloc(600, 0x62), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "600" },
        });
      }
      verifiedPaths.add(new URL(url).pathname);
      if (verifiedPaths.size === 2) {
        releaseVerification();
      }
      await verificationGate;
      return verifiedPublicResponse(init, 600);
    };
    const persistOptions = {
      directory,
      publicBaseUrl,
      timeoutMs: 2_000,
      minFreeBytes: 0,
      cacheMaxBytes: 1000,
      checkFfmpeg: async () => false,
      statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
      lookupHost: lookupPublicHost,
      mediaResolver: async (url: string) => ({
        status: "ok" as const,
        mediaUrl: `https://rr.example.googlevideo.com/${new URL(url).searchParams.get("v")}.mp4`,
      }),
      fetcher,
    };
    const videoIds = ["evict-first", "evict-second"];
    const results = await Promise.all(videoIds.map((videoId) => persistYouTubeVideo(
      { videoId, videoUrl: `https://www.youtube.com/watch?v=${videoId}` },
      persistOptions,
    )));

    const cachedCount = results.filter((result) => result.status === "cached").length;
    assert.equal(cachedCount, 1);
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]!;
      if (result.status === "cached") {
        const saved = await stat(join(directory, `${videoIds[i]}.mp4`));
        assert.equal(saved.isFile(), true);
        assert.equal(saved.size, 600);
      } else {
        assert.equal(result.reason, "cache_evicted_during_verify");
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects public responses that fail verification checks", async () => {
  const cases = [
    {
      label: "HEAD content-type is not video/mp4",
      expectedReason: "invalid_public_content_type",
      respond: (init: RequestInit | undefined, total: number): Response => (
        init?.method === "HEAD"
          ? new Response(null, {
              status: 200,
              headers: { "content-type": "text/html", "accept-ranges": "bytes" },
            })
          : publicRangeResponse(total)
      ),
    },
    {
      label: "HEAD accept-ranges is not bytes",
      expectedReason: "public_byte_ranges_unavailable",
      respond: (init: RequestInit | undefined, total: number): Response => (
        init?.method === "HEAD"
          ? new Response(null, {
              status: 200,
              headers: { "content-type": "video/mp4", "accept-ranges": "none" },
            })
          : publicRangeResponse(total)
      ),
    },
    {
      label: "Range GET returns 200 instead of 206",
      expectedReason: "public_range_http_200",
      respond: (init: RequestInit | undefined): Response => (
        init?.method === "HEAD"
          ? publicResponse()
          : new Response(null, {
              status: 200,
              headers: { "content-type": "video/mp4", "accept-ranges": "bytes" },
            })
      ),
    },
    {
      label: "Range GET total size differs from the saved file",
      expectedReason: "public_size_mismatch",
      respond: (init: RequestInit | undefined, total: number): Response => (
        init?.method === "HEAD" ? publicResponse() : publicRangeResponse(total + 1)
      ),
    },
    {
      label: "Range GET content-type is not video/mp4 while HEAD is video/mp4",
      expectedReason: "invalid_public_content_type",
      respond: (init: RequestInit | undefined, total: number): Response => (
        init?.method === "HEAD"
          ? publicResponse()
          : new Response(Buffer.from("x"), {
              status: 206,
              headers: {
                "content-type": "text/html",
                "content-range": `bytes 0-0/${total}`,
              },
            })
      ),
    },
  ];
  for (const testCase of cases) {
    const directory = await mkdtemp(join(tmpdir(), "media-worker-verify-reject-"));
    try {
      await writeFile(join(directory, "verify-reject.mp4"), "test");
      const fetcher: typeof fetch = async (_input, init) => testCase.respond(init, 4);
      const result = await persistYouTubeVideo(
        { videoId: "verify-reject", videoUrl: "https://www.youtube.com/watch?v=verify-reject" },
        {
          directory,
          publicBaseUrl,
          timeoutMs: 2_000,
          minFreeBytes: 0,
          checkFfmpeg: async () => false,
          statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
          lookupHost: lookupPublicHost,
          mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
          fetcher,
        },
      );
      assert.equal(result.status, "fallback", testCase.label);
      if (result.status === "fallback") {
        assert.equal(result.reason, testCase.expectedReason, testCase.label);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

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
        lookupHost: lookupPublicHost,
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
            lookupHost: lookupPublicHost,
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

test("persistYouTubeVideo rejects the file when its size no longer matches the download", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-size-mismatch-"));
  try {
    const result = await persistYouTubeVideo(
      { videoId: "size-mismatch", videoUrl: "https://www.youtube.com/watch?v=size-mismatch" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        checkFfmpeg: async () => true,
        adaptiveMediaResolver: async () => ({
          status: "ok",
          videoUrl: "https://rr.example.googlevideo.com/size-mismatch-video.mp4",
          videoBytes: 20,
          audioUrl: "https://rr.example.googlevideo.com/size-mismatch-audio.mp4",
          audioBytes: 20,
          shortSide: 720,
        }),
        adaptiveMuxer: async ({ outputPath }) => {
          await writeFile(outputPath, Buffer.alloc(30, 0x61));
          return { status: "ok", sizeBytes: 40 };
        },
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({ status: "fallback", reason: "inner_tube_error" }),
        fetcher: async () => {
          throw new Error("download should not be used");
        },
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "incomplete_download");
    }
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo removes the new file when cache eviction fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-evict-fail-"));
  try {
    const oldPath = join(directory, "old-video.mp4");
    await writeFile(oldPath, Buffer.alloc(40, 0x61));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(oldPath, oldTime, oldTime);
    const result = await persistYouTubeVideo(
      { videoId: "new-video", videoUrl: "https://www.youtube.com/watch?v=new-video" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 70,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/new-video.mp4",
        }),
        fetcher: mediaFetcher(Buffer.alloc(40, 0x62).toString()),
        commitEviction: async () => {
          throw new Error("commit failed");
        },
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "cache_eviction_error");
    }
    assert.equal(await stat(join(directory, "new-video.mp4")).catch(() => null), null);
    assert.equal((await stat(oldPath)).size, 40);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo removes the renamed file when verification throws", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-rename-throw-"));
  try {
    const fetcher: typeof fetch = (input) => {
      if (String(input).includes("googlevideo.com")) {
        return Promise.resolve(new Response(Buffer.from("video"), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "5" },
        }));
      }
      throw new Error("verification request failed");
    };
    const result = await persistYouTubeVideo(
      { videoId: "rename-throw", videoUrl: "https://www.youtube.com/watch?v=rename-throw" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 1024,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/rename-throw.mp4",
        }),
        fetcher,
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "download_error");
    }
    const entries = await readdir(directory);
    assert.ok(!entries.includes("rename-throw.mp4"), "failed save left the renamed file behind");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo excludes verifying videos from capacity eviction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-inflight-verify-"));
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    const goodPath = join(directory, "good.mp4");
    await writeFile(goodPath, Buffer.alloc(40, 0x67));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(goodPath, oldTime, oldTime);
    let aVerificationStarted!: () => void;
    const verificationStarted = new Promise<void>((resolve) => {
      aVerificationStarted = resolve;
    });
    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => {
      releaseVerification = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("googlevideo.com")) {
        return new Response(Buffer.alloc(40, 0x61), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "40" },
        });
      }
      if (url.includes("/a.mp4")) {
        aVerificationStarted();
        await verificationGate;
        return new Response(null, { status: 404 });
      }
      return verifiedPublicResponse(init, 40);
    };
    const persistOptions = {
      directory,
      publicBaseUrl,
      timeoutMs: 2_000,
      minFreeBytes: 0,
      cacheMaxBytes: 100,
      checkFfmpeg: async () => false,
      statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
      lookupHost: lookupPublicHost,
      mediaResolver: async (url: string) => ({
        status: "ok" as const,
        mediaUrl: `https://rr.example.googlevideo.com/${new URL(url).searchParams.get("v")}.mp4`,
      }),
      fetcher,
    };

    const persistA = persistYouTubeVideo(
      { videoId: "a", videoUrl: "https://www.youtube.com/watch?v=a" },
      persistOptions,
    );
    await verificationStarted;
    const resultB = await persistYouTubeVideo(
      { videoId: "b", videoUrl: "https://www.youtube.com/watch?v=b" },
      persistOptions,
    );
    assert.equal(resultB.status, "cached");
    if (resultB.status === "cached") {
      assert.deepEqual(resultB.evictedVideoIds, []);
    }
    releaseVerification();
    const resultA = await persistA;
    assert.equal(resultA.status, "fallback");
    if (resultA.status === "fallback") {
      assert.equal(resultA.reason, "public_http_404");
    }
    const entries = await readdir(directory);
    assert.ok(entries.includes("good.mp4"), "existing good video was evicted by the failed save");
    assert.ok(entries.includes("b.mp4"));
    assert.ok(!entries.includes("a.mp4"));
    assert.equal((await stat(goodPath)).size, 40);
  } finally {
    clearTimeout(keepAlive);
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanupYouTubeVideoCache excludes verifying videos from capacity eviction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-cleanup-inflight-verify-"));
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    const goodPath = join(directory, "good.mp4");
    await writeFile(goodPath, Buffer.alloc(40, 0x67));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(goodPath, oldTime, oldTime);
    let aVerificationStarted!: () => void;
    const verificationStarted = new Promise<void>((resolve) => {
      aVerificationStarted = resolve;
    });
    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => {
      releaseVerification = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("googlevideo.com")) {
        return new Response(Buffer.alloc(40, 0x61), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "40" },
        });
      }
      if (url.includes("/a.mp4")) {
        aVerificationStarted();
        await verificationGate;
        return new Response(null, { status: 404 });
      }
      return verifiedPublicResponse(init, 40);
    };
    const persistA = persistYouTubeVideo(
      { videoId: "a", videoUrl: "https://www.youtube.com/watch?v=a" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 60,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/a.mp4",
        }),
        fetcher,
      },
    );
    await verificationStarted;
    const cleanup = await cleanupYouTubeVideoCache({
      directory,
      cacheMaxBytes: 60,
      now: () => Date.now(),
    });
    assert.deepEqual(cleanup.evictedVideoIds, []);
    assert.equal((await stat(goodPath)).size, 40);
    releaseVerification();
    const resultA = await persistA;
    assert.equal(resultA.status, "fallback");
    if (resultA.status === "fallback") {
      assert.equal(resultA.reason, "public_http_404");
    }
    const entries = await readdir(directory);
    assert.ok(entries.includes("good.mp4"), "existing good video was evicted by cleanup");
    assert.ok(!entries.includes("a.mp4"));
  } finally {
    clearTimeout(keepAlive);
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo deletes a failed video before releasing it from in-flight verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-failed-delete-order-"));
  const lockDirectory = await mkdtemp(join(tmpdir(), "media-worker-failed-delete-lock-"));
  try {
    const goodPath = join(directory, "good.mp4");
    await writeFile(goodPath, Buffer.alloc(40, 0x67));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(goodPath, oldTime, oldTime);
    let aVerificationStarted!: () => void;
    const verificationStarted = new Promise<void>((resolve) => {
      aVerificationStarted = resolve;
    });
    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => {
      releaseVerification = resolve;
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("googlevideo.com")) {
        return new Response(Buffer.alloc(40, 0x61), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "40" },
        });
      }
      if (url.includes("/a.mp4")) {
        aVerificationStarted();
        await verificationGate;
        return new Response(null, { status: 404 });
      }
      return verifiedPublicResponse(init, 40);
    };
    const persistA = persistYouTubeVideo(
      { videoId: "a", videoUrl: "https://www.youtube.com/watch?v=a" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 60,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/a.mp4",
        }),
        fetcher,
      },
    );
    await verificationStarted;

    // 別ディレクトリの退避処理でキャッシュロックを握り、cleanup をロック解放待ちの列に並べる。
    await writeFile(join(lockDirectory, "hold.mp4"), Buffer.alloc(10, 0x68));
    let lockAcquired!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    let releaseLock!: () => void;
    const lockRelease = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const holdingCleanup = cleanupYouTubeVideoCache({
      directory: lockDirectory,
      cacheMaxBytes: 0,
      commitEviction: async () => {
        lockAcquired();
        await lockRelease;
      },
    });
    await lockHeld;
    const cleanup = cleanupYouTubeVideoCache({
      directory,
      cacheMaxBytes: 60,
      now: () => Date.now(),
    });

    // 公開確認を失敗させ、失敗した動画の削除がロック取得待ちへ進んでからロックを解放する。
    releaseVerification();
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseLock();

    const [resultA, cleanupResult, holdingResult] = await Promise.all([
      persistA,
      cleanup,
      holdingCleanup,
    ]);
    assert.equal(resultA.status, "fallback");
    if (resultA.status === "fallback") {
      assert.equal(resultA.reason, "public_http_404");
    }
    assert.deepEqual(cleanupResult.evictedVideoIds, []);
    assert.deepEqual(holdingResult.evictedVideoIds, ["hold"]);
    const entries = await readdir(directory);
    assert.ok(
      entries.includes("good.mp4"),
      "existing good video was evicted before the failed video was deleted",
    );
    assert.ok(!entries.includes("a.mp4"));
    assert.equal((await stat(goodPath)).size, 40);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(lockDirectory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo rejects a video larger than cacheMaxBytes without saving it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-exceeds-cache-"));
  try {
    const result = await persistYouTubeVideo(
      { videoId: "too-large", videoUrl: "https://www.youtube.com/watch?v=too-large" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 10,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/too-large.mp4",
        }),
        fetcher: mediaFetcher("0123456789abcdefghij"),
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "video_exceeds_cache_capacity");
      assert.equal(result.googleVideoUrl, "https://rr.example.googlevideo.com/too-large.mp4");
    }
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistYouTubeVideo keeps an over-capacity existing cache when a new save fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-over-capacity-"));
  try {
    const goodPath = join(directory, "good.mp4");
    await writeFile(goodPath, Buffer.alloc(40, 0x67));
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(goodPath, oldTime, oldTime);
    const result = await persistYouTubeVideo(
      { videoId: "fails", videoUrl: "https://www.youtube.com/watch?v=fails" },
      {
        directory,
        publicBaseUrl,
        timeoutMs: 2_000,
        minFreeBytes: 0,
        cacheMaxBytes: 20,
        checkFfmpeg: async () => false,
        statfs: async () => ({ bavail: 1000, bsize: 1000 } as never),
        lookupHost: lookupPublicHost,
        mediaResolver: async () => ({
          status: "ok",
          mediaUrl: "https://rr.example.googlevideo.com/fails.mp4",
        }),
        fetcher: async (input, init) => {
          if (String(input).includes("googlevideo.com")) {
            const body = Buffer.from("new-bytes");
            return new Response(body, {
              status: 200,
              headers: { "content-type": "video/mp4", "content-length": String(body.byteLength) },
            });
          }
          return new Response(null, { status: 404 });
        },
      },
    );
    assert.equal(result.status, "fallback");
    if (result.status === "fallback") {
      assert.equal(result.reason, "public_http_404");
    }
    const entries = await readdir(directory);
    assert.ok(entries.includes("good.mp4"), "existing video was evicted before the new save succeeded");
    assert.ok(!entries.includes("fails.mp4"));
    assert.equal((await stat(goodPath)).size, 40);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanupYouTubeVideoCache restores an uncommitted eviction from its .restore file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-restore-eviction-"));
  try {
    const token = "00000000-0000-0000-0000-000000000000";
    const stagedName = `.restore-${token}-recovered-video`;
    await writeFile(join(directory, stagedName), "restored-bytes");
    const result = await cleanupYouTubeVideoCache({ directory });
    assert.deepEqual(result.evictedVideoIds, []);
    assert.equal((await readFile(join(directory, "recovered-video.mp4"))).toString(), "restored-bytes");
    assert.ok(!(await readdir(directory)).includes(stagedName));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanupYouTubeVideoCache deletes a committed eviction without restoring the video", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-committed-eviction-"));
  try {
    const token = "11111111-1111-1111-1111-111111111111";
    const stagedName = `.restore-${token}-committed-video`;
    const markerName = `.eviction-${token}.committed`;
    await writeFile(join(directory, stagedName), "evicted-bytes");
    await writeFile(join(directory, markerName), "");
    const result = await cleanupYouTubeVideoCache({ directory });
    assert.deepEqual(result.evictedVideoIds, []);
    const entries = await readdir(directory);
    assert.ok(!entries.includes("committed-video.mp4"), "committed eviction was restored");
    assert.ok(!entries.includes(stagedName), "committed .restore file was not deleted");
    assert.ok(!entries.includes(markerName), "committed marker was not deleted");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanupYouTubeVideoCache removes stale .part files older than an hour", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-worker-stale-part-"));
  try {
    const stalePath = join(directory, "stale.mp4.part");
    const activePath = join(directory, "active.mp4.part");
    await writeFile(stalePath, "stale");
    await writeFile(activePath, "active");
    const nowMs = Date.now();
    const staleTime = new Date(nowMs - 60 * 60 * 1000 - 1_000);
    await utimes(stalePath, staleTime, staleTime);
    const result = await cleanupYouTubeVideoCache({ directory, now: () => nowMs });
    assert.deepEqual(result.evictedVideoIds, []);
    const entries = await readdir(directory);
    assert.ok(!entries.includes("stale.mp4.part"));
    assert.ok(entries.includes("active.mp4.part"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
