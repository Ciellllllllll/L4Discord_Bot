import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateJavaScript, JavaScriptEvaluationError } from "./jsEvaluator.js";

const currentModulePath = fileURLToPath(import.meta.url);
// テストは tsx で src の .ts を直接動かすため、通常は .ts の子スクリプトが対象になる。
const expectedChildScriptPath = fileURLToPath(
  new URL(currentModulePath.endsWith(".ts") ? "./jsEvalChild.ts" : "./jsEvalChild.js", import.meta.url),
);

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), "l4-js-eval-"));
}

function isPermissionError(error: unknown): boolean {
  return error instanceof JavaScriptEvaluationError
    && /restricted|permission/i.test(error.message);
}

test("evaluates JavaScript with the provided values", async () => {
  const result = await evaluateJavaScript("return left + right;", { left: 2, right: 3 });
  assert.equal(result, 5);
});

test("returns an object value from a player-style script", async () => {
  const result = await evaluateJavaScript("return { sig, n };", { sig: "a", n: "b" });
  assert.deepEqual(result, { sig: "a", n: "b" });
});

test("runs the child process with an empty environment", async () => {
  process.env.L4_MEDIA_WORKER_LEAK_CHECK = "should-not-pass";
  try {
    const leaked = await evaluateJavaScript("return typeof process.env.L4_MEDIA_WORKER_LEAK_CHECK;", {});
    assert.equal(leaked, "undefined");

    const keys = await evaluateJavaScript("return Object.keys(process.env);", {}) as string[];
    if (process.platform === "win32") {
      // Windows の Node.js は env を空にしても、起動に必要なシステム変数だけを補う。
      const allowed = new Set([
        "HOMEDRIVE",
        "HOMEPATH",
        "LOGONSERVER",
        "PATH",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "USERDOMAIN",
        "USERNAME",
        "USERPROFILE",
        "WINDIR",
      ]);
      assert.ok(keys.every((key) => allowed.has(key)), `unexpected environment keys: ${keys.join(", ")}`);
    } else {
      assert.deepEqual(keys, []);
    }
  } finally {
    delete process.env.L4_MEDIA_WORKER_LEAK_CHECK;
  }
});

test("limits the child process V8 heap and enables the permission model", async () => {
  const execArgv = await evaluateJavaScript("return process.execArgv;", {}) as string[];
  assert.ok(execArgv.includes("--max-old-space-size=64"), `unexpected execArgv: ${execArgv.join(" ")}`);
  assert.ok(execArgv.includes("--permission"), `unexpected execArgv: ${execArgv.join(" ")}`);
  assert.ok(execArgv.includes("--no-experimental-sqlite"), `unexpected execArgv: ${execArgv.join(" ")}`);
  assert.ok(
    execArgv.includes("--freeze-flags-after-init"),
    `unexpected execArgv: ${execArgv.join(" ")}`,
  );
  assert.ok(
    execArgv.includes(`--allow-fs-read=${expectedChildScriptPath}`),
    `missing allow-fs-read: ${execArgv.join(" ")}`,
  );
});

test("rejects when the child writes JSON null instead of a response object", async () => {
  // 子プロセス本体は評価後に応答 JSON を書き足すため、標準出力が null だけになるよう止める。
  const script = [
    "process.stdout.write(\"null\", () => process.exit(0));",
    "process.stdout.write = () => true;",
  ].join("\n");
  await assert.rejects(
    evaluateJavaScript(script, {}),
    (error: unknown) => error instanceof JavaScriptEvaluationError
      && error.message === "invalid evaluation result",
  );
});

test("rejects syntax errors", async () => {
  await assert.rejects(
    evaluateJavaScript("return (", {}),
    (error: unknown) => error instanceof JavaScriptEvaluationError && error.message.length > 0,
  );
});

test("denies reading an arbitrary file", async () => {
  const dir = createTempDir();
  try {
    const filePath = join(dir, "secret.txt");
    writeFileSync(filePath, "secret-value", "utf8");
    const script = [
      "const fs = process.getBuiltinModule(\"node:fs\");",
      "return fs.readFileSync(path, \"utf8\");",
    ].join("\n");
    await assert.rejects(evaluateJavaScript(script, { path: filePath }), isPermissionError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("denies writing an arbitrary file and does not create it", async () => {
  const dir = createTempDir();
  try {
    const filePath = join(dir, "created.txt");
    const script = [
      "const fs = process.getBuiltinModule(\"node:fs\");",
      "fs.writeFileSync(path, \"written\");",
      "return \"wrote\";",
    ].join("\n");
    await assert.rejects(evaluateJavaScript(script, { path: filePath }), isPermissionError);
    assert.equal(existsSync(filePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("denies changing V8 flags to overwrite an existing file", async () => {
  const dir = createTempDir();
  try {
    const filePath = join(dir, "existing.txt");
    writeFileSync(filePath, "ORIGINAL-VIDEO", "utf8");
    const script = [
      "const v8 = process.getBuiltinModule(\"node:v8\");",
      "v8.setFlagsFromString(`--redirect-code-traces-to=${path}`);",
      "v8.setFlagsFromString(\"--redirect-code-traces\");",
      "return \"changed\";",
    ].join("\n");
    await assert.rejects(
      evaluateJavaScript(script, { path: filePath }),
      (error: unknown) => error instanceof JavaScriptEvaluationError,
    );
    assert.equal(readFileSync(filePath, "utf8"), "ORIGINAL-VIDEO");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disables node:sqlite and cannot create a SQLite file", async () => {
  const dir = createTempDir();
  try {
    const filePath = join(dir, "created.db");
    const script = [
      "const sqlite = process.getBuiltinModule(\"node:sqlite\");",
      "if (sqlite === undefined) { return \"unavailable\"; }",
      "const db = new sqlite.DatabaseSync(path);",
      "db.close();",
      "return \"created\";",
    ].join("\n");
    const result = await evaluateJavaScript(script, { path: filePath });
    assert.equal(result, "unavailable");
    assert.equal(existsSync(filePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("denies spawning a detached grandchild process", async () => {
  const script = [
    "const { spawn } = process.getBuiltinModule(\"node:child_process\");",
    "const grandchild = spawn(process.execPath, [\"-e\", \"setTimeout(() => {}, 4000)\"],",
    "  { detached: true, stdio: \"ignore\" });",
    "grandchild.unref();",
    "return \"spawned\";",
  ].join("\n");
  await assert.rejects(evaluateJavaScript(script, {}), isPermissionError);
});

test("denies starting a worker thread", async () => {
  const script = [
    "const { Worker } = process.getBuiltinModule(\"node:worker_threads\");",
    "const worker = new Worker(\"setInterval(() => {}, 1000)\", { eval: true });",
    "worker.unref();",
    "return \"started\";",
  ].join("\n");
  await assert.rejects(evaluateJavaScript(script, {}), isPermissionError);
});

test("kills an infinite loop after the timeout", async () => {
  const startedAt = Date.now();
  await assert.rejects(
    evaluateJavaScript("while (true) {}", {}, { timeoutMs: 200 }),
    (error: unknown) => error instanceof JavaScriptEvaluationError && /timed out/.test(error.message),
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 150, `evaluation finished too early: ${elapsedMs}ms`);
  assert.ok(elapsedMs < 3_000, `evaluation did not stop promptly: ${elapsedMs}ms`);
});

test("rejects and stops when output exceeds the size limit", async () => {
  const script = "for (let i = 0; i < 40; i += 1) { process.stdout.write(\"x\".repeat(64 * 1024)); } return 1;";
  const startedAt = Date.now();
  await assert.rejects(
    evaluateJavaScript(script, {}, { timeoutMs: 3_000 }),
    (error: unknown) => error instanceof JavaScriptEvaluationError
      && /output exceeded/.test(error.message),
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_500, `evaluation did not stop on oversized output: ${elapsedMs}ms`);
});
