import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { collectRatchetMetrics, runRatchetCheck, summarizeSnapshotTotals } from "./check-ratchet.mjs";

// check-ratchet.mjs の検出規則とファイル別基準の更新を、仮のファイル構成で確かめる。

const base = await mkdtemp(join(tmpdir(), "check-ratchet-spec-"));
const scriptPath = resolve(import.meta.dirname, "check-ratchet.mjs");
const EMPTY_CONFIG_FILE = "const envShape = {};\nexport { envShape };\n";

after(async () => {
  await rm(base, { recursive: true, force: true });
});

// 仮の src ツリーを一時ディレクトリに作る。core/config.ts が未指定なら空の envShape を補う。
async function makeTree(name, files, { includeDefaultConfig = true } = {}) {
  const root = join(base, name);
  const allFiles = includeDefaultConfig && !Object.hasOwn(files, "core/config.ts")
    ? { "core/config.ts": EMPTY_CONFIG_FILE, ...files }
    : files;
  for (const [relativePath, content] of Object.entries(allFiles)) {
    const fullPath = join(root, relativePath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
  return root;
}

// 仮の基準値 JSON ファイルを作る。
async function makeBaseline(name, value) {
  const filePath = join(base, `${name}-baseline.json`);
  const text = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(filePath, text, "utf8");
  return filePath;
}

test("unsafe casts detect unknown/any double casts and never casts in both as and angle-bracket syntax", async () => {
  const root = await makeTree("unsafe-casts", {
    "features/sample/prod.ts": [
      "const a = 1 as unknown as string;",
      "const b = (2 as unknown) as number;",
      "const c = 3 as any as string;",
      "const d = <string><unknown>4;",
      "const e = <number><any>5;",
      "const f = 6 as never;",
      "const g = <never>7;",
      "const h = 8 as unknown as never;",
      "const singleUnknown = 9 as unknown;",
      "const simple = 10 as number;",
      "const inString = \"x as unknown as string; y as never\";",
      "const inTemplate = `z as any as number`;",
      "// w as never",
      "/* <string><unknown>v */",
      "export { a, b, c, d, e, f, g, h, singleUnknown, simple, inString, inTemplate };",
      "",
    ].join("\n"),
    "features/sample/prod.spec.ts": [
      "export const t1 = 1 as never;",
      "export const t2 = 2 as any as string;",
      "",
    ].join("\n"),
    "test/helper.ts": [
      "export const t3 = <string><unknown>3;",
      "",
    ].join("\n"),
    "vendor/external.ts": [
      "export const ignored = 4 as never;",
      "",
    ].join("\n"),
  });

  const metrics = collectRatchetMetrics(root);
  assert.deepEqual(metrics.errors, []);
  assert.deepEqual(metrics.snapshot.productionUnsafeCasts, {
    "features/sample/prod.ts": 8,
  });
  assert.deepEqual(metrics.locationsByMetric.productionUnsafeCasts.get("features/sample/prod.ts"), [
    "features/sample/prod.ts:1",
    "features/sample/prod.ts:2",
    "features/sample/prod.ts:3",
    "features/sample/prod.ts:4",
    "features/sample/prod.ts:5",
    "features/sample/prod.ts:6",
    "features/sample/prod.ts:7",
    "features/sample/prod.ts:8",
  ]);
  assert.deepEqual(metrics.snapshot.testUnsafeCasts, {
    "features/sample/prod.spec.ts": 2,
    "test/helper.ts": 1,
  });
});

test("silent catches detect .catch, .then rejection handlers, catch blocks, and local noop references while ignoring real handlers", async () => {
  const root = await makeTree("silent-catches", {
    "features/sample/silent.ts": [
      "import { importedNoop } from \"./other.js\";",
      "const localNoop = () => null;",
      "function localEmpty() {}",
      "export async function run(promise: Promise<void>, log: (value: unknown) => void, flag: boolean) {",
      "  await promise.catch(() => undefined);",
      "  await promise.catch(() => null);",
      "  await promise.catch(() => {});",
      "  await promise.catch(() => void 0);",
      "  await promise.catch(() => false);",
      "  await promise.catch(() => []);",
      "  await promise.catch(() => ({}));",
      "  await promise.catch((_error) => \"fallback\");",
      "  await promise.catch(() => { return 0; });",
      "  await promise.catch(function () { return true; });",
      "  await promise.catch(localNoop);",
      "  await promise.then(() => 1, () => null);",
      "  await promise.then(() => 1, localEmpty);",
      "  try { await promise; } catch {}",
      "  try { await promise; } catch (_error) { /* comment only */ }",
      "  try { await promise; } catch { return null; }",
      "  try { await promise; } catch { return []; }",
      "  // 非検出: 処理のある catch（ログ出力・再送出・条件分岐・import 関数）",
      "  await promise.catch((error) => { log(error); return null; });",
      "  await promise.catch((error) => log(error));",
      "  await promise.catch((error) => void log(error));",
      "  await promise.catch(importedNoop);",
      "  try { await promise; } catch (error) { log(error); }",
      "  try { await promise; } catch (error) { throw error; }",
      "  try { await promise; } catch { if (flag) { return null; } }",
      "  // 非検出: 文字列とコメント",
      "  const text = \"promise.catch(() => undefined); try {} catch { return null; }\";",
      "  // promise.catch(() => false)",
      "  return text;",
      "}",
      "",
    ].join("\n"),
    "features/sample/other.ts": "export const importedNoop = () => null;\n",
    "features/sample/silent.spec.ts": [
      "export async function spec(promise: Promise<void>) {",
      "  await promise.catch(() => undefined);",
      "  try { await promise; } catch { return null; }",
      "}",
      "",
    ].join("\n"),
    "test/helper.ts": [
      "export async function helper(promise: Promise<void>) {",
      "  await promise.catch(() => false);",
      "}",
      "",
    ].join("\n"),
    "vendor/external.ts": [
      "export async function vendor(promise: Promise<void>) {",
      "  await promise.catch(() => null);",
      "  try { await promise; } catch {}",
      "}",
      "",
    ].join("\n"),
  });

  const metrics = collectRatchetMetrics(root);
  assert.deepEqual(metrics.errors, []);
  assert.deepEqual(metrics.snapshot.silentCatches, {
    "features/sample/silent.ts": 17,
  });
  assert.equal(summarizeSnapshotTotals(metrics.snapshot).silentCatches, 17);
});

test("configKeys starts from core/config.ts envShape and fails on non-object, computed keys, or missing envShape", async () => {
  const root = await makeTree("config-keys", {
    "core/configSchemaBase.ts": [
      "const more = { B_KEY: \"b\" };",
      "export const baseEnvShape = {",
      "  A_KEY: \"a\",",
      "  ...more,",
      "};",
      "",
    ].join("\n"),
    "core/config.ts": [
      "import { baseEnvShape } from \"./configSchemaBase.js\";",
      "const localExtra = { C_KEY: \"c\", A_KEY: \"dup\" };",
      "const envShape = {",
      "  ...baseEnvShape,",
      "  ...localExtra,",
      "  DIRECT_KEY: \"d\",",
      "};",
      "export { envShape };",
      "",
    ].join("\n"),
  });

  const metrics = collectRatchetMetrics(root);
  assert.deepEqual(metrics.errors, []);
  assert.deepEqual(metrics.snapshot.configKeys, ["A_KEY", "B_KEY", "C_KEY", "DIRECT_KEY"]);

  const failureCases = [
    {
      name: "extend-and-strict",
      files: {
        "core/configSchemaBad.ts": "export const badShape = z.object({ A: 1 }).extend({ B: 1 }).strict();\n",
        "core/config.ts": "import { badShape } from \"./configSchemaBad.js\";\nconst envShape = { ...badShape };\nexport { envShape };\n",
      },
      pattern: /オブジェクトリテラルではありません/u,
    },
    {
      name: "object-freeze",
      files: {
        "core/configSchemaFreeze.ts": "export const freezeShape = Object.freeze({ A: 1 });\n",
        "core/config.ts": "import { freezeShape } from \"./configSchemaFreeze.js\";\nconst envShape = { ...freezeShape };\nexport { envShape };\n",
      },
      pattern: /オブジェクトリテラルではありません/u,
    },
    {
      name: "computed-key",
      files: {
        "core/config.ts": "const envShape = { [\"A\" + \"B\"]: 1 };\nexport { envShape };\n",
      },
      pattern: /計算されたキー/u,
    },
    {
      name: "disallowed-import-spread",
      files: {
        "core/other.ts": "export const otherShape = { A: 1 };\n",
        "core/config.ts": "import { otherShape } from \"./other.js\";\nconst envShape = { ...otherShape };\nexport { envShape };\n",
      },
      pattern: /解決できません/u,
    },
    {
      name: "missing-env-shape",
      files: {
        "core/config.ts": "export const somethingElse = 1;\n",
      },
      pattern: /envShape の定義が見つかりません/u,
    },
    {
      name: "missing-config-file",
      files: {
        "features/sample/a.ts": "export const a = 1;\n",
      },
      includeDefaultConfig: false,
      pattern: /core\/config\.ts が見つからない/u,
    },
  ];

  for (const testCase of failureCases) {
    const badRoot = await makeTree(`config-fail-${testCase.name}`, testCase.files, {
      includeDefaultConfig: testCase.includeDefaultConfig ?? true,
    });
    const baselinePath = await makeBaseline(`config-fail-${testCase.name}`, {
      productionUnsafeCasts: {},
      testUnsafeCasts: {},
      silentCatches: {},
      configKeys: [],
    });
    const result = runRatchetCheck({ srcRoot: badRoot, baselinePath });
    assert.equal(result.exitCode, 1, `expected failure for ${testCase.name}`);
    assert.match(result.stderr.join("\n"), testCase.pattern);
  }
});

test("per-file baseline reports only increased files, rejects decreases, and merges two parallel PR reductions cleanly", async () => {
  const root = await makeTree("per-file", {
    "features/a/one.ts": [
      "export const a1 = 1 as never;",
      "export const a2 = 2 as never;",
      "",
    ].join("\n"),
    "features/b/two.ts": [
      "export const b1 = 1 as never;",
      "",
    ].join("\n"),
    "core/config.ts": "const envShape = { BOT_TOKEN: \"x\" };\nexport { envShape };\n",
  });

  const exactBaseline = await makeBaseline("exact", {
    productionUnsafeCasts: {
      "features/a/one.ts": 2,
      "features/b/two.ts": 1,
    },
    testUnsafeCasts: {},
    silentCatches: {},
    configKeys: ["BOT_TOKEN"],
  });
  const exactResult = runRatchetCheck({ srcRoot: root, baselinePath: exactBaseline });
  assert.equal(exactResult.exitCode, 0, exactResult.stderr.join("\n"));

  // one.ts だけ増えた場合、two.ts の該当行は出さず one.ts だけを表示する。
  const overBaseline = await makeBaseline("over", {
    productionUnsafeCasts: {
      "features/a/one.ts": 1,
      "features/b/two.ts": 1,
    },
    testUnsafeCasts: {},
    silentCatches: {},
    configKeys: ["BOT_TOKEN"],
  });
  const overResult = runRatchetCheck({ srcRoot: root, baselinePath: overBaseline });
  assert.equal(overResult.exitCode, 1);
  const overStderr = overResult.stderr.join("\n");
  assert.match(overStderr, /features\/a\/one\.ts: 基準 1 \/ 実測 2/u);
  assert.match(overStderr, /features\/a\/one\.ts:1/u);
  assert.doesNotMatch(overStderr, /features\/b\/two\.ts/u);

  // 減った場合は終了コード 1 で --update を案内する。
  const underBaseline = await makeBaseline("under", {
    productionUnsafeCasts: {
      "features/a/one.ts": 3,
      "features/b/two.ts": 1,
    },
    testUnsafeCasts: {},
    silentCatches: {},
    configKeys: ["BOT_TOKEN"],
  });
  const underResult = runRatchetCheck({ srcRoot: root, baselinePath: underBaseline });
  assert.equal(underResult.exitCode, 1);
  const underStderr = underResult.stderr.join("\n");
  assert.match(underStderr, /基準値を下げてください/u);
  assert.match(underStderr, /node scripts\/check-ratchet\.mjs --update/u);

  // 並行する2つの PR が別ファイル（one.ts と two.ts）をそれぞれ1件ずつ減らした基準を
  // 合わせると、両方の変更をマージした後の実測と一致して成功する。
  const mergedRoot = await makeTree("parallel-pr-merged", {
    "features/a/one.ts": "export const a1 = 1 as never;\n",
    "features/b/two.ts": "export const b1 = 1;\n",
    "core/config.ts": "const envShape = { BOT_TOKEN: \"x\" };\nexport { envShape };\n",
  });
  const mergedBaseline = await makeBaseline("parallel-pr-merged", {
    productionUnsafeCasts: {
      "features/a/one.ts": 1,
    },
    testUnsafeCasts: {},
    silentCatches: {},
    configKeys: ["BOT_TOKEN"],
  });
  const mergedResult = runRatchetCheck({ srcRoot: mergedRoot, baselinePath: mergedBaseline });
  assert.equal(mergedResult.exitCode, 0, mergedResult.stderr.join("\n"));
});

test("--update allows total-neutral moves and configKey renames, lowers totals, and refuses any total increase", async () => {
  const root = await makeTree("update", {
    "features/moved/app.ts": "export const value = 1 as never;\n",
    "core/config.ts": "const envShape = { NEW_TOKEN: \"x\" };\nexport { envShape };\n",
  });

  // ファイル移動（合計 1 -> 1）と環境変数キーの改名（合計 1 -> 1）、別指標の減少（1 -> 0）は --update で許可。
  const moveAndRenameBaseline = await makeBaseline("update-move-rename", {
    productionUnsafeCasts: {
      "features/old/app.ts": 1,
    },
    testUnsafeCasts: {},
    silentCatches: {
      "features/old/app.ts": 1,
    },
    configKeys: ["OLD_TOKEN"],
  });
  const updateCli = spawnSync(
    process.execPath,
    [scriptPath, "--update", "--src", root, "--baseline", moveAndRenameBaseline],
    { encoding: "utf8" },
  );
  assert.equal(updateCli.status, 0, updateCli.stderr);
  assert.deepEqual(JSON.parse(await readFile(moveAndRenameBaseline, "utf8")), {
    productionUnsafeCasts: {
      "features/moved/app.ts": 1,
    },
    testUnsafeCasts: {},
    silentCatches: {},
    configKeys: ["NEW_TOKEN"],
  });

  // 1つでも指標の合計が増えていれば（別指標が減っていても）何も書かずに失敗する。
  const increasedTotalContent = `${JSON.stringify({
    productionUnsafeCasts: {},
    testUnsafeCasts: {},
    silentCatches: {
      "features/old/app.ts": 5,
    },
    configKeys: ["NEW_TOKEN"],
  }, null, 2)}\n`;
  const increasedTotalBaseline = await makeBaseline("update-reject", increasedTotalContent);
  const rejectCli = spawnSync(
    process.execPath,
    [scriptPath, "--update", "--src", root, "--baseline", increasedTotalBaseline],
    { encoding: "utf8" },
  );
  assert.equal(rejectCli.status, 1);
  assert.match(rejectCli.stderr, /productionUnsafeCasts/u);
  assert.equal(await readFile(increasedTotalBaseline, "utf8"), increasedTotalContent);
});

test("missing, broken, or incomplete baseline files fail without succeeding silently", async () => {
  const root = await makeTree("invalid-baseline", {
    "features/sample/app.ts": "export const ok = 1;\n",
  });

  const missingPath = join(base, "does-not-exist-baseline.json");
  assert.equal(runRatchetCheck({ srcRoot: root, baselinePath: missingPath }).exitCode, 1);
  assert.equal(
    runRatchetCheck({ srcRoot: root, baselinePath: missingPath, update: true }).exitCode,
    1,
  );

  const brokenPath = await makeBaseline("broken", "{ not valid json");
  assert.equal(runRatchetCheck({ srcRoot: root, baselinePath: brokenPath }).exitCode, 1);

  const incompletePath = await makeBaseline("incomplete", {
    productionUnsafeCasts: {},
    testUnsafeCasts: {},
    silentCatches: {},
  });
  const incompleteResult = runRatchetCheck({ srcRoot: root, baselinePath: incompletePath });
  assert.equal(incompleteResult.exitCode, 1);
  assert.match(incompleteResult.stderr.join("\n"), /configKeys/u);

  const zeroEntryPath = await makeBaseline("zero-entry", {
    productionUnsafeCasts: { "features/sample/app.ts": 0 },
    testUnsafeCasts: {},
    silentCatches: {},
    configKeys: [],
  });
  assert.equal(runRatchetCheck({ srcRoot: root, baselinePath: zeroEntryPath }).exitCode, 1);
});

test("check-ratchet.mjs still runs when invoked through a junction/symlinked directory", async () => {
  const linkedScripts = join(base, "linked-scripts");
  await symlink(
    resolve(import.meta.dirname),
    linkedScripts,
    process.platform === "win32" ? "junction" : "dir",
  );
  try {
    const root = await makeTree("junction-src", {
      "features/sample/app.ts": "export const value = 1 as never;\n",
    });
    const baselinePath = await makeBaseline("junction", {
      productionUnsafeCasts: {},
      testUnsafeCasts: {},
      silentCatches: {},
      configKeys: [],
    });
    const linkedScript = join(linkedScripts, "check-ratchet.mjs");
    const result = spawnSync(
      process.execPath,
      [linkedScript, "--src", root, "--baseline", baselinePath],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /features\/sample\/app\.ts: 基準 0 \/ 実測 1/u);
  } finally {
    await rm(linkedScripts, { recursive: true, force: true });
  }
});
