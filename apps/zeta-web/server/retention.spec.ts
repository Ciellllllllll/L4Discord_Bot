import { describe, expect, test, vi } from "vitest";
import {
  runRetention,
  type RetentionCounts,
  type RetentionStore,
} from "./retention.js";

class MemoryRetentionStore implements RetentionStore {
  purged = false;
  queue = ["a.webp", "b.webp"];
  retry: string[] = [];
  counts: RetentionCounts = {
    users: 1,
    messages: 1,
    rooms: 1,
    characters: 1,
    uploadAssets: 2,
    sessions: 1,
    oauthTransactions: 1,
    auditGrants: 1,
  };

  async preview() {
    return this.counts;
  }
  async purgeDatabase() {
    this.purged = true;
    return { counts: this.counts, storageKeys: this.queue };
  }
  async markFileDeleted(storageKey: string) {
    this.retry = this.retry.filter((entry) => entry !== storageKey);
  }
  async markFileRetry(storageKey: string) {
    this.retry.push(storageKey);
  }
  async listFileRetries() {
    return this.retry;
  }
}

describe("90日保持 purge", () => {
  test("dry-runは件数だけ返しDB/ファイルを変更しない", async () => {
    const store = new MemoryRetentionStore();
    const remove = vi.fn();
    const result = await runRetention({
      store,
      removeFile: remove,
      now: new Date("2026-10-15T00:00:00Z"),
      dryRun: true,
    });
    expect(result.counts.rooms).toBe(1);
    expect(store.purged).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  test("DB参照解除後にファイルを削除し、失敗をretry queueへ残す", async () => {
    const store = new MemoryRetentionStore();
    const remove = vi.fn(async (storageKey: string) => {
      if (storageKey === "b.webp") throw new Error("disk busy");
    });
    const result = await runRetention({
      store,
      removeFile: remove,
      now: new Date("2026-10-15T00:00:00Z"),
      dryRun: false,
    });
    expect(store.purged).toBe(true);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(result.fileFailures).toBe(1);
    expect(store.retry).toEqual(["b.webp"]);
  });
});
