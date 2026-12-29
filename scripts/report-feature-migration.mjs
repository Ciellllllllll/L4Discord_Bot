#!/usr/bin/env node
// 機能モジュールへの移行状況を表示する。
// src/features/ のディレクトリ数と、src/bot/features.ts から import されている機能を比べる。
// 移行が増えたかどうかを CI のログで確認するための表示で、検査の成否には使わない。

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SRC_ROOT = resolve(import.meta.dirname, "..", "src");
const FEATURE_IMPORT_PATTERN = /(?:from\s+|import\s*)["']\.\.\/features\/([^/"']+)\//g;

// src/features/ 内の機能ディレクトリ数と、src/bot/features.ts に登録済みの機能数を集計する。
export function countFeatureMigration({ srcRoot = DEFAULT_SRC_ROOT } = {}) {
  const featuresDir = join(srcRoot, "features");
  const featuresFile = join(srcRoot, "bot", "features.ts");

  const featureDirectories = existsSync(featuresDir)
    ? readdirSync(featuresDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
    : [];
  const source = existsSync(featuresFile)
    ? readFileSync(featuresFile, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
    : "";

  const importedFeatures = new Set();
  for (const match of source.matchAll(FEATURE_IMPORT_PATTERN)) {
    importedFeatures.add(match[1]);
  }

  const total = featureDirectories.length;
  const migrated = featureDirectories.filter((name) => importedFeatures.has(name)).length;
  return { migrated, remaining: total - migrated, total };
}

// CLI エントリポイント。
function main() {
  const srcRoot = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_SRC_ROOT;
  const { migrated, remaining, total } = countFeatureMigration({ srcRoot });
  console.log(`feature-migration: registered=${migrated}, remaining_dirs=${remaining} (total_dirs=${total})`);
}

// junction / symlink 経由で起動されると import.meta.url と process.argv[1] の文字列は
// 一致しない。実体パス同士を比べて、CLI として起動されたときだけ main() を走らせる。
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
  main();
}
