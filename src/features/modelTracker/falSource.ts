import { fetchSourceText } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { findKnownVendorId, guessVendorId } from "./modelTrackerVendors.js";
import { readSitemapUrls } from "./sitemapSources.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 画像・動画モデルの配信サービス fal。
// 一覧の API（api.fal.ai/v1/models）は、全部で約30ページあるのに、10ページほどで回数制限（429）になる。
// サイトの sitemap には、全モデルが1回の取得で載っている。
const FAL_SITEMAP_URL = "https://fal.ai/sitemap.xml";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const FAL_MODEL_URL_PREFIX = "https://fal.ai/models/";
// 公式の ID では版番号の後ろに付く製品名（"gemini-omni-flash" + "1.2" → "gemini-omni-1.2-flash"）。
const FAL_PRODUCT_SUFFIX_PATTERN = /-(flash|pro|mini|lite|nano|ultra|max|plus)$/i;

/**
 * fal のモデルのページ（"openai/gpt-image-2.6/sunburst/edit"）から、主要な会社のモデルを取り出す。
 * 用途（"edit" など）ごとにページが分かれているため、名前と、版（"v1.5" など）の部分だけを使う。
 */
export function parseFalModels(urls: readonly string[]): TrackedModel[] {
  const entries: SourceModelEntry[] = [];
  for (const url of urls) {
    if (!url.startsWith(FAL_MODEL_URL_PREFIX)) {
      continue;
    }
    const [owner, name, ...rest] = url.slice(FAL_MODEL_URL_PREFIX.length).split("/");
    const vendor = name && (findKnownVendorId(owner!) ?? guessVendorId(name));
    if (!vendor) {
      continue;
    }

    const version = rest.find((part) => /^v\d/.test(part))?.slice(1);
    let modelId = name;
    if (version) {
      modelId = FAL_PRODUCT_SUFFIX_PATTERN.test(name)
        ? name.replace(FAL_PRODUCT_SUFFIX_PATTERN, `-${version}$&`)
        : `${name}-${version}`;
    }
    if (/\d/.test(modelId)) {
      const modelUrl = `${FAL_MODEL_URL_PREFIX}${owner}/${name}`;
      entries.push({ vendor, modelId, name: null, url: modelUrl });
    }
  }
  return toTrackedModels("fal", entries);
}

export const falSource: ModelTrackerSource = {
  id: "gateway-fal",
  label: "fal",
  badge: "配信サービス",
  isInfrequent: true,
  async fetchModels(signal) {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    const xml = await fetchSourceText(FAL_SITEMAP_URL, options, signal);
    return parseFalModels(readSitemapUrls(xml));
  },
};
