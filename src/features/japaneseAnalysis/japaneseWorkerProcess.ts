import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { AppConfig } from "../../core/config.js";

type WorkerProcessLog = {
  debug?: (obj: Record<string, unknown>, message: string) => void;
  info: (obj: Record<string, unknown>, message: string) => void;
  warn: (obj: Record<string, unknown>, message: string) => void;
  error: (obj: Record<string, unknown>, message: string) => void;
};

export type JapaneseWorkerController = {
  started: boolean;
  stop: () => Promise<void>;
};

type WorkerSpawnOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: boolean;
};

type SpawnWorkerProcess = (
  command: string,
  args: string[],
  options: WorkerSpawnOptions,
) => ChildProcessWithoutNullStreams;

export type JapaneseWorkerProcessOptions = {
  spawnProcess?: SpawnWorkerProcess;
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  clearTimeout?: (timer: NodeJS.Timeout) => void;
};

type WorkerProcess = {
  child: ChildProcessWithoutNullStreams;
  hasExited: boolean;
  spawnError?: unknown;
  onExit?: () => void;
};

const WORKER_HEALTH_CHECK_TIMEOUT_CAP_MS = 2_000;
const WORKER_STARTUP_POLL_MAX_ATTEMPTS = 120;
const WORKER_STARTUP_POLL_INTERVAL_MS = 500;
const WORKER_STOP_FORCE_KILL_DELAY_MS = 5_000;

export const JAPANESE_WORKER_RESTART_DELAY_MS = 5_000;
export const JAPANESE_WORKER_RESTART_MAX_ATTEMPTS = 5;
export const JAPANESE_WORKER_RESTART_RESET_AFTER_HEALTHY_MS = 60_000;

function findRepoRoot(fromFile: string): string {
  let dir = dirname(fromFile);
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return dirname(fromFile);
    dir = parent;
  }
}

function resolveWorkerAddr(workerUrl: string): string {
  const url = new URL(workerUrl);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.hostname}:${port}`;
}

async function isWorkerHealthy(workerUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(new URL("/health", workerUrl), {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const body = await response.json() as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  }
}

function resolveWorkerCommand(repoRoot: string): {
  command: string;
  args: string[];
  cwd: string;
} {
  const workerDir = join(repoRoot, "workers", "japanese-worker");
  const windowsBinary = join(workerDir, "japanese-worker.exe");
  if (process.platform === "win32" && existsSync(windowsBinary)) {
    return { command: windowsBinary, args: [], cwd: workerDir };
  }

  const unixBinary = join(workerDir, "japanese-worker");
  if (process.platform !== "win32" && existsSync(unixBinary)) {
    return { command: unixBinary, args: [], cwd: workerDir };
  }

  return { command: "go", args: ["run", "."], cwd: workerDir };
}

function stopWorkerProcess(processState: WorkerProcess): Promise<void> {
  const child = processState.child;
  return new Promise((resolve) => {
    if (
      processState.hasExited ||
      processState.spawnError ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      resolve();
      return;
    }

    const done = () => {
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, WORKER_STOP_FORCE_KILL_DELAY_MS);

    child.once("exit", done);
    if (!child.kill("SIGTERM")) {
      done();
    }
  });
}

function assertWorkerRunning(processState: WorkerProcess): void {
  if (processState.spawnError) {
    throw new Error("Japanese worker failed to start", { cause: processState.spawnError });
  }
  if (
    processState.hasExited ||
    processState.child.exitCode !== null ||
    processState.child.signalCode !== null
  ) {
    const { exitCode, signalCode } = processState.child;
    throw new Error(
      `Japanese worker exited before becoming healthy (code=${exitCode}, signal=${signalCode})`,
    );
  }
}

async function waitForWorkerHealthy(
  processState: WorkerProcess,
  workerUrl: string,
  healthTimeoutMs: number,
): Promise<void> {
  for (let attempt = 0; attempt < WORKER_STARTUP_POLL_MAX_ATTEMPTS; attempt += 1) {
    assertWorkerRunning(processState);
    const healthy = await isWorkerHealthy(workerUrl, healthTimeoutMs);
    assertWorkerRunning(processState);
    if (healthy) {
      return;
    }
    await delay(WORKER_STARTUP_POLL_INTERVAL_MS);
  }
  throw new Error("Japanese worker did not become healthy within startup timeout");
}

export async function startJapaneseWorkerIfEnabled(
  config: AppConfig,
  log: WorkerProcessLog,
  options: JapaneseWorkerProcessOptions = {},
): Promise<JapaneseWorkerController> {
  if (!config.JAPANESE_WORKER_ENABLED) {
    return { started: false, stop: async () => undefined };
  }

  const healthTimeoutMs = Math.min(
    config.JAPANESE_WORKER_TIMEOUT_MS,
    WORKER_HEALTH_CHECK_TIMEOUT_CAP_MS,
  );
  if (await isWorkerHealthy(config.JAPANESE_WORKER_URL, healthTimeoutMs)) {
    log.debug?.(
      { workerUrl: config.JAPANESE_WORKER_URL },
      "japanese worker already healthy; bot will not manage external worker process",
    );
    return { started: false, stop: async () => undefined };
  }

  const repoRoot = findRepoRoot(fileURLToPath(import.meta.url));
  const { command, args, cwd } = resolveWorkerCommand(repoRoot);
  const workerAddr = resolveWorkerAddr(config.JAPANESE_WORKER_URL);
  const env = {
    ...process.env,
    JAPANESE_WORKER_ADDR: workerAddr,
  };
  const spawnProcess: SpawnWorkerProcess = options.spawnProcess ?? spawn;
  const now = options.now ?? Date.now;
  const scheduleTimeout = options.setTimeout ?? setTimeout;
  const cancelTimeout = options.clearTimeout ?? clearTimeout;

  function spawnWorkerProcess(): WorkerProcess {
    log.debug?.({ command, args, cwd, workerAddr }, "starting japanese worker process");
    const child = spawnProcess(command, args, {
      cwd: isAbsolute(cwd) ? cwd : join(repoRoot, cwd),
      env,
      windowsHide: true,
    });
    const processState: WorkerProcess = { child, hasExited: false };
    child.stdout.on("data", (chunk: Buffer) => {
      log.info({ line: chunk.toString("utf8").trimEnd() }, "japanese worker stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      log.warn({ line: chunk.toString("utf8").trimEnd() }, "japanese worker stderr");
    });
    child.on("error", (err) => {
      processState.spawnError = err;
      log.error({ err }, "japanese worker process error");
    });
    child.on("exit", (code, signal) => {
      processState.hasExited = true;
      log.warn({ code, signal }, "japanese worker process exited");
      processState.onExit?.();
    });
    return processState;
  }

  let stopped = false;
  let managedProcess: WorkerProcess | null = null;
  let restartTimer: NodeJS.Timeout | undefined;
  let restartAttempts = 0;
  let healthySinceMs: number | null = null;

  function scheduleRestart(reason: string): void {
    if (stopped) {
      return;
    }
    if (restartAttempts >= JAPANESE_WORKER_RESTART_MAX_ATTEMPTS) {
      log.error(
        {
          restartAttempts,
          maxAttempts: JAPANESE_WORKER_RESTART_MAX_ATTEMPTS,
          workerUrl: config.JAPANESE_WORKER_URL,
        },
        "japanese worker restart limit reached; stopping automatic restarts",
      );
      return;
    }
    restartAttempts += 1;
    log.warn(
      {
        reason,
        attempt: restartAttempts,
        maxAttempts: JAPANESE_WORKER_RESTART_MAX_ATTEMPTS,
        delayMs: JAPANESE_WORKER_RESTART_DELAY_MS,
      },
      "scheduling japanese worker restart",
    );
    restartTimer = scheduleTimeout(() => {
      restartTimer = undefined;
      void restartManagedWorker();
    }, JAPANESE_WORKER_RESTART_DELAY_MS);
  }

  function handleManagedProcessExit(processState: WorkerProcess): void {
    if (stopped || managedProcess !== processState) {
      return;
    }
    if (
      healthySinceMs !== null &&
      now() - healthySinceMs >= JAPANESE_WORKER_RESTART_RESET_AFTER_HEALTHY_MS
    ) {
      restartAttempts = 0;
    }
    healthySinceMs = null;
    managedProcess = null;
    scheduleRestart("worker process exited");
  }

  function activateManagedProcess(processState: WorkerProcess): void {
    healthySinceMs = now();
    managedProcess = processState;
    processState.onExit = () => handleManagedProcessExit(processState);
  }

  async function restartManagedWorker(): Promise<void> {
    if (stopped) {
      return;
    }

    let processState: WorkerProcess;
    try {
      processState = spawnWorkerProcess();
    } catch (error) {
      log.error(
        {
          err: error,
          attempt: restartAttempts,
          maxAttempts: JAPANESE_WORKER_RESTART_MAX_ATTEMPTS,
        },
        "japanese worker restart failed",
      );
      scheduleRestart("spawn failed");
      return;
    }
    managedProcess = processState;

    try {
      await waitForWorkerHealthy(processState, config.JAPANESE_WORKER_URL, healthTimeoutMs);
    } catch (error) {
      if (managedProcess === processState) {
        managedProcess = null;
      }
      await stopWorkerProcess(processState);
      if (!stopped) {
        log.error(
          {
            err: error,
            attempt: restartAttempts,
            maxAttempts: JAPANESE_WORKER_RESTART_MAX_ATTEMPTS,
          },
          "japanese worker restart failed",
        );
        scheduleRestart("startup failed");
      }
      return;
    }

    if (stopped) {
      if (managedProcess === processState) {
        managedProcess = null;
      }
      await stopWorkerProcess(processState);
      return;
    }

    activateManagedProcess(processState);
    log.info(
      { attempt: restartAttempts, workerUrl: config.JAPANESE_WORKER_URL },
      "japanese worker restarted",
    );
  }

  async function stopManagedWorker(): Promise<void> {
    stopped = true;
    if (restartTimer !== undefined) {
      cancelTimeout(restartTimer);
      restartTimer = undefined;
    }
    healthySinceMs = null;
    const processState = managedProcess;
    managedProcess = null;
    if (processState) {
      log.info({ workerUrl: config.JAPANESE_WORKER_URL }, "stopping japanese worker process");
      await stopWorkerProcess(processState);
    }
  }

  const initialProcess = spawnWorkerProcess();
  try {
    await waitForWorkerHealthy(initialProcess, config.JAPANESE_WORKER_URL, healthTimeoutMs);
  } catch (error) {
    await stopWorkerProcess(initialProcess);
    throw error;
  }
  activateManagedProcess(initialProcess);
  log.debug?.({ workerUrl: config.JAPANESE_WORKER_URL }, "japanese worker process is healthy");

  return {
    started: true,
    stop: stopManagedWorker,
  };
}
