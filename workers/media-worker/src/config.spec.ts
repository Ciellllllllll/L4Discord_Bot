import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHealthcheckUrls,
  DEFAULT_WORKER_ADDR,
  isNonLoopbackAllowed,
  parseAllowedPublicOrigins,
  parseBindAddress,
  readMediaWorkerConfig,
  validateBindAddress,
} from "./config.js";
import { runHealthcheck } from "./healthcheck.js";

test("defaults to loopback on port 8788", () => {
  const config = readMediaWorkerConfig({});
  assert.deepEqual(config.bind, { host: "127.0.0.1", port: 8788 });
  assert.equal(config.videoDir, "/data/adhd-videos");
  assert.equal(config.allowedPublicOrigins, undefined);
});

test("parses MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS and treats empty as unrestricted", () => {
  assert.equal(parseAllowedPublicOrigins(undefined), undefined);
  assert.equal(parseAllowedPublicOrigins(""), undefined);
  assert.equal(parseAllowedPublicOrigins("   "), undefined);
  const allowed = parseAllowedPublicOrigins("https://media.example, https://cdn.example:8443");
  assert.deepEqual([...(allowed ?? [])], ["https://media.example", "https://cdn.example:8443"]);
  const config = readMediaWorkerConfig({
    MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS: "https://media.example",
  });
  assert.deepEqual([...(config.allowedPublicOrigins ?? [])], ["https://media.example"]);
});

test("rejects invalid MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entries at startup", () => {
  const invalidValues = [
    "not-a-url",
    "https://",
    "ftp://media.example",
    "https://media.example/path",
    "https://user:pass@media.example",
    "https://user@media.example.com",
    "https://:pass@media.example.com",
    "https://media.example?query",
    "https://media.example#hash",
    "https://127.0.0.1",
    "https://localhost",
    "https://sub.localhost",
    "https://localhost.localdomain",
    "https://media.internal",
    "https://nas.home.arpa",
    "https://media.lan",
    "https://x.test",
    "https://*.example.com",
    "https://media.example.com.",
  ];
  const invalidOriginPattern = /MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entry #\d+ is invalid/;
  for (const value of invalidValues) {
    assert.throws(() => parseAllowedPublicOrigins(value), invalidOriginPattern, value);
    assert.throws(
      () => readMediaWorkerConfig({ MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS: value }),
      invalidOriginPattern,
      value,
    );
  }
  assert.throws(
    () => parseAllowedPublicOrigins("https://media.example, not-a-url"),
    /MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entry #2 is invalid/,
  );
});

test("does not include the raw value in invalid MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS errors", () => {
  const value = "https://u:secret@media.example.com";
  const invalidOriginPattern = /MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entry #1 is invalid/;
  assert.throws(
    () => parseAllowedPublicOrigins(value),
    (error: unknown) => error instanceof Error
      && invalidOriginPattern.test(error.message)
      && !error.message.includes("secret"),
  );
  assert.throws(
    () => readMediaWorkerConfig({ MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS: value }),
    (error: unknown) => error instanceof Error
      && invalidOriginPattern.test(error.message)
      && !error.message.includes("secret"),
  );
});

test("rejects empty MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entries at startup", () => {
  const invalidValues = [
    ",",
    " , ",
    "https://media.example,",
    ",https://media.example",
  ];
  for (const value of invalidValues) {
    assert.throws(
      () => parseAllowedPublicOrigins(value),
      /MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entry #\d+ is invalid/,
      value,
    );
    assert.throws(
      () => readMediaWorkerConfig({ MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS: value }),
      /MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS entry #\d+ is invalid/,
      value,
    );
  }
});

test("rejects non-loopback binds unless explicitly allowed", () => {
  assert.throws(() => validateBindAddress("0.0.0.0:8788", false), /loopback only/);
  assert.throws(() => validateBindAddress("192.168.1.10:8788", false), /loopback only/);
  assert.throws(() => validateBindAddress(":8788", false), /loopback only/);
  assert.deepEqual(validateBindAddress("localhost:8788", false), { host: "localhost", port: 8788 });
  assert.deepEqual(validateBindAddress("[::1]:8788", false), { host: "::1", port: 8788 });
  assert.deepEqual(validateBindAddress("0.0.0.0:8788", true), { host: "0.0.0.0", port: 8788 });
});

test("validates the port range", () => {
  assert.throws(() => parseBindAddress("127.0.0.1:0"), /invalid port/);
  assert.throws(() => parseBindAddress("127.0.0.1:65536"), /invalid port/);
  assert.throws(() => parseBindAddress("127.0.0.1:abc"), /invalid port/);
  assert.throws(() => parseBindAddress("127.0.0.1"), /must include a port/);
  assert.equal(parseBindAddress("127.0.0.1:65535").port, 65535);
});

test("reads the allow-non-loopback flag", () => {
  assert.equal(isNonLoopbackAllowed("1"), true);
  assert.equal(isNonLoopbackAllowed("true"), true);
  assert.equal(isNonLoopbackAllowed(" TRUE "), true);
  assert.equal(isNonLoopbackAllowed("0"), false);
  assert.equal(isNonLoopbackAllowed(undefined), false);
});

test("builds the healthcheck URLs on loopback for wildcard binds and keeps specific hosts", () => {
  assert.deepEqual(buildHealthcheckUrls(DEFAULT_WORKER_ADDR), ["http://127.0.0.1:8788/health"]);
  assert.deepEqual(buildHealthcheckUrls("0.0.0.0:9999"), ["http://127.0.0.1:9999/health"]);
  assert.deepEqual(buildHealthcheckUrls("[::1]:8788"), ["http://[::1]:8788/health"]);
  assert.deepEqual(buildHealthcheckUrls("[::]:8788"), [
    "http://[::1]:8788/health",
    "http://127.0.0.1:8788/health",
  ]);
  assert.deepEqual(buildHealthcheckUrls("[0:0:0:0:0:0:0:0]:8788"), [
    "http://[::1]:8788/health",
    "http://127.0.0.1:8788/health",
  ]);
  assert.deepEqual(buildHealthcheckUrls("192.168.1.5:8788"), ["http://192.168.1.5:8788/health"]);
});

test("runHealthcheck falls back to the second URL when the first fails", async () => {
  const requestedUrls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.startsWith("http://[::1]:")) {
      throw new Error("connection refused");
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const exitCode = await runHealthcheck(
    { MEDIA_WORKER_ADDR: "[::]:8788" },
    { fetchImpl, timeoutMs: 1_000 },
  );

  assert.equal(exitCode, 0);
  assert.deepEqual(requestedUrls, [
    "http://[::1]:8788/health",
    "http://127.0.0.1:8788/health",
  ]);
});

test("runHealthcheck fails for HTTP 500 and for a 200 response with ok false", async () => {
  const cases: Array<{ label: string; fetchImpl: typeof fetch }> = [
    {
      label: "HTTP 500",
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    },
    {
      label: "HTTP 200 with ok false",
      fetchImpl: async () => new Response(JSON.stringify({ ok: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    },
  ];
  for (const testCase of cases) {
    const exitCode = await runHealthcheck(
      { MEDIA_WORKER_ADDR: "127.0.0.1:8788" },
      { fetchImpl: testCase.fetchImpl, timeoutMs: 500 },
    );
    assert.equal(exitCode, 1, testCase.label);
  }
});

test("runHealthcheck bounds the total time across multiple candidates", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  let requestCount = 0;
  const fetchImpl: typeof fetch = (_input, init) => {
    requestCount += 1;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("missing AbortSignal"));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    const startedAt = Date.now();
    const exitCode = await runHealthcheck(
      { MEDIA_WORKER_ADDR: "[::]:8788" },
      { fetchImpl, timeoutMs: 200 },
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(exitCode, 1);
    assert.equal(requestCount, 2);
    assert.ok(elapsed < 320, `healthcheck candidates took too long: ${elapsed}ms`);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("runHealthcheck switches candidates after the first candidate's time slice", async () => {
  const keepAlive = setTimeout(() => undefined, 5_000);
  const requestedUrls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.startsWith("http://[::1]:")) {
      const signal = init?.signal;
      if (!signal) {
        throw new Error("missing AbortSignal");
      }
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const startedAt = Date.now();
    const exitCode = await runHealthcheck(
      { MEDIA_WORKER_ADDR: "[::]:8788" },
      { fetchImpl, timeoutMs: 200 },
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(exitCode, 0);
    assert.deepEqual(requestedUrls, [
      "http://[::1]:8788/health",
      "http://127.0.0.1:8788/health",
    ]);
    assert.ok(elapsed >= 60, `healthcheck switched before the first time slice: ${elapsed}ms`);
    assert.ok(elapsed < 320, `healthcheck did not switch at the first time slice: ${elapsed}ms`);
  } finally {
    clearTimeout(keepAlive);
  }
});
