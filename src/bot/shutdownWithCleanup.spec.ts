import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createShutdownController,
  installShutdownSignalHandlers,
  shutdownWithCleanup,
} from "./shutdownWithCleanup.js";

test("shutdown runs database cleanup and logs both failures when handler shutdown fails", async () => {
  const calls: string[] = [];

  await assert.rejects(
    shutdownWithCleanup({
      shutdownHandlers: async () => { calls.push("handlers"); throw new Error("handlers failed"); },
      closeDatabase: async () => { calls.push("database"); throw new Error("database failed"); },
      warn: (_error, message) => { calls.push(message); },
    }),
    /handlers failed/,
  );

  assert.deepEqual(calls, [
    "handlers",
    "runtime handler shutdown failed",
    "database",
    "database runtime shutdown failed",
  ]);
});

test("shutdown controller releases registered resources once in reverse order", async () => {
  const calls: string[] = [];
  const controller = createShutdownController({ warn: () => undefined });
  controller.register(() => { calls.push("first"); });
  controller.register(() => { calls.push("second"); });

  const first = controller.shutdown();
  const second = controller.shutdown();
  assert.equal(first, second);
  await Promise.all([first, second]);

  assert.equal(controller.isShuttingDown(), true);
  assert.deepEqual(calls, ["second", "first"]);
});

test("shutdown controller releases resources registered after shutdown starts", async () => {
  const calls: string[] = [];
  let finishCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => { finishCleanup = resolve; });
  const controller = createShutdownController({ warn: () => undefined });
  controller.register(async () => {
    calls.push("registered:start");
    await cleanupGate;
    calls.push("registered:end");
  });

  const shutdown = controller.shutdown();
  let lateFinished = false;
  assert.equal(controller.register(async () => {
    calls.push("late:start");
    await Promise.resolve();
    calls.push("late:end");
    lateFinished = true;
  }), false);

  finishCleanup();
  await shutdown;
  assert.equal(lateFinished, true);
  assert.deepEqual(calls, ["registered:start", "late:start", "late:end", "registered:end"]);
});

test("signal handlers start shutdown once even when both signals arrive", async () => {
  const calls: string[] = [];
  const listeners = new Map<string, () => void>();
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
  let finishCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => { finishCleanup = resolve; });
  const controller = createShutdownController({ warn: () => undefined });
  controller.register(async () => {
    calls.push("cleanup:start");
    await cleanupGate;
    calls.push("cleanup:end");
  });

  installShutdownSignalHandlers({
    shutdown: () => controller.shutdown(),
    exit: (code) => {
      calls.push(`exit:${code}`);
      resolveExit();
    },
    log: {
      info: (message) => { calls.push(`info:${message}`); },
      error: (_error, message) => { calls.push(`error:${message}`); },
    },
    registerSignal: (signal, listener) => { listeners.set(signal, listener); },
  });
  assert.deepEqual([...listeners.keys()], ["SIGINT", "SIGTERM"]);

  listeners.get("SIGINT")?.();
  listeners.get("SIGTERM")?.();
  assert.deepEqual(calls, ["info:shutting down", "cleanup:start"]);

  finishCleanup();
  await exited;
  assert.deepEqual(calls, ["info:shutting down", "cleanup:start", "cleanup:end", "exit:0"]);
});
