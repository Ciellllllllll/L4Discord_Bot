import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "discord.js";
import type pino from "pino";

// docker-compose.yml の bot.healthcheck は、このファイルの更新時刻が
// HEALTH_MAX_AGE_MS 以内かどうかで生存を判定する。値を変えるときは healthcheck 側の
// 許容時間（60000 ミリ秒）と interval / retries / start_period も合わせる。
export const HEALTH_FILE_NAME = "l4-bot-health";
export const HEALTH_CHECK_INTERVAL_MS = 15_000;
export const HEALTH_DB_QUERY_TIMEOUT_MS = 5_000;
export const HEALTH_MAX_AGE_MS = 60_000;

type TimedQueryConfig = {
  text: string;
  // pg は実行時に query_timeout を見るが、型定義に項目が無いため拡張して渡す。
  query_timeout: number;
};

export type HealthCheckPool = {
  query(config: TimedQueryConfig): Promise<unknown>;
};

export type HealthMonitorOptions = {
  client: Pick<Client, "isReady">;
  pool: HealthCheckPool;
  log: Pick<pino.Logger, "warn">;
  filePath?: string;
  now?: () => number;
  intervalMs?: number;
  dbTimeoutMs?: number;
  setInterval?: (callback: () => void, delay: number) => NodeJS.Timeout;
  clearInterval?: (timer: NodeJS.Timeout) => void;
};

export type HealthMonitorController = { stop(): void };

/**
 * Discord と DB の両方が正常なときだけ、生存ファイルを定期的に更新する。
 * DB の問い合わせは時間で打ち切り、前回の問い合わせが終わるまで次を始めない。
 */
export function startHealthMonitor(options: HealthMonitorOptions): HealthMonitorController {
  const filePath = options.filePath ?? join(tmpdir(), HEALTH_FILE_NAME);
  const intervalMs = options.intervalMs ?? HEALTH_CHECK_INTERVAL_MS;
  const dbTimeoutMs = options.dbTimeoutMs ?? HEALTH_DB_QUERY_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let stopped = false;
  let running = false;

  const runCheck = async (): Promise<void> => {
    if (!options.client.isReady()) return;

    const query = options.pool.query({ text: "SELECT 1", query_timeout: dbTimeoutMs });
    let timeoutTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        query,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("database health check timed out"));
          }, dbTimeoutMs);
          timer.unref();
          timeoutTimer = timer;
        }),
      ]);
    } catch (error) {
      options.log.warn({ err: error }, "bot health check failed");
      // 時間切れで先に結果を返しても、実際の問い合わせが終わるまで次の確認を重ねない。
      await query.catch(() => undefined);
      return;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }

    if (stopped || !options.client.isReady()) return;
    try {
      await writeFile(filePath, `${now()}\n`, "utf8");
    } catch (error) {
      options.log.warn({ err: error }, "bot health file update failed");
    }
  };

  const tick = () => {
    if (stopped || running) return;
    running = true;
    void runCheck()
      .catch((error) => {
        options.log.warn({ err: error }, "bot health check failed");
      })
      .finally(() => {
        running = false;
      });
  };

  tick();
  const timer = (options.setInterval ?? setInterval)(tick, intervalMs);
  // 停止処理が呼ばれなくても、タイマーだけでプロセスの終了を止めない。
  timer.unref();

  return {
    stop: () => {
      stopped = true;
      (options.clearInterval ?? clearInterval)(timer);
    },
  };
}
