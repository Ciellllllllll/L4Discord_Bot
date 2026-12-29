import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const EVALUATION_TIMEOUT_MS = 3_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_LENGTH = 4096;
const CHILD_MAX_OLD_SPACE_MB = 64;

const currentModulePath = fileURLToPath(import.meta.url);
const isTypeScriptModule = currentModulePath.endsWith(".ts");
// tsx でソースから動かすときは .ts、ビルド後はコンパイル済みの .js を子プロセスとして起動する。
const childScriptPath = fileURLToPath(
  new URL(isTypeScriptModule ? "./jsEvalChild.ts" : "./jsEvalChild.js", import.meta.url),
);

export type JavaScriptEvaluationOptions = {
  timeoutMs?: number;
};

export class JavaScriptEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JavaScriptEvaluationError";
  }
}

type ChildResponse = {
  ok: boolean;
  value?: unknown;
  error?: unknown;
};

// YouTube から届いた JS を、空の環境変数を持つ使い捨ての子プロセスで実行する。
// --permission で FS 書き込み・子プロセス・ワーカースレッドを禁止し、読み取りは子スクリプトだけに限る。
// 時間切れや出力過多のときは子プロセス（と孫プロセス）を SIGKILL で終了し、close を待たずに返す。
export function evaluateJavaScript(
  code: string,
  env: Record<string, unknown> = {},
  options: JavaScriptEvaluationOptions = {},
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? EVALUATION_TIMEOUT_MS;
  const isWindows = process.platform === "win32";
  return new Promise((resolve, reject) => {
    let settled = false;
    let errorOutput = "";
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];

    // 非 Windows では別プロセスグループで起動し、孫プロセスごと止められるようにする。
    // V8 の JS ヒープを 64MB に制限する（Uint8Array 等のヒープ外メモリはコンテナの mem_limit で抑える）。
    const child = spawn(process.execPath, [
      "--permission",
      `--allow-fs-read=${childScriptPath}`,
      `--max-old-space-size=${CHILD_MAX_OLD_SPACE_MB}`,
      childScriptPath,
    ], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
      windowsHide: true,
      detached: !isWindows,
    });

    const killProcessTree = (): void => {
      if (!isWindows && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // 既に終了している場合は通常の子プロセス終了へフォールバックする。
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    };

    const destroyStreams = (): void => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      child.stdout.off("data", onStdoutData);
      child.stderr.off("data", onStderrData);
      child.off("error", onChildError);
      child.off("close", onChildClose);
      child.stdin.off("error", onStdinError);
    };

    const settle = (error: Error | null, value?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      killProcessTree();
      destroyStreams();
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const onStdoutData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        settle(new JavaScriptEvaluationError(`evaluation output exceeded ${MAX_OUTPUT_BYTES} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    };

    const onStderrData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      if (errorOutput.length < MAX_ERROR_LENGTH) {
        errorOutput += chunk.toString("utf8").slice(0, MAX_ERROR_LENGTH - errorOutput.length);
      }
    };

    const onChildError = (error: Error): void => {
      settle(new JavaScriptEvaluationError(`evaluation process failed to start: ${error.message}`));
    };

    const onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let parsed: ChildResponse;
      try {
        parsed = JSON.parse(stdout) as ChildResponse;
      } catch {
        const detail = errorOutput.trim() || `exit=${code ?? signal ?? "unknown"}`;
        settle(new JavaScriptEvaluationError(`invalid evaluation result: ${detail}`));
        return;
      }
      if (parsed.ok === true) {
        settle(null, parsed.value);
        return;
      }
      const message = typeof parsed.error === "string" ? parsed.error : "evaluation failed";
      settle(new JavaScriptEvaluationError(message));
    };

    const onStdinError = (): void => undefined;

    const timer = setTimeout(() => {
      settle(new JavaScriptEvaluationError(`evaluation timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", onStdoutData);
    child.stderr.on("data", onStderrData);
    child.once("error", onChildError);
    child.once("close", onChildClose);

    // 子プロセスが先に終了して標準入力が閉じても、未処理のエラーにしない。
    child.stdin.on("error", onStdinError);
    child.stdin.end(JSON.stringify({ code, env }));
  });
}
