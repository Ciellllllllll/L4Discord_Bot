export interface RetentionCounts {
  users: number;
  messages: number;
  rooms: number;
  characters: number;
  uploadAssets: number;
  sessions: number;
  oauthTransactions: number;
  auditGrants: number;
}

export interface RetentionStore {
  preview(now: Date): Promise<RetentionCounts>;
  purgeDatabase(now: Date): Promise<{ counts: RetentionCounts; storageKeys: string[] }>;
  listFileRetries(now: Date): Promise<string[]>;
  markFileDeleted(storageKey: string, now: Date): Promise<void>;
  markFileRetry(storageKey: string, error: string, now: Date): Promise<void>;
}

export async function runRetention(options: {
  store: RetentionStore;
  removeFile: (storageKey: string) => Promise<void>;
  now: Date;
  dryRun: boolean;
}): Promise<{ counts: RetentionCounts; fileFailures: number }> {
  if (options.dryRun) {
    return { counts: await options.store.preview(options.now), fileFailures: 0 };
  }

  const purged = await options.store.purgeDatabase(options.now);
  const retryKeys = await options.store.listFileRetries(options.now);
  const storageKeys = [...new Set([...purged.storageKeys, ...retryKeys])];
  let fileFailures = 0;
  for (const storageKey of storageKeys) {
    try {
      await options.removeFile(storageKey);
      await options.store.markFileDeleted(storageKey, options.now);
    } catch (error) {
      fileFailures += 1;
      const message = error instanceof Error ? error.message.slice(0, 500) : "File deletion failed";
      await options.store.markFileRetry(storageKey, message, options.now);
    }
  }
  return { counts: purged.counts, fileFailures };
}
