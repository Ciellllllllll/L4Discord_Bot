import {
  buildHealthcheckUrl,
  DEFAULT_WORKER_ADDR,
  readMediaWorkerConfig,
  type MediaWorkerConfig,
} from "./config.js";
import { createMediaServer } from "./server.js";

const HEALTHCHECK_TIMEOUT_MS = 3_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

async function isHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(HEALTHCHECK_TIMEOUT_MS) });
    if (response.status !== 200) {
      return false;
    }
    const body: unknown = await response.json();
    return typeof body === "object"
      && body !== null
      && (body as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

async function runHealthcheck(env: NodeJS.ProcessEnv): Promise<number> {
  const addr = env.MEDIA_WORKER_ADDR?.trim() || DEFAULT_WORKER_ADDR;
  let url: string;
  try {
    url = buildHealthcheckUrl(addr);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (await isHealthy(url)) {
    return 0;
  }
  console.error(`media worker healthcheck failed: ${url}`);
  return 1;
}

function loadConfig(): MediaWorkerConfig {
  try {
    return readMediaWorkerConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--healthcheck")) {
    process.exit(await runHealthcheck(process.env));
  }

  const config = loadConfig();
  const server = createMediaServer({ videoDir: config.videoDir });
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
