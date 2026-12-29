import { createMediaWorkerFromEnv, type MediaWorkerApp } from "./app.js";
import { runHealthcheck } from "./healthcheck.js";

const SHUTDOWN_TIMEOUT_MS = 5_000;

function loadMediaWorker(): MediaWorkerApp {
  try {
    return createMediaWorkerFromEnv(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--healthcheck")) {
    process.exit(await runHealthcheck(process.env));
  }

  const { config, server } = loadMediaWorker();
  server.on("error", (error) => {
    console.error("media worker failed:", error);
    process.exit(1);
  });
  server.listen(config.bind.port, config.bind.host, () => {
    console.log(`media worker listening on ${config.bind.host}:${config.bind.port}`);
  });

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const forceTimer = setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();
    server.close((error) => {
      clearTimeout(forceTimer);
      if (error) {
        console.error("media worker shutdown failed:", error);
        process.exit(1);
      }
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
