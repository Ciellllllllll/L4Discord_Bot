const baseUrl = (process.env.ZETA_PUBLIC_URL || "http://localhost:8790").replace(/\/$/, "");

try {
  const response = await fetch(`${baseUrl}/ready`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`readiness returned HTTP ${response.status}`);
  process.stdout.write("Zeta Web is ready.\n");
} catch (error) {
  const message = error instanceof Error ? error.message : "unknown healthcheck error";
  process.stderr.write(`Zeta Web is not ready: ${message}\n`);
  process.exitCode = 1;
}
