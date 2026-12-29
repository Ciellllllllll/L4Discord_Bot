const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_QUEUE = 8;

export class WorkerBusyError extends Error {
  constructor() {
    super("worker is busy");
    this.name = "WorkerBusyError";
  }
}

export class LimiterAbortError extends Error {
  constructor() {
    super("waiting for the worker was aborted");
    this.name = "AbortError";
  }
}

export type LimiterOptions = {
  maxConcurrent?: number;
  maxQueue?: number;
};

type Waiter = {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

// 重い処理の同時実行数と待ち行列の長さを制限する。
// 待ち行列が上限に達したら待たせずに WorkerBusyError で拒否する。
export class Limiter {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(options: LimiterOptions = {}) {
    const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    const maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0) {
      throw new Error("maxConcurrent must be a positive integer");
    }
    if (!Number.isInteger(maxQueue) || maxQueue < 0) {
      throw new Error("maxQueue must be a non-negative integer");
    }
    this.maxConcurrent = maxConcurrent;
    this.maxQueue = maxQueue;
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await task();
    } finally {
      release();
    }
  }

  // 実行枠を1つ確保する。返り値の release は複数回呼んでも二重に解放しない。
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new LimiterAbortError());
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new WorkerBusyError());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) {
            this.queue.splice(index, 1);
          }
          reject(new LimiterAbortError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.releaseSlot();
    };
  }

  private releaseSlot(): void {
    while (this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(new LimiterAbortError());
        continue;
      }
      // 待ち行列の先頭へ実行枠を渡すため、active は増減させない。
      waiter.resolve(this.createRelease());
      return;
    }
    this.active -= 1;
  }
}
