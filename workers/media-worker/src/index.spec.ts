import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMediaWorkerFromEnv } from "./app.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = dirname(SRC_DIR);
const CHILD_TIMEOUT_MS = 30_000;

type ChildRun = {
  status: number | null;
  stdout: string;
  stderr: string;
  error: Error | undefined;
};

// index.ts や拡張子なしの index を子プロセスとして起動し、不正な待ち受けアドレスで
// main() が走るか確かめる。
function runIndexWithInvalidAddr(args: string[]): ChildRun {
  const result = spawnSync(process.execPath, args, {
    cwd: WORKER_ROOT,
    env: { ...process.env, MEDIA_WORKER_ADDR: "invalid-addr" },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

function assertMainRanWithInvalidAddr(run: ChildRun, label: string): void {
  assert.equal(run.error, undefined, `${label}: failed to spawn child: ${String(run.error)}`);
  assert.equal(run.status, 1, `${label}: expected exit code 1, stderr: ${run.stderr}`);
  assert.match(run.stderr, /worker address must include a port/, label);
  assert.doesNotMatch(run.stdout, /media worker listening on/, label);
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("createMediaWorkerFromEnv enforces MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS on /youtube/persist", async () => {
  const videoDir = await mkdtemp(join(tmpdir(), "media-worker-index-"));
  const { server } = createMediaWorkerFromEnv({
    MEDIA_WORKER_VIDEO_DIR: videoDir,
    MEDIA_WORKER_ALLOWED_PUBLIC_ORIGINS: "https://allowed.example.com",
  });
  try {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const response = await postJson(`http://127.0.0.1:${address.port}/youtube/persist`, {
      videoId: "dQw4w9WgXcQ",
      videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      publicBaseUrl: "https://other.example.com/v/",
      timeoutMs: 1_000,
      minFreeBytes: 0,
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { status: string; reason: string; evictedVideoIds: string[] };
    assert.equal(body.status, "fallback");
    assert.equal(body.reason, "invalid_public_base_url");
    assert.deepEqual(body.evictedVideoIds, []);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await rm(videoDir, { recursive: true, force: true });
  }
});

test("index.ts runs main and exits 1 when executed directly with an invalid MEDIA_WORKER_ADDR", () => {
  const run = runIndexWithInvalidAddr(["--import", "tsx", join(SRC_DIR, "index.ts")]);

  assertMainRanWithInvalidAddr(run, "direct");
});

test("src/index runs main and exits 1 when executed without an extension", () => {
  // 拡張子なしの実行でも起動処理が必ず走るよう、index.ts 側に起動判定を置かないことを確かめる。
  // ビルド済みの dist/ に依存せず、未ビルドでも最新のソースを直接起動する。
  const run = runIndexWithInvalidAddr(["--import", "tsx", join(SRC_DIR, "index")]);

  assertMainRanWithInvalidAddr(run, "src/index");
});

test("index.ts runs main and exits 1 when executed through a symlink or junction directory", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "media-worker-index-link-"));
  const linkDir = join(tempDir, "linked-src");
  try {
    // Windows のジャンクションは管理者権限なしで作れる。それ以外はディレクトリのシンボリックリンクを使う。
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(await realpath(SRC_DIR), linkDir, linkType);

    const run = runIndexWithInvalidAddr(["--import", "tsx", join(linkDir, "index.ts")]);

    assertMainRanWithInvalidAddr(run, "via link");
  } finally {
    await rm(linkDir, { recursive: true, force: true });
    await rm(tempDir, { recursive: true, force: true });
  }
});
