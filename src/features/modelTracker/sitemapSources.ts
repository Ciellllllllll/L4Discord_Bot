import { fetchSourceText } from "./fetchSourceJson.js";
import { isPlaceholderModelId } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 公式サイトのページ一覧（sitemap.xml）。モデル別のページは、告知より先に一覧へ載ることがある。
type SitemapSite = {
  id: string;
  vendor: string;
  label: string;
  url: string;
  // その会社のモデル ID の先頭（正規表現）。他社のモデルの紹介ページを読まないために使う。
  idPrefix: string;
};

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// 一覧が複数のファイルに分かれているとき（sitemap index）に読むファイル数の上限。
const MAX_CHILD_SITEMAPS = 5;
// ページ名がモデル ID とみなせる長さ（"-" で区切った語数）の上限。長いものは記事の題名。
const MAX_ID_WORDS = 6;
// 記事の題名（"claude-opus-5-6-and-sonnet-5-6" など）に入る語。
const TITLE_WORD_PATTERN = /-(a|an|and|as|for|from|in|into|is|of|on|the|to|with)-/;
// 同時発表の記事（"claude-fable-5-mythos-5" など）を見分けるための、Claude の製品名。
const CLAUDE_PRODUCT_NAMES_PATTERN = /\b(opus|sonnet|haiku|fable|mythos)\b/g;

const GOOGLE_ID_PREFIX = "(?:gemini|gemma|imagen|veo|lyria|genie)";

const SITEMAP_SITES: readonly SitemapSite[] = [
  {
    id: "sitemap-claude-platform",
    vendor: "anthropic",
    label: "Claude 開発者サイトのページ一覧",
    url: "https://platform.claude.com/sitemap.xml",
    idPrefix: "claude",
  },
  {
    id: "sitemap-anthropic",
    vendor: "anthropic",
    label: "Anthropic 公式サイトのページ一覧",
    url: "https://www.anthropic.com/sitemap.xml",
    idPrefix: "claude",
  },
  {
    id: "sitemap-xai-docs",
    vendor: "xai",
    label: "xAI 公式資料のページ一覧",
    url: "https://docs.x.ai/sitemap.xml",
    idPrefix: "grok",
  },
  {
    id: "sitemap-google-ai",
    vendor: "google",
    label: "Gemini API 資料のページ一覧",
    url: "https://ai.google.dev/sitemap.xml",
    idPrefix: GOOGLE_ID_PREFIX,
  },
  {
    id: "sitemap-deepmind",
    vendor: "google",
    label: "Google DeepMind のページ一覧",
    url: "https://deepmind.google/sitemap.xml",
    idPrefix: GOOGLE_ID_PREFIX,
  },
];

/** sitemap に書かれた URL（<loc> の中身）を取り出す。 */
export function readSitemapUrls(xml: string): string[] {
  const urls = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((match) => match[1]!);
  if (urls.length === 0) {
    throw new Error("sitemap has no URLs");
  }
  return urls;
}

/**
 * ページの URL から、モデル ID がそのままページ名になっているものを取り出す。
 * "prompting-claude-opus-5-6" のような、モデル別の解説ページも読む。
 */
export function parseSitemapModels(
  urls: readonly string[],
  site: Pick<SitemapSite, "vendor" | "label" | "idPrefix">,
): TrackedModel[] {
  const idPattern = new RegExp(`^(?:prompting-)?(${site.idPrefix}(?:[.-][a-z0-9]+)+)$`, "i");
  const entries: SourceModelEntry[] = [];
  for (const url of urls) {
    const { pathname } = new URL(url);
    for (const segment of pathname.split("/")) {
      const modelId = segment.match(idPattern)?.[1]?.toLowerCase();
      if (
        !modelId
        || !/\d/.test(modelId)
        || TITLE_WORD_PATTERN.test(modelId)
        || isPlaceholderModelId(modelId)
        || modelId.split("-").length > MAX_ID_WORDS
        || [...modelId.matchAll(CLAUDE_PRODUCT_NAMES_PATTERN)].length >= 2
      ) {
        continue;
      }
      entries.push({
        vendor: site.vendor,
        modelId,
        name: null,
        url,
        decisionContext: pathname,
      });
    }
  }
  return toTrackedModels(site.label, entries);
}

/** sitemap を読む。ほかの sitemap の一覧（index）だったときは、その先も順番に読む。 */
async function fetchSitemapUrls(url: string, signal: AbortSignal): Promise<string[]> {
  const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
  const xml = await fetchSourceText(url, options, signal);
  const urls = readSitemapUrls(xml);
  if (!xml.includes("<sitemapindex")) {
    return urls;
  }

  const pageUrls: string[] = [];
  for (const childUrl of urls.slice(0, MAX_CHILD_SITEMAPS)) {
    pageUrls.push(...readSitemapUrls(await fetchSourceText(childUrl, options, signal)));
  }
  return pageUrls;
}

export const sitemapSources: readonly ModelTrackerSource[] = SITEMAP_SITES.map((site) => ({
  id: site.id,
  label: site.label,
  badge: "公式サイト",
  isInfrequent: true,
  async fetchModels(signal: AbortSignal) {
    return parseSitemapModels(await fetchSitemapUrls(site.url, signal), site);
  },
}));
