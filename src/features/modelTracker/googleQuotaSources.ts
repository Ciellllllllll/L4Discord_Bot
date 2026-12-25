import { createSign } from "node:crypto";
import type { AppConfig } from "../../core/config.js";
import { fetchSourceJson } from "./fetchSourceJson.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { guessVendorId, OTHER_VENDOR_ID } from "./modelTrackerVendors.js";
import { toTrackedModels, type SourceModelEntry } from "./trackedModelList.js";

type QuotaService = {
  id: string;
  label: string;
  service: string;
  docsUrl: string;
};

// Google Cloud には、モデルごとの利用上限（クォータ）の一覧がある。
// 公開前のモデルも、上限の設定だけが先に載ることがあるため、発表前の検知に使う。
// 未発表のモデルには個別のページが無いので、docsUrl（上限の公式資料）へつなぐ。
const QUOTA_SERVICES: readonly QuotaService[] = [
  {
    id: "vertex-quota",
    label: "Vertex AI クォータ",
    service: "aiplatform.googleapis.com",
    docsUrl: "https://docs.cloud.google.com/vertex-ai/generative-ai/docs/quotas",
  },
  {
    id: "gemini-quota",
    label: "Gemini API クォータ",
    service: "generativelanguage.googleapis.com",
    docsUrl: "https://ai.google.dev/gemini-api/docs/rate-limits",
  },
];

const QUOTA_API_ORIGIN = "https://cloudquotas.googleapis.com/";
const PAGE_SIZE = 500;
// 1件の上限に、モデルと地域の組み合わせが並ぶため、応答は大きめになる。
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const TOKEN_LIFETIME_SECONDS = 60 * 60;

export type GoogleQuotaSourceConfig = Pick<AppConfig, "GOOGLE_SERVICE_ACCOUNT_KEY_BASE64">;

type ServiceAccountKey = {
  project_id: string;
  client_email: string;
  private_key_id: string;
  private_key: string;
};

type QuotaInfosPage = {
  quotaInfos?: { dimensionsInfos?: { dimensions?: Record<string, string> }[] }[];
  nextPageToken?: string;
};

/** Base64 にしたサービスアカウントの鍵ファイル（JSON）を読む。 */
export function decodeServiceAccountKey(encoded: string): ServiceAccountKey {
  let key: Partial<ServiceAccountKey> | null;
  try {
    key = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    // 元のエラーは鍵の一部を文面に含むことがあるため、ログに残らないよう捨てる
    throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 is not a Base64-encoded JSON key file");
  }
  if (!key?.project_id || !key.client_email || !key.private_key_id || !key.private_key) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 is not a service account key");
  }
  return key as ServiceAccountKey;
}

/**
 * Google の API に渡す署名付きトークン（JWT）を作る。
 * サービスアカウントは、自分の鍵で署名したトークンをそのまま使えるため、トークンを発行する通信は要らない。
 */
export function createSignedToken(key: ServiceAccountKey, now: Date): string {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: key.private_key_id };
  const claims = {
    iss: key.client_email,
    sub: key.client_email,
    aud: QUOTA_API_ORIGIN,
    iat: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_SECONDS,
  };
  const unsigned = [header, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  return `${unsigned}.${signature}`;
}

/**
 * 通知しても意味が伝わらない、Google 内部用の名前かどうか。
 * 動作確認用の名前（"...-e2e-test"）と、区切りの無い英数字の記号（"k3p9mfl8q2"）を除く。
 * "galleon" のような、単語になっているコードネームは残す。
 */
function isInternalName(modelId: string): boolean {
  return /(^|-)test(-|$)/.test(modelId) || /^(?=.*\d)[a-z0-9]{8,}$/.test(modelId);
}

/** クォータの一覧から、モデル名を取り出す。会社を見分けられない名前は「その他」にする。 */
export function parseQuotaModels(
  pages: readonly QuotaInfosPage[],
  { label, docsUrl }: Pick<QuotaService, "label" | "docsUrl">,
): TrackedModel[] {
  const dimensionsList = pages
    .flatMap((page) => page.quotaInfos ?? [])
    .flatMap((quota) => quota.dimensionsInfos ?? [])
    .map((info) => info.dimensions);

  const entries: SourceModelEntry[] = [];
  for (const dimensions of dimensionsList) {
    // 会社名の前置き（"anthropic-claude-..."）と、上限の管理用の末尾（"gemini-4-neon-qcd"）は、
    // 他の情報源と名前をそろえるために外す。外さないと、発表済みのモデルが別のモデルとして通知される
    const rawName = dimensions?.base_model ?? dimensions?.model;
    const modelId = rawName
      ?.toLowerCase()
      .replace(/^(anthropic|openai|mistralai)-/, "")
      .replace(/-qcd$/, "");
    if (!modelId || isInternalName(modelId)) {
      continue;
    }
    const vendor = guessVendorId(modelId) ?? OTHER_VENDOR_ID;
    entries.push({ vendor, modelId, name: null, url: docsUrl });
  }
  return toTrackedModels(label, entries);
}

/** 鍵が設定されているときだけ情報源を作る。読むのは上限の一覧だけで、モデルは呼び出さない。 */
export function createGoogleQuotaSources(config: GoogleQuotaSourceConfig): ModelTrackerSource[] {
  const encodedKey = config.GOOGLE_SERVICE_ACCOUNT_KEY_BASE64;
  if (!encodedKey) {
    return [];
  }

  return QUOTA_SERVICES.map((quotaService) => ({
    id: quotaService.id,
    label: quotaService.label,
    badge: "LEAK",
    stage: "leak",
    async fetchModels(signal: AbortSignal) {
      const key = decodeServiceAccountKey(encodedKey);
      const headers = { authorization: `Bearer ${createSignedToken(key, new Date())}` };
      const options = { maxResponseBytes: MAX_RESPONSE_BYTES, headers };
      const parent = `projects/${key.project_id}/locations/global/services/${quotaService.service}`;
      const url = new URL(`/v1/${parent}/quotaInfos`, QUOTA_API_ORIGIN);
      url.searchParams.set("pageSize", String(PAGE_SIZE));

      // 一覧はページに分かれているので、最後まで読む。途中で失敗したら、全体を取得失敗として扱う
      const pages: QuotaInfosPage[] = [];
      let nextPageToken: string | undefined;
      do {
        if (nextPageToken) {
          url.searchParams.set("pageToken", nextPageToken);
        }
        const page = (await fetchSourceJson(url.href, options, signal)) as QuotaInfosPage;
        pages.push(page);
        nextPageToken = page.nextPageToken;
      } while (nextPageToken);
      return parseQuotaModels(pages, quotaService);
    },
  }));
}
