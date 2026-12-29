import { buildHealthcheckUrls, DEFAULT_WORKER_ADDR } from "./config.js";

const DEFAULT_HEALTHCHECK_TIMEOUT_MS = 3_000;

export type HealthcheckOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

async function isHealthy(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(url, { signal });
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

// healthcheck の候補を順に試し、すべての候補の合計待ち時間が timeoutMs を超えないようにする。
export async function runHealthcheck(
  env: NodeJS.ProcessEnv,
  options: HealthcheckOptions = {},
): Promise<number> {
  const addr = env.MEDIA_WORKER_ADDR?.trim() || DEFAULT_WORKER_ADDR;
  let urls: string[];
  try {
    urls = buildHealthcheckUrls(addr);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const totalTimeoutMs = options.timeoutMs ?? DEFAULT_HEALTHCHECK_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  for (let index = 0; index < urls.length; index += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    const timeoutMs = Math.max(1, Math.floor(remaining / (urls.length - index)));
    const signal = AbortSignal.timeout(timeoutMs);
    const healthy = await isHealthy(urls[index], signal, fetchImpl);
    if (healthy) {
      return 0;
    }
  }
  console.error(`media worker healthcheck failed: ${urls.join(", ")}`);
  return 1;
}
