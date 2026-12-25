import assert from "node:assert/strict";
import type { AppConfig } from "../../core/config.js";
import { deepseekChat } from "./deepseek.js";

function testConfig(): AppConfig {
  return {
    DEEPSEEK_API_KEY: "deepseek-secret",
    DEEPSEEK_API_BASE: "https://deepseek.test/v1",
    DEEPSEEK_MODEL: "deepseek-request-model",
    DEEPSEEK_THINKING_ENABLED: false,
    DEEPSEEK_THINKING_EFFORT: "high",
    AI_TEMPERATURE: 0,
    AI_REQUEST_TIMEOUT_MS: 10_000,
    AI_MAX_RETRIES: 0,
    AI_MAX_RESPONSE_BYTES: 64_000,
  } as AppConfig;
}

const SHORT_TIMEOUT_MS = 20;
const HANG_SAFETY_TIMEOUT_MS = 5_000;

function timeoutOptions(maxRetries: number): {
  maxRetries: number;
  timeoutMs: number;
  retryDelaysMs: number[];
} {
  return {
    maxRetries,
    timeoutMs: SHORT_TIMEOUT_MS,
    retryDelaysMs: [0, 0, 0, 0, 0, 0],
  };
}

function hangOnAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      reject(new Error("signal is missing"));
      return;
    }
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    // AbortSignal.timeout のタイマーは unref されるため、待機中は別のタイマーでプロセスを動かす。
    const safetyTimer = setTimeout(() => {
      reject(new Error("timeout signal did not abort"));
    }, HANG_SAFETY_TIMEOUT_MS);
    signal.addEventListener("abort", () => {
      clearTimeout(safetyTimer);
      reject(signal.reason);
    }, { once: true });
  });
}

function hangingBodyResponse(init?: RequestInit): Response {
  const signal = init?.signal;
  const stream = new ReadableStream({
    start(controller) {
      if (!signal) {
        controller.error(new Error("signal is missing"));
        return;
      }
      if (signal.aborted) {
        controller.error(signal.reason);
        return;
      }
      // AbortSignal.timeout のタイマーは unref されるため、待機中は別のタイマーでプロセスを動かす。
      const safetyTimer = setTimeout(() => {
        controller.error(new Error("timeout signal did not abort"));
      }, HANG_SAFETY_TIMEOUT_MS);
      signal.addEventListener("abort", () => {
        clearTimeout(safetyTimer);
        controller.error(signal.reason);
      }, { once: true });
    },
  });
  return new Response(stream, { status: 200 });
}

async function run(): Promise<void> {
  const originalFetch = globalThis.fetch;
  const requestModels: string[] = [];

  try {
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requestModels.push(body.model);
      return Response.json({
        model: "deepseek-response-model",
        choices: [{ message: { content: "answer" } }],
      });
    }) as typeof fetch;

    const responseModel = await deepseekChat(
      testConfig(),
      [{ role: "user", content: "hello" }],
      { maxRetries: 0 },
    );
    assert.equal(responseModel.model, "deepseek-response-model");

    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requestModels.push(body.model);
      return Response.json({ choices: [{ message: { content: "fallback" } }] });
    }) as typeof fetch;

    const requestedModel = await deepseekChat(
      testConfig(),
      [{ role: "user", content: "hello" }],
      { model: "deepseek-override", maxRetries: 0 },
    );
    assert.equal(requestedModel.model, "deepseek-override");
    assert.deepEqual(requestModels, ["deepseek-request-model", "deepseek-override"]);

    globalThis.fetch = (async () => new Response("reflected-private-prompt", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
    await assert.rejects(
      () => deepseekChat(testConfig(), [{ role: "user", content: "hello" }], { maxRetries: 0 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "DeepSeek returned invalid JSON");
        assert.equal(error.message.includes("reflected-private-prompt"), false);
        return true;
      },
    );

    // 4xx のうち 408/429 以外は、送り直さずに1回で失敗する。
    for (const status of [400, 401, 402]) {
      let attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        return new Response("{}", { status });
      }) as typeof fetch;

      await assert.rejects(
        () => deepseekChat(testConfig(), [{ role: "user", content: "hello" }], {
          maxRetries: 2,
          retryDelaysMs: [0, 0, 0],
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, `DeepSeek HTTP ${status}`);
          return true;
        },
      );
      assert.equal(attempts, 1);
    }

    // 408・429・5xx は設定した回数まで送り直し、回復すれば成功する。
    for (const status of [408, 429, 500]) {
      let attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        if (attempts < 3) return new Response("{}", { status });
        return Response.json({ choices: [{ message: { content: "recovered" } }] });
      }) as typeof fetch;

      const recovered = await deepseekChat(testConfig(), [{ role: "user", content: "hello" }], {
        maxRetries: 2,
        retryDelaysMs: [0, 0, 0],
      });
      assert.equal(recovered.content, "recovered");
      assert.equal(attempts, 3);
    }

    // 429・5xx は失敗が続くと、設定した回数（初回＋再送2回）で打ち切る。
    for (const status of [429, 500]) {
      let attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        return new Response("{}", { status });
      }) as typeof fetch;

      await assert.rejects(
        () => deepseekChat(testConfig(), [{ role: "user", content: "hello" }], {
          maxRetries: 2,
          retryDelaysMs: [0, 0, 0],
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, `DeepSeek HTTP ${status}`);
          return true;
        },
      );
      assert.equal(attempts, 3);
    }

    // 制限時間切れは、ヘッダー待ちでも本文の受信中でも、初回と送り直し1回の合計2回で打ち切る。
    for (const mode of ["headers", "body"] as const) {
      let attempts = 0;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        if (mode === "headers") {
          return hangOnAbort(init);
        }
        return hangingBodyResponse(init);
      }) as typeof fetch;

      await assert.rejects(
        () => deepseekChat(testConfig(), [{ role: "user", content: "hello" }], timeoutOptions(5)),
        (error: unknown) => {
          assert.ok(error instanceof DOMException);
          assert.equal(error.name, "TimeoutError");
          return true;
        },
      );
      assert.equal(attempts, 2);
    }

    // 制限時間切れのあとに成功すれば、1回だけ送り直して回復する。
    {
      let attempts = 0;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        if (attempts === 1) {
          return hangOnAbort(init);
        }
        return Response.json({ choices: [{ message: { content: "recovered" } }] });
      }) as typeof fetch;

      const recovered = await deepseekChat(
        testConfig(),
        [{ role: "user", content: "hello" }],
        timeoutOptions(5),
      );
      assert.equal(recovered.content, "recovered");
      assert.equal(attempts, 2);
    }

    // maxRetries が 0 なら送り直さず、1 なら2回で打ち切る。
    for (const maxRetries of [0, 1]) {
      let attempts = 0;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        return hangOnAbort(init);
      }) as typeof fetch;

      await assert.rejects(
        () => deepseekChat(
          testConfig(),
          [{ role: "user", content: "hello" }],
          timeoutOptions(maxRetries),
        ),
        (error: unknown) => {
          assert.ok(error instanceof DOMException);
          assert.equal(error.name, "TimeoutError");
          return true;
        },
      );
      assert.equal(attempts, maxRetries === 0 ? 1 : 2);
    }

    // 時間切れと 5xx が混ざっても、合計の試行回数は maxRetries + 1 を超えない。
    {
      let attempts = 0;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        if (attempts === 1) {
          return hangOnAbort(init);
        }
        return new Response("{}", { status: 500 });
      }) as typeof fetch;

      await assert.rejects(
        () => deepseekChat(testConfig(), [{ role: "user", content: "hello" }], timeoutOptions(2)),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, "DeepSeek HTTP 500");
          return true;
        },
      );
      assert.equal(attempts, 3);
    }

    // 5xx のあとに時間切れが2回続いたら、maxRetries が残っていても打ち切る。
    {
      let attempts = 0;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("{}", { status: 500 });
        }
        if (attempts === 2 || attempts === 3) {
          return hangOnAbort(init);
        }
        return Response.json({ choices: [{ message: { content: "late" } }] });
      }) as typeof fetch;

      await assert.rejects(
        () => deepseekChat(testConfig(), [{ role: "user", content: "hello" }], timeoutOptions(5)),
        (error: unknown) => {
          assert.ok(error instanceof DOMException);
          assert.equal(error.name, "TimeoutError");
          return true;
        },
      );
      assert.equal(attempts, 3);
    }

    // 壊れた JSON と通信エラーは、今までどおり送り直す。
    {
      let attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        if (attempts === 1) return new Response("not json", { status: 200 });
        if (attempts === 2) throw new TypeError("fetch failed");
        return Response.json({ choices: [{ message: { content: "recovered" } }] });
      }) as typeof fetch;

      const recovered = await deepseekChat(testConfig(), [{ role: "user", content: "hello" }], {
        maxRetries: 2,
        retryDelaysMs: [0, 0, 0],
      });
      assert.equal(recovered.content, "recovered");
      assert.equal(attempts, 3);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

void run()
  .then(() => console.log("deepseek.spec.ts: all assertions passed"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
