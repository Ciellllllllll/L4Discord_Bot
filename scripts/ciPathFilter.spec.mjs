import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { allTrueFlags, classifyChangedPaths, formatGithubOutputs } from "./ciPathFilter.mjs";

// CI のパスフィルタリングで、変更ファイルからジョブの実行フラグを正しく決められるか確かめる。

const SCRIPT_PATH = fileURLToPath(new URL("./ciPathFilter.mjs", import.meta.url));

// テスト用に、指定したフラグだけを true にした期待値を作る。
function expectedFlags(overrides = {}) {
  return {
    bot: false,
    japaneseWorker: false,
    mediaWorker: false,
    scripts: false,
    docker: false,
    ...overrides,
  };
}

test("変更ファイル一覧が空なら、取りこぼしを防ぐため全ジョブを動かす", () => {
  assert.deepEqual(classifyChangedPaths([]), allTrueFlags());
  assert.deepEqual(classifyChangedPaths(["", "  "]), allTrueFlags());
});

test("ドキュメントと .gitignore だけの変更では、全ジョブを動かさない", () => {
  const documentationPaths = [
    ["docs/maintainability-redesign.md"],
    ["README.md", "AGENTS.md", "ARCHITECTURE.md", "CLAUDE.md", "GEMINI.md"],
    [".gitignore"],
  ];
  for (const paths of documentationPaths) {
    assert.deepEqual(classifyChangedPaths(paths), expectedFlags(), paths.join(", "));
  }
});

test("共通設定と判定スクリプトの変更では、全ジョブを動かす", () => {
  const commonConfigPaths = [
    ".dockerignore",
    ".env.example",
    ".gitattributes",
    ".github/workflows/ci.yml",
    ".mise.toml",
    "docker-compose.yml",
    "scripts/ciPathFilter.mjs",
    "scripts/ciPathFilter.spec.mjs",
  ];
  for (const path of commonConfigPaths) {
    assert.deepEqual(classifyChangedPaths([path]), allTrueFlags(), path);
  }
});

test("Bot 本体と本番イメージに影響する変更では、Bot と Docker のジョブを動かす", () => {
  const botAndDockerPaths = [
    "src/index.ts",
    "src/docs/x.ts",
    "src/features/reminders/reminderScheduler.ts",
    "assets/fonts/NotoSansJP-Bold.otf",
    "Bokete.json",
    "Dockerfile",
    "package-lock.json",
    "package.json",
    "prompt.txt",
    "tsconfig.json",
  ];
  for (const path of botAndDockerPaths) {
    assert.deepEqual(
      classifyChangedPaths([path]),
      expectedFlags({ bot: true, docker: true }),
      path,
    );
  }
});

test("Bot の検査だけに影響する変更では、Bot のジョブだけを動かす", () => {
  const botOnlyPaths = [
    "docs/open-client/index.html",
    "docker-compose.test.yml",
    "eslint.config.js",
    "scripts/check-boundaries.mjs",
    "scripts/ratchet-baseline.json",
  ];
  for (const path of botOnlyPaths) {
    assert.deepEqual(classifyChangedPaths([path]), expectedFlags({ bot: true }), path);
  }
});

test("日本語ワーカーと動画ワーカーの変更では、それぞれのジョブだけを動かす", () => {
  assert.deepEqual(
    classifyChangedPaths(["workers/japanese-worker/main.go"]),
    expectedFlags({ japaneseWorker: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["workers/media-worker/src/index.ts"]),
    expectedFlags({ mediaWorker: true }),
  );
});

test("配備スクリプトの変更では、スクリプトのテストだけを動かす", () => {
  assert.deepEqual(
    classifyChangedPaths(["scripts/deploy-bot-release.sh"]),
    expectedFlags({ scripts: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["scripts/deploy-bot-release.spec.sh"]),
    expectedFlags({ scripts: true }),
  );
});

test("複数の領域にまたがる変更では、先頭パスの分類で打ち切らず必要なジョブのフラグを合わせる", () => {
  assert.deepEqual(
    classifyChangedPaths([
      "workers/japanese-worker/main.go",
      "scripts/deploy-bot-release.sh",
      "docs/guide.md",
    ]),
    expectedFlags({ japaneseWorker: true, scripts: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["README.md", "src/index.ts"]),
    expectedFlags({ bot: true, docker: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["scripts/alerts.spec.sh", "workers/japanese-worker/main.go"]),
    expectedFlags({ japaneseWorker: true, scripts: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["eslint.config.js", "workers/media-worker/src/index.ts"]),
    expectedFlags({ bot: true, mediaWorker: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["docs/open-client/index.html", "scripts/alerts.spec.sh"]),
    expectedFlags({ bot: true, scripts: true }),
  );
  assert.deepEqual(
    classifyChangedPaths([
      "src/index.ts",
      "workers/japanese-worker/main.go",
      "workers/media-worker/src/index.ts",
      "scripts/deploy-bot-release.sh",
    ]),
    allTrueFlags(),
  );
});

test("移動元と移動先の両方のパスを渡した場合は、両方のパスを見て必要なジョブを決める", () => {
  assert.deepEqual(
    classifyChangedPaths(["src/a.ts", "docs/a.md"]),
    expectedFlags({ bot: true, docker: true }),
  );
});

test("ワーカーや docs/open-client 配下は .md より優先し、scripts/ のサブディレクトリは直下の判定に含めない", () => {
  assert.deepEqual(
    classifyChangedPaths(["workers/japanese-worker/README.md"]),
    expectedFlags({ japaneseWorker: true }),
  );
  assert.deepEqual(
    classifyChangedPaths(["docs/open-client/README.md"]),
    expectedFlags({ bot: true }),
  );
  assert.deepEqual(classifyChangedPaths(["scripts/sub/x.sh"]), allTrueFlags());
  assert.deepEqual(classifyChangedPaths(["scripts/sub/x.mjs"]), allTrueFlags());
});

test("分類していない未知のパスでは、取りこぼしを防ぐため全ジョブを動かす", () => {
  const unknownPaths = [
    "unknown.txt",
    "docs/notes/design.txt",
    "deploy/systemd/l4-bot-health-check.service",
    "deploy/x.sh",
    "workers/other-worker/main.go",
    "scripts/pull-backups.ps1",
    "scripts/unknown.json",
    "scripts/a.sh.txt",
    "scripts/a.mjs.txt",
    "other/scripts/a.sh",
    "other/scripts/a.mjs",
    ".github/workflows/deploy-release.yml",
    "foo.md.ts",
  ];
  for (const path of unknownPaths) {
    assert.deepEqual(classifyChangedPaths([path]), allTrueFlags(), path);
  }
});

test("GitHub Actions の出力キーへ変換すると、ワークフローが読む名前になる", () => {
  assert.equal(
    formatGithubOutputs(allTrueFlags()),
    [
      "bot=true",
      "japanese_worker=true",
      "media_worker=true",
      "scripts=true",
      "docker=true",
    ].join("\n"),
  );
  assert.equal(
    formatGithubOutputs(expectedFlags()),
    [
      "bot=false",
      "japanese_worker=false",
      "media_worker=false",
      "scripts=false",
      "docker=false",
    ].join("\n"),
  );
  const singleFlagCases = [
    ["bot", expectedFlags({ bot: true })],
    ["japanese_worker", expectedFlags({ japaneseWorker: true })],
    ["media_worker", expectedFlags({ mediaWorker: true })],
    ["scripts", expectedFlags({ scripts: true })],
    ["docker", expectedFlags({ docker: true })],
  ];
  for (const [trueKey, flags] of singleFlagCases) {
    const expected = ["bot", "japanese_worker", "media_worker", "scripts", "docker"]
      .map((key) => `${key}=${key === trueKey ? "true" : "false"}`)
      .join("\n");
    assert.equal(formatGithubOutputs(flags), expected, trueKey);
  }
});

test("CLI は標準入力のパス一覧を GitHub 出力形式で返す", () => {
  const fromStdin = spawnSync(process.execPath, [SCRIPT_PATH], {
    input: "docs/guide.md\n",
    encoding: "utf8",
  });
  assert.equal(fromStdin.status, 0, fromStdin.stderr);
  assert.equal(
    fromStdin.stdout,
    [
      "bot=false",
      "japanese_worker=false",
      "media_worker=false",
      "scripts=false",
      "docker=false",
      "",
    ].join("\n"),
  );

  const fromMultiLine = spawnSync(process.execPath, [SCRIPT_PATH], {
    input: "docs/guide.md\nsrc/index.ts\n",
    encoding: "utf8",
  });
  assert.equal(fromMultiLine.status, 0, fromMultiLine.stderr);
  assert.equal(
    fromMultiLine.stdout,
    [
      "bot=true",
      "japanese_worker=false",
      "media_worker=false",
      "scripts=false",
      "docker=true",
      "",
    ].join("\n"),
  );
});
