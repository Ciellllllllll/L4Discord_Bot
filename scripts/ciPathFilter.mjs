#!/usr/bin/env node
// CI で変更されたファイルから、実行するジョブの組み合わせを決める。
//
// 分からないパスや共通設定が変わったときは、漏れを防ぐため全ジョブを動かす。
// 判定は純粋な関数に分け、ワークフロー側からは CLI として呼ぶ。

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ALL_FALSE = Object.freeze({
  bot: false,
  japaneseWorker: false,
  mediaWorker: false,
  scripts: false,
  docker: false,
});

// どのジョブにも影響する共通設定や、判定自体を変えるファイル。
const COMMON_CONFIG_PATHS = new Set([
  ".dockerignore",
  ".env.example",
  ".gitattributes",
  ".github/workflows/ci.yml",
  ".mise.toml",
  "docker-compose.yml",
  "scripts/ciPathFilter.mjs",
  "scripts/ciPathFilter.spec.mjs",
]);

const ROOT_DOCUMENTATION_PATHS = new Set([".gitignore"]);

// Bot と本番イメージの両方に影響するファイル。
const BOT_AND_DOCKER_PATHS = new Set([
  "Bokete.json",
  "Dockerfile",
  "package-lock.json",
  "package.json",
  "prompt.txt",
  "tsconfig.json",
]);

// Bot の検査だけに影響するファイル。
const BOT_ONLY_PATHS = new Set([
  "docker-compose.test.yml",
  "eslint.config.js",
  "scripts/ratchet-baseline.json",
]);

// 文書ファイルかどうかを判定する。
// docs/ 配下でも .md 以外のファイルは、テスト対象などで使われる可能性があるため
// 文書として扱わず、安全側で全ジョブを動かす。
function isDocumentationPath(filePath) {
  return (
    filePath.endsWith(".md")
    || ROOT_DOCUMENTATION_PATHS.has(filePath)
  );
}

// すべてのジョブを動かす場合のフラグを返す。
export function allTrueFlags() {
  return {
    bot: true,
    japaneseWorker: true,
    mediaWorker: true,
    scripts: true,
    docker: true,
  };
}

// 変更されたファイルの一覧から、ジョブごとの実行フラグを返す。
export function classifyChangedPaths(rawPaths) {
  const changedPaths = rawPaths.filter((filePath) => filePath.length > 0);
  if (changedPaths.length === 0) {
    return allTrueFlags();
  }

  const flags = { ...ALL_FALSE };
  for (const filePath of changedPaths) {
    if (COMMON_CONFIG_PATHS.has(filePath)) {
      return allTrueFlags();
    }

    // クライアント画面のテストが HTML を読むため、src/ と同様に Bot の検査で扱う。
    if (filePath.startsWith("docs/open-client/")) {
      flags.bot = true;
      continue;
    }

    if (
      BOT_AND_DOCKER_PATHS.has(filePath)
      || filePath.startsWith("src/")
      || filePath.startsWith("assets/")
    ) {
      flags.bot = true;
      flags.docker = true;
      continue;
    }

    if (BOT_ONLY_PATHS.has(filePath) || /^scripts\/[^/]+\.mjs$/u.test(filePath)) {
      flags.bot = true;
      continue;
    }

    if (filePath.startsWith("workers/japanese-worker/")) {
      flags.japaneseWorker = true;
      continue;
    }

    if (filePath.startsWith("workers/media-worker/")) {
      flags.mediaWorker = true;
      continue;
    }

    if (/^scripts\/[^/]+\.sh$/u.test(filePath)) {
      flags.scripts = true;
      continue;
    }

    if (isDocumentationPath(filePath)) {
      continue;
    }

    // 分類していないパスは、取りこぼしを防ぐため全ジョブを動かす。
    return allTrueFlags();
  }

  return flags;
}

// GitHub Actions の GITHUB_OUTPUT へ書き込む形式（key=value の行）に変換する。
export function formatGithubOutputs(flags) {
  return [
    `bot=${flags.bot ? "true" : "false"}`,
    `japanese_worker=${flags.japaneseWorker ? "true" : "false"}`,
    `media_worker=${flags.mediaWorker ? "true" : "false"}`,
    `scripts=${flags.scripts ? "true" : "false"}`,
    `docker=${flags.docker ? "true" : "false"}`,
  ].join("\n");
}

// 標準入力のパス一覧を読み、GITHUB_OUTPUT 形式で書き出す。
function runCli() {
  const input = readFileSync(0, "utf8");
  const flags = classifyChangedPaths(input.split(/\r?\n/u));
  process.stdout.write(`${formatGithubOutputs(flags)}\n`);
}

// junction / symlink 経由で起動されても、CLI として実行されたときだけ main を走らせる。
function invokedAsCli() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedAsCli()) {
  runCli();
}
