import { parseFragment } from "parse5";
import { scanHtmlMetaAttributes } from "./instagramOgHtmlScanner.js";

const OG_META_KEYS = ["og:url", "og:title", "og:description", "og:image"] as const;
const OG_META_KEY_SET: ReadonlySet<string> = new Set(OG_META_KEYS);

type InstagramOgKey = (typeof OG_META_KEYS)[number];
export type InstagramOgMeta = Partial<Record<InstagramOgKey, string>>;

type MatchedMetaValue = {
  hasContent: boolean;
  content: string;
};

function isOgMetaKey(value: string): value is InstagramOgKey {
  return OG_META_KEY_SET.has(value);
}

/**
 * cheerio(parse5) と同じ HTML エンティティのデコードを属性値へ適用する。
 * `&` や正規化が必要な文字を含む値だけ、parse5 の小さな断片で同じ属性値としてデコードする。
 */
function decodeHtmlAttributeValue(rawValue: string): string {
  if (!rawValue.includes("&") && !rawValue.includes("\r") && !rawValue.includes("\u0000")) {
    return rawValue;
  }
  const escapedValue = rawValue.replaceAll("\"", "&#34;");
  const fragment = parseFragment(`<meta data-v="${escapedValue}">`);
  for (const node of fragment.childNodes) {
    if (!("tagName" in node) || node.tagName !== "meta") {
      continue;
    }
    for (const attribute of node.attrs) {
      if (attribute.name === "data-v") {
        return attribute.value;
      }
    }
  }
  return rawValue;
}

function decodeContent(rawContent: string): MatchedMetaValue {
  return { hasContent: true, content: decodeHtmlAttributeValue(rawContent) };
}

function recordFirstMatch(
  matches: Map<InstagramOgKey, MatchedMetaValue>,
  rawKey: string,
  rawContent: string | undefined,
): void {
  const key = decodeHtmlAttributeValue(rawKey);
  if (!isOgMetaKey(key) || matches.has(key)) {
    return;
  }
  matches.set(key, rawContent === undefined ? { hasContent: false, content: "" } : decodeContent(rawContent));
}

/**
 * cheerio で `meta[property="og:..."]` と `meta[name="og:..."]` を読む処理と同じ結果を、
 * `<meta>` タグだけを線形に走査して返す。
 */
export function extractInstagramOgMeta(html: string): InstagramOgMeta {
  const propertyMatches = new Map<InstagramOgKey, MatchedMetaValue>();
  const nameMatches = new Map<InstagramOgKey, MatchedMetaValue>();

  // 出現順に読み、セレクタごとの最初の一致だけを残す
  for (const attributes of scanHtmlMetaAttributes(html)) {
    const rawContent = attributes.hasContent ? attributes.content : undefined;
    if (attributes.hasProperty) {
      recordFirstMatch(propertyMatches, attributes.property, rawContent);
    }
    if (attributes.hasName) {
      recordFirstMatch(nameMatches, attributes.name, rawContent);
    }
  }

  // `property` の最初の一致に content がなければ、`name` の最初の一致へフォールバックする
  const meta: InstagramOgMeta = {};
  for (const key of OG_META_KEYS) {
    const propertyMatch = propertyMatches.get(key);
    let value: string | undefined;
    if (propertyMatch?.hasContent) {
      value = propertyMatch.content;
    } else {
      const nameMatch = nameMatches.get(key);
      if (nameMatch?.hasContent) {
        value = nameMatch.content;
      }
    }
    if (value) {
      meta[key] = value;
    }
  }
  return meta;
}
