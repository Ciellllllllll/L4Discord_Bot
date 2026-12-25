import { fetchSourceParsed } from "./fetchSourceJson.js";
import { removeNemotronVendorPrefix } from "./modelIdText.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import {
  findKnownVendorId,
  guessVendorId,
  KNOWN_VENDORS,
  normalizeExtraVendor,
  OTHER_VENDOR_ID,
} from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

// 多くの会社のモデルをまとめて配信しているサービス。どれもキー不要・無料で一覧を公開している。
// 新しいモデルの提供準備が早いサービスでは、公式の発表より先に名前が載ることがある。
type ModelGateway = {
  id: string;
  label: string;
  url: string;
  isInfrequent?: boolean;
  // 会社を見分けられない名前も通知するか。匿名で試験提供されるモデルが載るサービスだけで使う。
  keepsUnknownVendors?: boolean;
  // そのサービスだけが付ける、配信元を示す末尾。ほかのサービスでは、正式なモデル名の一部かもしれない。
  servingSuffixPattern?: RegExp;
};

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const MODEL_GATEWAYS: readonly ModelGateway[] = [
  {
    id: "gateway-vercel",
    label: "Vercel AI Gateway",
    url: "https://ai-gateway.vercel.sh/v1/models",
    keepsUnknownVendors: true,
  },
  {
    id: "gateway-opencode-zen",
    label: "OpenCode Zen",
    url: "https://opencode.ai/zen/v1/models",
    keepsUnknownVendors: true,
  },
  {
    id: "gateway-nvidia-nim",
    label: "NVIDIA NIM",
    url: "https://integrate.api.nvidia.com/v1/models",
  },
  {
    id: "gateway-hf-router",
    label: "Hugging Face 推論サービス",
    url: "https://router.huggingface.co/v1/models",
  },
  { id: "gateway-novita", label: "Novita", url: "https://api.novita.ai/v3/openai/models" },
  { id: "gateway-cerebras", label: "Cerebras", url: "https://api.cerebras.ai/public/v1/models" },
  { id: "gateway-sambanova", label: "SambaNova", url: "https://api.sambanova.ai/v1/models" },
  { id: "gateway-chutes", label: "Chutes", url: "https://llm.chutes.ai/v1/models" },
  { id: "gateway-ollama", label: "Ollama Cloud", url: "https://ollama.com/api/tags" },
  {
    id: "gateway-deepinfra",
    label: "DeepInfra",
    url: "https://api.deepinfra.com/models/list",
    isInfrequent: true,
  },
  {
    id: "gateway-requesty",
    label: "Requesty",
    url: "https://router.requesty.ai/v1/models",
    isInfrequent: true,
  },
  {
    id: "gateway-kilo",
    label: "Kilo Gateway",
    url: "https://api.kilo.ai/api/gateway/models",
    isInfrequent: true,
  },
  {
    id: "gateway-poe",
    label: "Poe",
    url: "https://api.poe.com/v1/models",
    isInfrequent: true,
    // 配信元の略号が付く（"deepseek-v4-pro-t"、"minimax-m3.1-flash-e" など）
    servingSuffixPattern: /-(t|e|di|cs)$/i,
  },
  {
    id: "gateway-aiml",
    label: "AI/ML API",
    url: "https://api.aimlapi.com/models",
    isInfrequent: true,
  },
  {
    id: "gateway-glama",
    label: "Glama",
    url: "https://glama.ai/api/gateway/v1/models",
    isInfrequent: true,
  },
  {
    id: "llm-prices",
    label: "llm-prices.com",
    url: "https://www.llm-prices.com/current-v1.json",
    isInfrequent: true,
  },
];

// 配信サービスでの会社の表記のうち、会社の一覧（KNOWN_VENDORS）に無いもの。
const GATEWAY_VENDOR_ALIASES: Readonly<Record<string, string>> = {
  "zai-org": "zai",
  zhipu: "zai",
  "deepseek-ai": "deepseek",
  alibaba: "qwen",
  moonshot: "moonshotai",
  minimaxai: "minimax",
  coherelabs: "cohere",
  spacexai: "xai",
  "meta-models": "meta",
  "amazon-fmr": "amazon",
};

// 第三者が制限を外した改造版。新しいモデルではないので読まない。
const MODIFIED_MODEL_PATTERN = /uncensored|abliterat|heretic|unrestricted/i;
// 配信元・配信方法・文脈の長さを示す末尾（"-vercel"、"-TEE"、"-200k" など）。モデル自体は同じなので外す。
const SERVING_SUFFIX_PATTERN = /-(tee|free|batch|el|vercel|fp8|nvfp4|mxfp8|bf16|\d+k)$/i;
// 配信サービスが、高速版として付ける "-turbo"。"glm-5-turbo" や "qwen-turbo" のように正式な製品名の
// こともあるため、開発元が "-turbo" を使わず、重みを公開しているモデルの名前だけで外す。
const SERVING_TURBO_PATTERN =
  /^((?:(?:meta-)?llama|gemma|deepseek|kimi|minimax-m\d|gpt-oss)[a-z0-9.-]*|.+-instruct)-turbo$/i;

type GatewayItem = { id?: unknown; model_name?: unknown; name?: unknown };

function readItems(body: unknown, label: string): GatewayItem[] {
  if (Array.isArray(body)) {
    return body;
  }
  const root = body as Record<string, unknown> | null;
  const list = root?.data ?? root?.models ?? root?.prices;
  if (!Array.isArray(list)) {
    throw new Error(`${label} response has no model list`);
  }
  return list;
}

/**
 * ID を "/" で区切る。"amazon-ergo-1-0" のように、"/" の代わりに "-" で会社名をつないだ ID は、
 * "amazon/ergo-1-0" と同じように区切る。"mistral-large-4" のように、会社名と同じ語で始まる
 * モデル名は、名前だけで会社を見分けられるので、そのままにする。
 */
function splitGatewayId(id: string): string[] {
  if (id.includes("/") || guessVendorId(id)) {
    return id.split("/");
  }
  const vendorPrefix = KNOWN_VENDORS
    .flatMap(({ aliases }) => aliases)
    .find((alias) => id.toLowerCase().startsWith(`${alias}-`));
  return vendorPrefix ? [vendorPrefix, id.slice(vendorPrefix.length + 1)] : [id];
}

/**
 * 配信サービスの一覧を、追跡用の一覧に変換する。
 * ID は "bedrock/claude-opus-5-6@us-east-1" や "Qwen/Qwen4-35B-A3B-TEE" のように書き方がばらばらなので、
 * 配信元・地域・料金の種類を外して、モデル名だけにそろえる。
 */
export function parseGatewayModels(
  body: unknown,
  gateway: Pick<ModelGateway, "label" | "keepsUnknownVendors" | "servingSuffixPattern">,
): TrackedModel[] {
  const entries: SourceModelEntry[] = [];
  for (const item of readItems(body, gateway.label)) {
    const rawId = item.id ?? item.model_name ?? item.name;
    // "~google/gemini-helium-latest" は、最新版を指す別名
    if (typeof rawId !== "string" || rawId.startsWith("~") || MODIFIED_MODEL_PATTERN.test(rawId)) {
      continue;
    }

    const parts = splitGatewayId(rawId.replace(/[:@].*$/, ""));
    // "gemma-4-31B-turbo-TEE" のように続けて付くため、配信方法の末尾を外してから "-turbo" を外す。
    // サービス専用の末尾が決まっていなければ、空文字を渡して何も外さない
    const modelId = removeNemotronVendorPrefix(parts.at(-1)!)
      .replace(gateway.servingSuffixPattern ?? "", "")
      .replace(SERVING_SUFFIX_PATTERN, "")
      .replace(SERVING_TURBO_PATTERN, "$1");
    if (!modelId) {
      continue;
    }

    // "alibaba/kimi-k3" のように、他社のモデルを配信している会社の名前が付くことがあるため、
    // 会社はモデル名から見分け、分からなければ "/" の前の表記を使う。
    // NVIDIA は他社の名前が付いた派生モデル（"nvidia/llama-3.1-nemotron-..."）を自社で出しており、
    // Deepgram は Amazon と同じ "nova-*" という名前の音声モデルを出しているため、前の表記を優先する
    const author = parts.at(-2)?.toLowerCase() ?? "";
    let vendor: string | undefined;
    if (author === "nvidia") {
      vendor = author;
    } else if (author === "deepgram") {
      // Deepgram は主要会社の一覧に無いため、未知の会社も残すサービスだけで "deepgram" として扱う
      vendor = undefined;
    } else {
      vendor = guessVendorId(modelId)
        ?? findKnownVendorId(author)
        ?? GATEWAY_VENDOR_ALIASES[author];
    }
    if (!vendor && !gateway.keepsUnknownVendors) {
      continue;
    }
    const normalizedAuthor = author ? normalizeExtraVendor(author) : OTHER_VENDOR_ID;
    entries.push({ vendor: vendor ?? normalizedAuthor, modelId, name: null, url: null });
  }
  return toTrackedModels(gateway.label, entries);
}

export const modelGatewaySources: readonly ModelTrackerSource[] = MODEL_GATEWAYS.map(
  (gateway) => ({
    id: gateway.id,
    label: gateway.label,
    badge: "配信サービス",
    isInfrequent: gateway.isInfrequent,
    async fetchModels(signal: AbortSignal) {
      const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
      return fetchSourceParsed(gateway.url, options, signal, async (response) => (
        parseGatewayModels(await response.json(), gateway)
      ));
    },
  }),
);
