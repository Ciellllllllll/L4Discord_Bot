import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { loadConfig } from "../../core/config.js";
import type { AppConfig } from "../../core/config.js";
import {
  JAPANESE_WORKER_RESTART_DELAY_MS,
  JAPANESE_WORKER_RESTART_MAX_ATTEMPTS,
  JAPANESE_WORKER_RESTART_RESET_AFTER_HEALTHY_MS,
  startJapaneseWorkerIfEnabled,
} from "./japaneseWorkerProcess.js";
import type { JapaneseWorkerProcessOptions } from "./japaneseWorkerProcess.js";

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DISCORD_TOKEN: "token",
    DISCORD_CLIENT_ID: "client",
    GUILD_ID: "guild",
    OWNER_ID: "owner",
    ADMIN_ROLE_ID: "admin",
    BOT_PROFILE: "production",
    DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/l4discord_test",
    ...overrides,
  };
}

type LogEntry = {
  level: "debug" | "info" | "warn" | "error";
  obj: Record<string, unknown>;
  message: string;
};

function createLog() {
  const entries: LogEntry[] = [];
  const record = (level: LogEntry["level"]) => (obj: Record<string, unknown>, message: string) => {
    entries.push({ level, obj, message });
  };
  return {
    entries,
    log: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
  };
}

function workerConfig(): AppConfig {
  return {
    JAPANESE_WORKER_ENABLED: true,
    JAPANESE_WORKER_URL: "http://127.0.0.1:8787",
    JAPANESE_WORKER_TIMEOUT_MS: 100,
  } as AppConfig;
}

function healthResponse(ok: boolean): Response {
  return new Response(JSON.stringify({ ok }), { status: ok ? 200 : 503 });
}

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) {
      return false;
    }
    this.signalCode = signal;
    this.emit("exit", null, signal);
    return true;
  }

  exit(code = 0): void {
    if (this.exitCode !== null || this.signalCode !== null) {
      return;
    }
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

function asChildProcess(child: FakeChild): ChildProcessWithoutNullStreams {
  return child as unknown as ChildProcessWithoutNullStreams;
}

function createScheduler() {
  type Entry = { callback: () => void; delayMs: number };
  const entries = new Map<NodeJS.Timeout, Entry>();
  const delays: number[] = [];
  let nextId = 1;

  return {
    delays,
    setTimeout(callback: () => void, delayMs: number): NodeJS.Timeout {
      const timer = { id: nextId } as unknown as NodeJS.Timeout;
      nextId += 1;
      entries.set(timer, { callback, delayMs });
      delays.push(delayMs);
      return timer;
    },
    clearTimeout(timer: NodeJS.Timeout): void {
      entries.delete(timer);
    },
    runNext(): boolean {
      const next = entries.entries().next();
      if (next.done) {
        return false;
      }
      const [timer, entry] = next.value;
      entries.delete(timer);
      entry.callback();
      return true;
    },
    pendingCount(): number {
      return entries.size;
    },
  };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) {
      return;
    }
    await flushAsync();
  }
  assert.fail("timed out waiting for test condition");
}

async function withFetch<T>(fetchImpl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function startManagedWorker(options: {
  spawnProcess: NonNullable<JapaneseWorkerProcessOptions["spawnProcess"]>;
}) {
  const logState = createLog();
  const scheduler = createScheduler();
  let nowMs = 1_000_000;
  const controller = await startJapaneseWorkerIfEnabled(workerConfig(), logState.log, {
    spawnProcess: options.spawnProcess,
    now: () => nowMs,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
  });
  return {
    controller,
    logState,
    scheduler,
    advanceNow(deltaMs: number): void {
      nowMs += deltaMs;
    },
  };
}

test("worker alias enables the Japanese worker only when the main setting is empty", () => {
  const aliasConfig = loadConfig(baseEnv({ JAPANESE_WORKER_ENABLED: "", WORKER_ENABLED: "on" }));
  assert.equal(aliasConfig.JAPANESE_WORKER_ENABLED, true);
});

test("disabled worker and already healthy external worker are not managed", async () => {
  const disabled = await startJapaneseWorkerIfEnabled(
    { JAPANESE_WORKER_ENABLED: false } as AppConfig,
    createLog().log,
  );
  assert.equal(disabled.started, false);
  await disabled.stop();

  await withFetch(async () => healthResponse(true), async () => {
    const existing = await startJapaneseWorkerIfEnabled(
      workerConfig(),
      createLog().log,
    );
    assert.equal(existing.started, false);
    await existing.stop();
  });
});

test("worker startup failure rejects when the process exits before becoming healthy", async () => {
  const spawnProcess = () => {
    const child = new FakeChild();
    child.exit(1);
    return asChildProcess(child);
  };

  await withFetch(async () => healthResponse(false), async () => {
    await assert.rejects(
      () => startJapaneseWorkerIfEnabled(workerConfig(), createLog().log, { spawnProcess }),
      /exited before becoming healthy/,
    );
  });
});

test("unexpected worker exit restarts after the fixed delay and stop cancels the pending restart", async () => {
  let endpointReady = false;
  let spawnCount = 0;
  const children: FakeChild[] = [];
  const spawnProcess = () => {
    spawnCount += 1;
    const child = new FakeChild();
    children.push(child);
    endpointReady = true;
    return asChildProcess(child);
  };
  const fetchImpl: typeof fetch = async () => healthResponse(endpointReady);

  await withFetch(fetchImpl, async () => {
    const { controller, scheduler, logState } = await startManagedWorker({ spawnProcess });
    assert.equal(controller.started, true);
    assert.equal(spawnCount, 1);

    endpointReady = false;
    children[0]!.exit(1);
    assert.equal(scheduler.pendingCount(), 1);
    assert.deepEqual(scheduler.delays, [JAPANESE_WORKER_RESTART_DELAY_MS]);

    assert.equal(scheduler.runNext(), true);
    await waitUntil(() =>
      logState.entries.filter((entry) => entry.message === "japanese worker restarted").length === 1
    );
    assert.equal(spawnCount, 2);

    endpointReady = false;
    children[1]!.exit(1);
    assert.deepEqual(scheduler.delays, [
      JAPANESE_WORKER_RESTART_DELAY_MS,
      JAPANESE_WORKER_RESTART_DELAY_MS,
    ]);

    await controller.stop();
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(scheduler.runNext(), false);
    await flushAsync();
    assert.equal(spawnCount, 2);
  });
});

test("stop terminates a running worker without scheduling a restart", async () => {
  let endpointReady = false;
  let spawnCount = 0;
  const children: FakeChild[] = [];
  const spawnProcess = () => {
    spawnCount += 1;
    const child = new FakeChild();
    children.push(child);
    endpointReady = true;
    return asChildProcess(child);
  };
  const fetchImpl: typeof fetch = async () => healthResponse(endpointReady);

  await withFetch(fetchImpl, async () => {
    const { controller, scheduler } = await startManagedWorker({ spawnProcess });
    await controller.stop();

    assert.equal(children[0]!.signalCode, "SIGTERM");
    assert.equal(scheduler.pendingCount(), 0);
    await flushAsync();
    assert.equal(spawnCount, 1);
  });
});

test("automatic restarts stop after reaching the attempt limit and log an error", async () => {
  let endpointReady = false;
  let spawnCount = 0;
  const children: FakeChild[] = [];
  const spawnProcess = () => {
    spawnCount += 1;
    const child = new FakeChild();
    children.push(child);
    if (spawnCount === 1) {
      endpointReady = true;
    } else {
      endpointReady = false;
      queueMicrotask(() => child.exit(1));
    }
    return asChildProcess(child);
  };
  const fetchImpl: typeof fetch = async () => healthResponse(endpointReady);

  await withFetch(fetchImpl, async () => {
    const { controller, scheduler, logState } = await startManagedWorker({ spawnProcess });
    assert.equal(spawnCount, 1);

    children[0]!.exit(1);
    assert.equal(scheduler.pendingCount(), 1);

    let runs = 0;
    while (scheduler.pendingCount() > 0 && runs <= JAPANESE_WORKER_RESTART_MAX_ATTEMPTS + 2) {
      assert.equal(scheduler.runNext(), true);
      await waitUntil(() =>
        scheduler.pendingCount() > 0 ||
        logState.entries.some(
          (entry) => entry.level === "error" && entry.message.includes("restart limit reached"),
        )
      );
      runs += 1;
    }

    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(runs, JAPANESE_WORKER_RESTART_MAX_ATTEMPTS);
    assert.equal(spawnCount, 1 + JAPANESE_WORKER_RESTART_MAX_ATTEMPTS);
    assert.equal(
      logState.entries.some(
        (entry) => entry.level === "error" && entry.message.includes("restart limit reached"),
      ),
      true,
    );
    await controller.stop();
  });
});

test("restart attempt count resets after the worker stays healthy for the reset interval", async () => {
  let endpointReady = false;
  let spawnCount = 0;
  const children: FakeChild[] = [];
  const spawnProcess = () => {
    spawnCount += 1;
    const child = new FakeChild();
    children.push(child);
    endpointReady = true;
    return asChildProcess(child);
  };
  const fetchImpl: typeof fetch = async () => healthResponse(endpointReady);

  await withFetch(fetchImpl, async () => {
    const { controller, scheduler, logState, advanceNow } = await startManagedWorker({
      spawnProcess,
    });

    children[0]!.exit(1);
    assert.equal(scheduler.runNext(), true);
    await waitUntil(() =>
      logState.entries.filter((entry) => entry.message === "japanese worker restarted").length === 1
    );

    children[1]!.exit(1);
    assert.equal(scheduler.runNext(), true);
    await waitUntil(() =>
      logState.entries.filter((entry) => entry.message === "japanese worker restarted").length === 2
    );

    advanceNow(JAPANESE_WORKER_RESTART_RESET_AFTER_HEALTHY_MS);
    children[2]!.exit(1);

    const attempts = logState.entries
      .filter((entry) => entry.message === "scheduling japanese worker restart")
      .map((entry) => entry.obj.attempt);
    assert.deepEqual(attempts, [1, 2, 1]);
    assert.equal(spawnCount, 3);

    await controller.stop();
    assert.equal(scheduler.pendingCount(), 0);
  });
});
