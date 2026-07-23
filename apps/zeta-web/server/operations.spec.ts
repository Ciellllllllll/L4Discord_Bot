import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";

const repoFile = (path: string) => new URL(`../../../${path}`, import.meta.url);

describe("Zeta Web deployment examples", () => {
  test("systemd serviceはloopback・非root・最小書込領域で起動する", async () => {
    const service = await readFile(
      repoFile("deploy/zeta-web/l4-zeta-web.service.example"),
      "utf8",
    );

    expect(service).toContain("User=l4-zeta");
    expect(service).toContain("EnvironmentFile=/etc/l4-discordbot/zeta-web.env");
    expect(service).toContain("NoNewPrivileges=true");
    expect(service).toContain("ProtectSystem=strict");
    expect(service).toContain("ReadWritePaths=/var/lib/l4-zeta/uploads");
  });

  test("Nginx exampleはTLS・security headers・SSE・body上限を設定する", async () => {
    const nginx = await readFile(
      repoFile("deploy/zeta-web/nginx.conf.example"),
      "utf8",
    );

    expect(nginx).toContain("proxy_pass http://127.0.0.1:8790");
    expect(nginx).toContain("Strict-Transport-Security");
    expect(nginx).toContain("Content-Security-Policy");
    expect(nginx).toContain("frame-ancestors 'none'");
    expect(nginx).toContain("X-Content-Type-Options");
    expect(nginx).toContain("Referrer-Policy");
    expect(nginx).toContain("client_max_body_size");
    expect(nginx).toContain("proxy_buffering off");
  });

  test("運用文書にOAuth・role・migration・backup/restore・retention・rollbackを含める", async () => {
    const guide = await readFile(repoFile("docs/zeta-web-deployment.md"), "utf8");

    for (const phrase of [
      "Discord Developer Portal",
      "http://localhost:8790/auth/discord/callback",
      "ZETA_ACCESS_ROLE_ID",
      "zeta:migrate",
      "バックアップ",
      "復元訓練",
      "90日",
      "ロールバック",
      "DeepSeek",
    ]) {
      expect(guide).toContain(phrase);
    }
    expect(guide).toContain("useradd --system");
    expect(guide).toContain("set -euo pipefail");
    expect(guide).toContain("mktemp -d");
    expect(guide).toContain('/secure-staging/zeta.*');
    expect(guide).toContain("trap cleanup");
    expect(guide).toContain("date -u -d '90 days ago'");
    expect(guide).toContain("restic snapshots --json");
    expect(guide).toContain('date -u -d "$snapshot_time" +%s');
    expect(guide).toContain('export PGSERVICEFILE="$staging/pg_service.conf"');
    expect(guide).toContain('export PGPASSFILE="$staging/pgpass"');
    expect(guide).toContain("chmod 0600");
    expect(guide).toContain("/proc/<pid>/cmdline");
    expect(guide).not.toContain('pg_dump --format=custom --schema=zeta "$DATABASE_URL"');
  });

  test("client CSSは390px mobileと1440px desktop、44px touch targetを定義する", async () => {
    const css = await readFile(repoFile("apps/zeta-web/client/src/styles.css"), "utf8");
    expect(css).toContain("@media (min-width: 901px)");
    expect(css).toContain("@media (max-width: 900px)");
    expect(css).toMatch(/\.chat-back\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/s);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  });
});
