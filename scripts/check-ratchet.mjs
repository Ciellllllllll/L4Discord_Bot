#!/usr/bin/env node
// コードベースの悪化を止めるラチェット検査。
//
// 既存の違反は直さず、ファイル別の件数・環境変数キー一覧を基準（scripts/ratchet-baseline.json）
// と比較する。合計値ではなくファイル別に持つことで、並行する PR がそれぞれ別ファイルを減らしても
// Git マージ後に合計がずれて master の CI が壊れるのを防ぐ。

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectRatchetMetrics,
  compareStrings,
  DEFAULT_SRC_ROOT,
  FILE_COUNT_METRIC_KEYS,
  METRIC_KEYS,
} from "./ratchetMetrics.mjs";

const DEFAULT_BASELINE_PATH = resolve(import.meta.dirname, "ratchet-baseline.json");

export { collectRatchetMetrics, FILE_COUNT_METRIC_KEYS, METRIC_KEYS };

// ファイル別件数マップの合計値を計算する。
function sumFileCounts(fileCounts) {
  let total = 0;
  for (const count of Object.values(fileCounts)) {
    total += count;
  }
  return total;
}

// 指標ごとの合計値をまとめたオブジェクトを返す。
export function summarizeSnapshotTotals(snapshot) {
  return {
    productionUnsafeCasts: sumFileCounts(snapshot.productionUnsafeCasts),
    testUnsafeCasts: sumFileCounts(snapshot.testUnsafeCasts),
    silentCatches: sumFileCounts(snapshot.silentCatches),
    configKeys: snapshot.configKeys.length,
  };
}

// ファイル別件数マップを検証し、キーを昇順にそろえた新しいオブジェクトを返す。
function validateFileCountMap(rawValue, metricKey, baselinePath) {
  if (rawValue === null || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error(`基準ファイルの指標 "${metricKey}" はオブジェクトである必要があります (${baselinePath})`);
  }

  const normalized = {};
  const entries = Object.entries(rawValue).sort(([left], [right]) => compareStrings(left, right));
  for (const [filePath, count] of entries) {
    if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) {
      throw new Error(
        `基準ファイルの "${metricKey}.${filePath}" は 1 以上の整数である必要があります (${baselinePath})`,
      );
    }
    normalized[filePath] = count;
  }

  return normalized;
}

// configKeys の配列を検証し、重複なしの昇順配列にして返す。
function validateConfigKeys(rawValue, baselinePath) {
  if (!Array.isArray(rawValue)) {
    throw new Error(`基準ファイルの指標 "configKeys" は文字列配列である必要があります (${baselinePath})`);
  }

  const seen = new Set();
  for (const item of rawValue) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error(`基準ファイルの "configKeys" に不正な要素があります (${baselinePath})`);
    }
    if (seen.has(item)) {
      throw new Error(`基準ファイルの "configKeys" に重複したキー "${item}" があります (${baselinePath})`);
    }
    seen.add(item);
  }

  return [...seen].sort(compareStrings);
}

// 基準値 JSON を読み込み、形式と必須指標を検証する。
export function loadBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  let rawText;
  try {
    rawText = readFileSync(baselinePath, "utf8");
  } catch (error) {
    throw new Error(`基準ファイルを読めません (${baselinePath}): ${error.message}`, { cause: error });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `基準ファイルの JSON が壊れています (${baselinePath}): ${error.message}`,
      { cause: error },
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`基準ファイルは JSON オブジェクトである必要があります (${baselinePath})`);
  }

  const baseline = {};
  for (const key of FILE_COUNT_METRIC_KEYS) {
    if (!Object.hasOwn(parsed, key)) {
      throw new Error(`基準ファイルに指標 "${key}" がありません (${baselinePath})`);
    }
    baseline[key] = validateFileCountMap(parsed[key], key, baselinePath);
  }

  if (!Object.hasOwn(parsed, "configKeys")) {
    throw new Error(`基準ファイルに指標 "configKeys" がありません (${baselinePath})`);
  }
  baseline.configKeys = validateConfigKeys(parsed.configKeys, baselinePath);

  return baseline;
}

// ファイル別件数マップの差分（増えたファイル・減ったファイル）を算出する。
function diffFileCountMap(actualMap, baselineMap) {
  const allFiles = new Set([...Object.keys(baselineMap), ...Object.keys(actualMap)]);
  const sortedFiles = [...allFiles].sort(compareStrings);
  const increased = [];
  const decreased = [];

  for (const file of sortedFiles) {
    const limit = baselineMap[file] ?? 0;
    const actual = actualMap[file] ?? 0;
    if (actual > limit) {
      increased.push({ file, limit, actual });
    } else if (actual < limit) {
      decreased.push({ file, limit, actual });
    }
  }

  return { increased, decreased };
}

// configKeys（キー名一覧）の差分（増えたキー・減ったキー）を算出する。
function diffConfigKeys(actualKeys, baselineKeys) {
  const baselineSet = new Set(baselineKeys);
  const actualSet = new Set(actualKeys);
  const added = actualKeys.filter((key) => !baselineSet.has(key));
  const removed = baselineKeys.filter((key) => !actualSet.has(key));
  return { added, removed };
}

// スナップショットと基準値を比較し、ファイル別差分・キー差分・合計差分を返す。
export function compareWithBaseline(snapshot, baseline) {
  const actualTotals = summarizeSnapshotTotals(snapshot);
  const baselineTotals = summarizeSnapshotTotals(baseline);
  const fileDiffs = {};
  const totalIncreased = [];

  for (const key of FILE_COUNT_METRIC_KEYS) {
    fileDiffs[key] = diffFileCountMap(snapshot[key], baseline[key]);
    if (actualTotals[key] > baselineTotals[key]) {
      totalIncreased.push({ key, limit: baselineTotals[key], actual: actualTotals[key] });
    }
  }

  const configDiff = diffConfigKeys(snapshot.configKeys, baseline.configKeys);
  if (actualTotals.configKeys > baselineTotals.configKeys) {
    totalIncreased.push({
      key: "configKeys",
      limit: baselineTotals.configKeys,
      actual: actualTotals.configKeys,
    });
  }

  const hasAnyDiff = FILE_COUNT_METRIC_KEYS.some(
    (key) => fileDiffs[key].increased.length > 0 || fileDiffs[key].decreased.length > 0,
  ) || configDiff.added.length > 0 || configDiff.removed.length > 0;

  return {
    actualTotals,
    baselineTotals,
    fileDiffs,
    configDiff,
    totalIncreased,
    hasAnyDiff,
  };
}

// 増えたファイルや追加された configKeys の詳細メッセージを stderr 配列に追記する。
function appendIncreasedDetails(stderr, comparison, metrics) {
  for (const key of FILE_COUNT_METRIC_KEYS) {
    const { increased } = comparison.fileDiffs[key];
    if (increased.length === 0) {
      continue;
    }

    stderr.push(
      `  - ${key} (合計: 基準 ${comparison.baselineTotals[key]} / 実測 ${comparison.actualTotals[key]})`,
    );
    const locationsByFile = metrics.locationsByMetric[key];
    for (const item of increased) {
      stderr.push(`      ${item.file}: 基準 ${item.limit} / 実測 ${item.actual}`);
      for (const location of locationsByFile.get(item.file) ?? []) {
        stderr.push(`        ${location}`);
      }
    }
  }

  if (comparison.configDiff.added.length > 0) {
    stderr.push(
      `  - configKeys (合計: 基準 ${comparison.baselineTotals.configKeys} / 実測 ${comparison.actualTotals.configKeys})`,
    );
    for (const keyName of comparison.configDiff.added) {
      const location = metrics.configKeyLocations.get(keyName) ?? "";
      stderr.push(`      + ${keyName} (${location})`);
    }
  }
}

// 減ったファイルや削除された configKeys の詳細メッセージを stderr 配列に追記する。
function appendDecreasedDetails(stderr, comparison) {
  for (const key of FILE_COUNT_METRIC_KEYS) {
    const { decreased } = comparison.fileDiffs[key];
    if (decreased.length === 0) {
      continue;
    }

    stderr.push(
      `  - ${key} (合計: 基準 ${comparison.baselineTotals[key]} / 実測 ${comparison.actualTotals[key]})`,
    );
    for (const item of decreased) {
      stderr.push(`      ${item.file}: 基準 ${item.limit} / 実測 ${item.actual}`);
    }
  }

  if (comparison.configDiff.removed.length > 0) {
    stderr.push(
      `  - configKeys (合計: 基準 ${comparison.baselineTotals.configKeys} / 実測 ${comparison.actualTotals.configKeys})`,
    );
    for (const keyName of comparison.configDiff.removed) {
      stderr.push(`      - ${keyName}`);
    }
  }
}

// ラチェット検査または --update を実行し、終了コードと出力メッセージを返す。
export function runRatchetCheck({
  srcRoot = DEFAULT_SRC_ROOT,
  baselinePath = DEFAULT_BASELINE_PATH,
  update = false,
} = {}) {
  let baseline;
  try {
    baseline = loadBaseline(baselinePath);
  } catch (error) {
    return {
      exitCode: 1,
      stdout: [],
      stderr: [`check-ratchet: ${error.message}`],
      updated: false,
    };
  }

  const metrics = collectRatchetMetrics(srcRoot);
  if (metrics.errors.length > 0) {
    return {
      exitCode: 1,
      stdout: [],
      stderr: [
        "check-ratchet: 解析できない記述が見つかりました",
        ...metrics.errors.map((message) => `  - ${message}`),
      ],
      updated: false,
    };
  }

  const comparison = compareWithBaseline(metrics.snapshot, baseline);
  const stdout = [];
  const stderr = [];

  if (update) {
    // 移動・分割やキー改名（合計が同じか減る変更）は --update で許可し、
    // 指標の合計が1つでも増えている場合は何も書かずに拒否する。
    if (comparison.totalIncreased.length > 0) {
      stderr.push("check-ratchet: 合計が増えている指標があるため --update できません");
      appendIncreasedDetails(stderr, comparison, metrics);
      return { exitCode: 1, stdout, stderr, updated: false };
    }

    if (!comparison.hasAnyDiff) {
      const summary = METRIC_KEYS.map((key) => `${key}=${comparison.actualTotals[key]}`).join(", ");
      stdout.push(`check-ratchet: 基準値は最新です (${summary})`);
      return { exitCode: 0, stdout, stderr, updated: false };
    }

    writeFileSync(baselinePath, `${JSON.stringify(metrics.snapshot, null, 2)}\n`, "utf8");
    stdout.push("check-ratchet: 基準値を更新しました");
    for (const key of METRIC_KEYS) {
      if (comparison.baselineTotals[key] !== comparison.actualTotals[key]) {
        stdout.push(`  - ${key}: ${comparison.baselineTotals[key]} -> ${comparison.actualTotals[key]}`);
      }
    }
    return { exitCode: 0, stdout, stderr, updated: true };
  }

  const hasIncreased = FILE_COUNT_METRIC_KEYS.some(
    (key) => comparison.fileDiffs[key].increased.length > 0,
  ) || comparison.configDiff.added.length > 0;
  const hasDecreased = FILE_COUNT_METRIC_KEYS.some(
    (key) => comparison.fileDiffs[key].decreased.length > 0,
  ) || comparison.configDiff.removed.length > 0;

  if (hasIncreased) {
    stderr.push("check-ratchet: 基準より増えている箇所があります");
    appendIncreasedDetails(stderr, comparison, metrics);
    if (hasDecreased) {
      stderr.push("  （あわせて減少した箇所）");
      appendDecreasedDetails(stderr, comparison);
    }
    if (comparison.totalIncreased.length === 0) {
      stderr.push("  （合計が増えていない移動・改名の場合は `node scripts/check-ratchet.mjs --update` で更新できます）");
    }
    return { exitCode: 1, stdout, stderr, updated: false };
  }

  if (hasDecreased) {
    stderr.push("check-ratchet: 基準値より減っている箇所があります。基準値を下げてください");
    appendDecreasedDetails(stderr, comparison);
    stderr.push("  更新コマンド: node scripts/check-ratchet.mjs --update");
    return { exitCode: 1, stdout, stderr, updated: false };
  }

  const summary = METRIC_KEYS.map((key) => `${key}=${comparison.actualTotals[key]}`).join(", ");
  stdout.push(`check-ratchet: ok (${summary})`);
  return { exitCode: 0, stdout, stderr, updated: false };
}

// CLI 引数（--update / --src / --baseline）を解釈する。
function parseCliArgs(argv) {
  let update = false;
  let srcRoot = DEFAULT_SRC_ROOT;
  let baselinePath = DEFAULT_BASELINE_PATH;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update") {
      update = true;
    } else if (arg === "--src" && i + 1 < argv.length) {
      srcRoot = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--baseline" && i + 1 < argv.length) {
      baselinePath = resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`不明な引数です: ${arg}`);
    }
  }

  return { update, srcRoot, baselinePath };
}

// CLI エントリポイント。
function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`check-ratchet: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const result = runRatchetCheck(options);
  for (const line of result.stdout) {
    console.log(line);
  }
  for (const line of result.stderr) {
    console.error(line);
  }
  process.exitCode = result.exitCode;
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
