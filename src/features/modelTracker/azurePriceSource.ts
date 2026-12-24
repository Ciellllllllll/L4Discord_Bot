import { fetchSourceJson } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// Azure の公開料金表。提供開始の準備として、発表より先に料金の行が載ることがある。
const AZURE_PRICES_URL = "https://prices.azure.com/api/retail/prices";
const AZURE_PAGE_URL = "https://azure.microsoft.com/pricing/details/ai-foundry-models/";
// 料金は地域ごとに同じ名前の行が並ぶ。新しいモデルの提供が早い、米国東部2だけを読む。
const AZURE_FILTER = "serviceName eq 'Foundry Models' and armRegionName eq 'eastus2'";
const AZURE_PAGE_SIZE = 1000;
// 現在は3ページ。行が増えても、取得が際限なく続かないようにする。
const AZURE_MAX_PAGES = 8;
const AZURE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type AzurePriceItem = { productName?: unknown; meterName?: unknown };

// 料金の行では会社名や系列名が省かれる（"4.7 Inp Glbl"）ため、製品名から補う。
const AZURE_FAMILIES: readonly { product: RegExp; prefix: string }[] = [
  { product: /^Azure OpenAI GPT\d/, prefix: "gpt" },
  { product: /^Azure Deepseek/, prefix: "deepseek" },
  { product: /^Azure Grok/, prefix: "grok" },
  { product: /^Azure Kimi/, prefix: "kimi" },
  { product: /^Azure Mistral/, prefix: "mistral" },
  { product: /^MAI Models/, prefix: "mai" },
];
// モデル名から会社を見分けられない製品。
const AZURE_PRODUCT_VENDORS: Readonly<Record<string, string>> = {
  "MAI Models": "microsoft",
  "Cohere Models": "cohere",
};
// 計算資源の予約、追加学習、提供の終わった旧世代など、新しいモデルが載らない製品。
const AZURE_SKIPPED_PRODUCT =
  /^(Azure OpenAI(?! GPT\d)|Azure (AI Foundry|Phi|Llama|BFL|Fal)|FT Models|Managed Compute)/;
// モデル名の後ろに続く、料金の種類・提供地域・日付を表す語。ここから後ろはモデル名ではない。
const AZURE_BILLING_WORD = new RegExp(
  `^(${[
    "in|inp|inpt|input|opt|out|outp|outpt|output|cd|cdwr\\d*|c?cchd|cached?|ch|wr",
    "batch|long?co|loco|short?co|shco|pp|fl|flex|std|priority|l|sp",
    "gl|glb|glbl|global|dz|dzone|data|datazone|regnl|rgnl|regional|us|usa",
    "ft|rft|sft|dev|host|hosting|training|train|sample|prefill",
    "text|txt|image|img|audio|aud|annot|adm|azsp|provisioned|model|web",
    "\\d{4}|\\d{8}|1m|1k|tokens|pages|unit",
  ].join("|")})$`,
);

/** Azure の料金の行から、モデル ID を組み立てる。モデルの行でなければ null。 */
export function readAzureModelId(productName: string, meterName: string): string | null {
  if (AZURE_SKIPPED_PRODUCT.test(productName)) {
    return null;
  }

  // 料金の種類を表す語の手前までが、モデル名。"FW" は配信元（Fireworks）の略
  // 名前に続く大文字の "MI"（"6-astraMI"）は、提供形態の印なので外す
  const words = meterName
    .replace(/(?<=[a-z])MI\b/, "")
    .toLowerCase()
    .replace(/^fw /, "")
    .split(/[\s-]+/);
  const prefix = AZURE_FAMILIES.find(({ product }) => product.test(productName))?.prefix;
  // MAI の "Image 2.5" は画像の料金ではなくモデル名なので、先頭の語は必ず残す
  const billingIndex = words.findIndex((word, i) => i > 0 && AZURE_BILLING_WORD.test(word));
  const name = words.slice(0, billingIndex < 0 ? undefined : billingIndex).join("-");
  // "Model 7" は、どのモデルを指すか分からない仮の名前
  if (!/\d/.test(name) || /^(\d{4}|model-)/.test(name)) {
    return null;
  }

  // 省略や表記の揺れを、ほかの情報源と同じ書き方にそろえる
  const fullName = !prefix || name.startsWith(prefix) ? name : `${prefix}-${name}`;
  return fullName
    // "gpt-63astra"、"gpt-54-pro" → "gpt-6.3-astra"、"gpt-5.4-pro"
    .replace(/^gpt-(\d)(\d)(?=[a-z-]|$)/, "gpt-$1.$2")
    .replace(/^(gpt-[\d.]+)(?=[a-z])/, "$1-")
    // 会社名の無い "V4.1 Flash" は DeepSeek のモデル
    .replace(/^(ds-|deepseek(?=v)|(?=v\d))/, "deepseek-")
    // "v4.1flash" と "flash1017"（日付付きの版）
    .replace(/(\d)(flash|pro)/, "$1-$2")
    .replace(/(?<=[a-z])\d{4}$/, "")
    .replace(/^kimi-(?=\d)/, "kimi-k")
    .replace(/^minimax-(?=\d)/, "minimax-m")
    .replace(/^grok(?=\d)/, "grok-")
    .replace(/^nvidia-/, "")
    .replace(/^mistral-mnstrl-/, "ministral-")
    .replace(/^mistral-(?=ministral|codestral)/, "")
    .replace(/^mistral-mm(?=\d)/, "mistral-medium-")
    // "ministral-3bftregnl" は、追加学習（FT）の料金の語がモデル名につながった行
    .replace(/(?<=\db)ft(regnl)?(-deployment)?$/, "")
    // "nemotron-3.5-ln"、"nemotron-3u"
    .replace(/^(nemotron-[\d.]+)-ln$/, "$1-lightning")
    .replace(/^(nemotron-[\d.]+)u$/, "$1-ultra")
    .replace(/^mai-img-/, "mai-image-")
    .replace(/^mai-code-flash-(\d)(\d)$/, "mai-code-$1.$2-flash")
    // Cohere の公式の ID は "embed-v4.0" のように ".0" が付く
    .replace(/^((?:embed|rerank)-v\d)(?=-|$)/, "$1.0");
}

/** Azure の料金の行を、追跡用の一覧に変換する。 */
export function parseAzurePrices(items: readonly AzurePriceItem[]): TrackedModel[] {
  const entries: SourceModelEntry[] = [];
  for (const { productName, meterName } of items) {
    if (typeof productName !== "string" || typeof meterName !== "string") {
      continue;
    }
    const modelId = readAzureModelId(productName, meterName);
    if (!modelId) {
      continue;
    }
    // 会社を見分けられない名前は、会社名のある情報源と二重に通知されるため読まない
    const vendor = guessVendorId(modelId) ?? AZURE_PRODUCT_VENDORS[productName];
    if (vendor) {
      entries.push({ vendor, modelId, name: null, url: AZURE_PAGE_URL });
    }
  }
  return toTrackedModels("Azure prices", entries);
}

export const azurePriceSource: ModelTrackerSource = {
  id: "azure-prices",
  label: "Azure の料金表",
  badge: "LEAK候補",
  stage: "leak",
  isInfrequent: true,
  async fetchModels(signal) {
    // 1ページずつ読み、必要な2項目だけを残す
    const items: AzurePriceItem[] = [];
    for (let page = 0; page < AZURE_MAX_PAGES; page += 1) {
      const url = new URL(AZURE_PRICES_URL);
      url.searchParams.set("$filter", AZURE_FILTER);
      url.searchParams.set("$skip", String(page * AZURE_PAGE_SIZE));
      const options = { maxResponseBytes: AZURE_MAX_RESPONSE_BYTES };
      const body = (await fetchSourceJson(url.href, options, signal)) as {
        Items?: AzurePriceItem[];
      };
      // 途中のページが壊れていたときに、欠けた一覧を正常な結果として返さない
      const pageItems = body.Items;
      if (!Array.isArray(pageItems)) {
        throw new Error("Azure price list has no Items array");
      }
      items.push(...pageItems.map(({ productName, meterName }) => ({ productName, meterName })));
      if (pageItems.length < AZURE_PAGE_SIZE) {
        break;
      }
    }
    return parseAzurePrices(items);
  },
};
