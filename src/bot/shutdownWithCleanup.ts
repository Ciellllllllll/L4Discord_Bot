export async function shutdownWithCleanup(options: {
  shutdownHandlers(): Promise<void>;
  closeDatabase(): Promise<void>;
  warn(error: unknown, message: string): void;
}): Promise<void> {
  let firstError: unknown;
  try {
    await options.shutdownHandlers();
  } catch (error) {
    firstError = error;
    options.warn(error, "runtime handler shutdown failed");
  }
  try {
    await options.closeDatabase();
  } catch (error) {
    firstError ??= error;
    options.warn(error, "database runtime shutdown failed");
  }
  if (firstError) throw firstError;
}

export type ShutdownCleanup = () => void | Promise<void>;

export type ShutdownController = {
  /**
   * 資源の解放処理を登録する。停止が始まっていれば資源を残さないようその場で解放し、false を返す。
   */
  register(cleanup: ShutdownCleanup): boolean;
  isShuttingDown(): boolean;
  shutdown(): Promise<void>;
};

/** 起動中に確保した資源を、停止指示から1回だけ逆順に解放する。 */
export function createShutdownController(options: {
  warn(error: unknown, message: string): void;
}): ShutdownController {
  const cleanups: ShutdownCleanup[] = [];
  const pendingCleanups = new Set<Promise<void>>();
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;
  let firstError: unknown;

  const runCleanup = async (cleanup: ShutdownCleanup): Promise<void> => {
    try {
      await cleanup();
    } catch (error) {
      // 1つの解放に失敗しても、残りの資源は解放する。
      if (firstError === undefined) firstError = error;
      options.warn(error, "shutdown cleanup failed");
    }
  };

  return {
    register(cleanup) {
      if (!shuttingDown) {
        cleanups.push(cleanup);
        return true;
      }
      // 停止開始後に確保された資源も残さない。進行中の解放処理が完了を待てるよう記録する。
      const pending = runCleanup(cleanup);
      pendingCleanups.add(pending);
      void pending.then(() => { pendingCleanups.delete(pending); });
      return false;
    },
    isShuttingDown: () => shuttingDown,
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shuttingDown = true;
      shutdownPromise = (async () => {
        while (cleanups.length > 0) {
          const cleanup = cleanups.pop();
          if (cleanup) await runCleanup(cleanup);
        }
        while (pendingCleanups.size > 0) {
          await Promise.all([...pendingCleanups]);
        }
        if (firstError !== undefined) throw firstError;
      })();
      return shutdownPromise;
    },
  };
}

export type ShutdownSignal = "SIGINT" | "SIGTERM";

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGINT", "SIGTERM"];

/** 停止シグナルを登録し、2回目以降のシグナルでは後片付けを重ねない。 */
export function installShutdownSignalHandlers(options: {
  shutdown(): Promise<void>;
  exit(code: number): void;
  log: {
    info(message: string): void;
    error(error: unknown, message: string): void;
  };
  registerSignal?(signal: ShutdownSignal, listener: () => void): void;
}): void {
  let signalShutdownPromise: Promise<void> | undefined;
  const handleSignal = (): void => {
    if (signalShutdownPromise) return;
    signalShutdownPromise = (async () => {
      options.log.info("shutting down");
      let exitCode = 0;
      try {
        await options.shutdown();
      } catch (error) {
        exitCode = 1;
        options.log.error(error, "shutdown failed");
      } finally {
        options.exit(exitCode);
      }
    })();
  };
  const registerSignal = options.registerSignal ?? ((signal: ShutdownSignal, listener: () => void) => {
    process.on(signal, listener);
  });
  for (const signal of SHUTDOWN_SIGNALS) {
    registerSignal(signal, handleSignal);
  }
}
