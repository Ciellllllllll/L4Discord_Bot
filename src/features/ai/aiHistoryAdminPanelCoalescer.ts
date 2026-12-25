import type { CoreDeps } from "../../core/deps.js";
import { sendOrReconnectAiHistoryAdminPanel } from "./aiHistoryAdminPanel.js";

// AI 回答のたびに履歴管理パネルを再取得・再編集すると負荷が大きいため、
// 先頭の1回だけすぐに実行し、実行中や直後に来た更新は末尾の1回へまとめる。
export const AI_HISTORY_ADMIN_PANEL_COALESCE_MS = 3_000;

type AiHistoryAdminPanelDeps = Pick<CoreDeps, "config" | "db" | "aiHistoryDb" | "log" | "client">;

type CoalescerState = "idle" | "running" | "waiting";

// 履歴管理パネルの更新を先頭実行＋末尾1回へまとめる。
export class AiHistoryAdminPanelCoalescer {
  private state: CoalescerState = "idle";
  private rerunRequested = false;
  private trailingTimer: NodeJS.Timeout | null = null;
  private lastRunFinishedAt: number | null = null;
  private stopped = false;

  constructor(
    private readonly run: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly delayMs: number,
  ) {}

  request(): void {
    if (this.stopped) {
      return;
    }
    if (this.state === "running") {
      // 実行中の更新には今回の履歴がまだ反映されていないため、末尾更新の対象にする。
      this.rerunRequested = true;
      return;
    }
    if (this.state === "waiting") {
      // 末尾タイマーが動いているので、追加の予約は不要。
      return;
    }
    const elapsedSinceLastRun = this.lastRunFinishedAt === null ? null : Date.now() - this.lastRunFinishedAt;
    if (elapsedSinceLastRun !== null && elapsedSinceLastRun < this.delayMs) {
      // 直前に成功した更新からウィンドウ内の回答は、末尾の1回へまとめる。
      this.state = "waiting";
      this.armTrailingTimer(Math.max(1, this.delayMs - elapsedSinceLastRun));
      return;
    }
    this.startRun();
  }

  stop(): void {
    this.stopped = true;
    this.rerunRequested = false;
    this.lastRunFinishedAt = null;
    if (this.trailingTimer) {
      clearTimeout(this.trailingTimer);
      this.trailingTimer = null;
    }
    if (this.state === "waiting") {
      this.state = "idle";
    }
  }

  private startRun(): void {
    this.state = "running";
    this.rerunRequested = false;
    // 失敗しても running の状態を解除し、次の更新を実行できるようにする。
    void (async () => {
      let succeeded = false;
      try {
        await this.run();
        succeeded = true;
      } catch (error) {
        this.onError(error);
      } finally {
        this.finishRun(succeeded);
      }
    })();
  }

  private finishRun(succeeded: boolean): void {
    if (this.stopped) {
      this.state = "idle";
      this.lastRunFinishedAt = null;
      return;
    }
    // 失敗直後はウィンドウ待ちにせず、次の回答で再試行できるようにする。
    this.lastRunFinishedAt = succeeded ? Date.now() : null;
    if (this.rerunRequested) {
      this.rerunRequested = false;
      this.state = "waiting";
      this.armTrailingTimer(this.delayMs);
      return;
    }
    this.state = "idle";
  }

  private armTrailingTimer(delayMs: number): void {
    if (this.trailingTimer) {
      return;
    }
    this.trailingTimer = setTimeout(() => {
      this.trailingTimer = null;
      if (this.stopped || this.state !== "waiting") {
        return;
      }
      this.startRun();
    }, delayMs);
    // 回答処理やテストの終了を待ち続けないよう、タイマー単体ではプロセスを止めない。
    this.trailingTimer.unref();
  }
}

const coalescers = new WeakMap<object, AiHistoryAdminPanelCoalescer>();

// 設定オブジェクト（Bot 本体では起動時に1つ作られる config）ごとにコアレスサーを持ち、AI 回答後の更新を予約する。
export function scheduleAiHistoryAdminPanelUpdate(ctx: AiHistoryAdminPanelDeps): void {
  let coalescer = coalescers.get(ctx.config);
  if (!coalescer) {
    coalescer = new AiHistoryAdminPanelCoalescer(
      async () => {
        await sendOrReconnectAiHistoryAdminPanel(ctx);
      },
      (error) => {
        ctx.log.warn({ err: error }, "ai history admin panel update failed");
      },
      AI_HISTORY_ADMIN_PANEL_COALESCE_MS,
    );
    coalescers.set(ctx.config, coalescer);
  }
  coalescer.request();
}

// シャットダウン時やテストの後始末で、予約済みの末尾更新タイマーを止める。
export function stopAiHistoryAdminPanelUpdates(ctx: { config: object }): void {
  const coalescer = coalescers.get(ctx.config);
  if (!coalescer) {
    return;
  }
  coalescer.stop();
  coalescers.delete(ctx.config);
}
