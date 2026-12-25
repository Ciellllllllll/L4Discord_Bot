import { fetchSourceJson, fetchSourceText } from "./fetchSourceJson.js";
import { toModelSlug } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// AWS Bedrock の公開料金表。提供開始の準備として、発表より先に料金の行が載ることがある。
const BEDROCK_OFFER_URL =
  "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current";
const BEDROCK_PAGE_URL = "https://aws.amazon.com/bedrock/pricing/";
// 料金表から読む会社。重みを公開しているモデル（"Gemma 3 4B" など）は、料金表での名前が公式の ID と
// そろわず、公開済みでも LEAK として通知されてしまうため、ID がそろう会社に絞る。
const BEDROCK_VENDOR_IDS = ["anthropic", "openai", "amazon", "xai"];
const BEDROCK_INDEX_MAX_BYTES = 1024 * 1024;
// 料金表の本体は約19.5MB。
const BEDROCK_OFFER_MAX_BYTES = 40 * 1024 * 1024;

/** 料金表の表示名（"Nova 2.0 Lite"）を、ほかの情報源と同じモデル ID（"nova-2-lite"）にそろえる。 */
function readDisplayedModelId(displayName: string): string {
  return toModelSlug(displayName)
    .replace(/^(amazon|[a-z]+\.)-?(?=[a-z])/, "")
    // 提供方法の違いは、モデル自体は同じなので外す
    .replace(/-(latency-optimized|custom)$/, "")
    // Nova の公式の ID は、".0" が付かず、版番号が先に来る（"Nova Sonic 2.0" → "nova-2-sonic"）
    .replace(/^nova-sonic-(\d[\d.]*)$/, "nova-$1-sonic")
    .replace(/^nova-(\d)\.0(?=-)/, "nova-$1");
}

/**
 * Bedrock の料金表から、モデルを取り出す。
 * 全体を JSON として読むとメモリを大きく使うため、文章のまま、製品の属性（attributes）だけを調べる。
 * 利用の種類（usagetype）に "openai.gpt-5.6-luna" のような正式な ID があればそれを使い、
 * 無い行だけ、表示名（model）を ID の形に直して使う。
 */
export function parseBedrockPrices(text: string): TrackedModel[] {
  // 後半の "terms" は金額だけなので読まない
  const termsIndex = text.search(/"terms"\s*:/);
  const productsText = termsIndex < 0 ? text : text.slice(0, termsIndex);

  const modelIds = new Set<string>();
  for (const [, attributes] of productsText.matchAll(/"attributes"\s*:\s*\{([^{}]*)\}/g)) {
    const usageModelId = attributes!.match(
      /"usagetype"\s*:\s*"[A-Z0-9]+-[a-z]+\.([a-z0-9.-]+?)-(?:mantle|input|output|cache)/,
    )?.[1];
    if (usageModelId) {
      modelIds.add(usageModelId);
      continue;
    }
    const displayName = attributes!.match(/"model"\s*:\s*"([^"]+)"/)?.[1];
    if (displayName) {
      modelIds.add(readDisplayedModelId(displayName));
    }
  }

  const entries: SourceModelEntry[] = [];
  for (const modelId of modelIds) {
    const vendor = guessVendorId(modelId);
    if (vendor && BEDROCK_VENDOR_IDS.includes(vendor)) {
      entries.push({ vendor, modelId, name: null, url: BEDROCK_PAGE_URL });
    }
  }
  return toTrackedModels("AWS Bedrock prices", entries);
}

/** 前回の結果を覚える情報源なので、起動ごとに1つ作る。 */
export function createBedrockPriceSource(): ModelTrackerSource {
  // 前回読んだ料金表の公開日時と結果。更新は1日に数回なので、変わるまで本体を取得しない
  let scanned: { publicationDate: string; models: TrackedModel[] } | null = null;

  return {
    id: "aws-bedrock-prices",
    label: "AWS Bedrock の料金表",
    badge: "LEAK候補",
    stage: "leak",
    isInfrequent: true,
    async fetchModels(signal) {
      // 地域の一覧（約6KB）にも、料金表と同じ公開日時が書かれている
      const indexOptions = { maxResponseBytes: BEDROCK_INDEX_MAX_BYTES };
      const indexUrl = `${BEDROCK_OFFER_URL}/region_index.json`;
      const { publicationDate } = (await fetchSourceJson(indexUrl, indexOptions, signal)) as {
        publicationDate?: string;
      };
      if (!publicationDate) {
        throw new Error("AWS Bedrock price index has no publication date");
      }
      if (scanned?.publicationDate === publicationDate) {
        return scanned.models;
      }

      const offerOptions = { maxResponseBytes: BEDROCK_OFFER_MAX_BYTES };
      const text = await fetchSourceText(`${BEDROCK_OFFER_URL}/index.json`, offerOptions, signal);
      // 切り出した文字列は、元の約19.5MBの文章をメモリに残し続ける。覚える前に複製して切り離す
      scanned = { publicationDate, models: structuredClone(parseBedrockPrices(text)) };
      return scanned.models;
    },
  };
}
