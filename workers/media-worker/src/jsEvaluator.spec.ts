import assert from "node:assert/strict";
import test from "node:test";
import { evaluateJavaScript, JavaScriptEvaluationError } from "./jsEvaluator.js";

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

test("limits the child process V8 heap to 64MB", async () => {
  const execArgv = await evaluateJavaScript("return process.execArgv;", {}) as string[];
  assert.ok(execArgv.includes("--max-old-space-size=64"), `unexpected execArgv: ${execArgv.join(" ")}`);
});

test("rejects syntax errors", async () => {
  await assert.rejects(
    evaluateJavaScript("return (", {}),
    (error: unknown) => error instanceof JavaScriptEvaluationError && error.message.length > 0,
  );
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

test("returns promptly on timeout even when a grandchild keeps stdout open", async () => {
  const script = [
    "const { spawn } = process.getBuiltinModule(\"node:child_process\");",
    "const grandchild = spawn(process.execPath, [\"-e\", \"setTimeout(() => {}, 4000)\"], { stdio: \"inherit\" });",
    "grandchild.unref();",
    "while (true) {}",
  ].join("\n");
  const startedAt = Date.now();
  await assert.rejects(
    evaluateJavaScript(script, {}, { timeoutMs: 200 }),
    (error: unknown) => error instanceof JavaScriptEvaluationError && /timed out/.test(error.message),
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_500, `evaluation waited for the grandchild: ${elapsedMs}ms`);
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
