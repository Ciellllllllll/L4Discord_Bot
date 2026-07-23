import "dotenv/config";
import { loadZetaConfig } from "./config.js";
import { createZetaPool } from "./db.js";
import { runRetention } from "./retention.js";
import { PgRetentionStore } from "./retentionStore.js";
import { LocalUploadService } from "./uploads.js";

async function main(): Promise<void> {
  const config = loadZetaConfig();
  const dryRun = process.argv.includes("--dry-run");
  const pool = createZetaPool(config);
  try {
    const uploads = new LocalUploadService(config.uploadDir);
    const result = await runRetention({
      store: new PgRetentionStore(pool, config.postgresSchema),
      removeFile: (storageKey) => uploads.remove(storageKey),
      now: new Date(),
      dryRun,
    });
    console.log(JSON.stringify({
      dryRun,
      counts: result.counts,
      fileFailures: result.fileFailures,
    }));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown retention error";
  console.error(`Zeta retention failed: ${message}`);
  process.exitCode = 1;
});
