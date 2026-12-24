import { fetchSourceText } from "./fetchSourceJson.js";
import { VARIANT_SUFFIX_PATTERN } from "./huggingFaceSource.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 多くの会社のモデルを比べる評価サイト。発表前に評価を受けたモデルが、先に順位表へ載ることがある。
const SITE_URL = "https://livebench.ai/";
const SOURCE_NAME = "LiveBench";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** サイトの JavaScript に書かれた順位表の版（"20261216" の形）から、最新のものを返す。 */
export function findLatestLiveBenchRelease(script: string): string {
  const releases = [...script.matchAll(/["'](20\d{6})["']/g)].map((match) => match[1]!);
  const latest = releases.sort().at(-1);
  if (!latest) {
    throw new Error("LiveBench script has no release id");
  }
  return latest;
}

/**
 * 順位表の CSV（1列目がモデル ID）を変換する。
 * 会社を見分けられない名前は、会社名のある情報源と別のモデルとして二重に通知されるため読まない。
 */
export function parseLiveBenchTable(csv: string): TrackedModel[] {
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  if (!header?.startsWith("model,")) {
    throw new Error("LiveBench table has no model column");
  }

  const entries: SourceModelEntry[] = [];
  for (const row of rows) {
    const modelId = row.split(",")[0]!;
    if (VARIANT_SUFFIX_PATTERN.test(modelId)) {
      continue;
    }
    const vendor = guessVendorId(modelId);
    if (vendor) {
      entries.push({ vendor, modelId, name: null, url: SITE_URL });
    }
  }
  return toTrackedModels(SOURCE_NAME, entries);
}

export const liveBenchSource: ModelTrackerSource = {
  id: "livebench",
  label: SOURCE_NAME,
  badge: "評価サイト",
  isInfrequent: true,
  async fetchModels(signal) {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };

    // 順位表の場所は版ごとに変わるため、トップページ → JavaScript → 最新の版、の順にたどる
    const html = await fetchSourceText(SITE_URL, options, signal);
    const scriptPath = html.match(/src="([^"]*\/main\.[^"]+\.js)"/)?.[1];
    if (!scriptPath) {
      throw new Error("LiveBench page has no main script");
    }
    const script = await fetchSourceText(new URL(scriptPath, SITE_URL).href, options, signal);
    const release = findLatestLiveBenchRelease(script);

    const csv = await fetchSourceText(`${SITE_URL}data/${release}/table.csv`, options, signal);
    return parseLiveBenchTable(csv);
  },
};
