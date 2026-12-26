import { load } from "cheerio";
import { Parser, Tokenizer } from "parse5";
import { adapter as htmlparser2TreeAdapter } from "parse5-htmlparser2-tree-adapter";
import { URL } from "node:url";
import type { PreviewDocument, PreviewTextBlock } from "../shared/previewDocument.js";
import {
  compactText,
  MARKDOWN_TRIM_TAIL_CHARS,
  safeHttpsUrl,
  stripUrlTail as sharedStripUrlTail,
} from "../shared/urlUtils.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";
import { extractMainText, pushChildrenReversed, type HtmlNode } from "./webMainText.js";

const WEB_URL_PATTERN = /https:\/\/[^\s<>\u3000]+/giu;
/** 1投稿でページを取得してカードにするリンクの数。超えた分は取得せず「ほかのリンク」カードにまとめる */
export const MAX_WEB_PREVIEWS = 3;
/** 「ほかのリンク」カードに並べるリンクの上限 */
const MAX_WEB_TARGETS = 20;
const MAX_LINK_BUTTON_URL_LENGTH = 512;
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 300;
/** 読み込む HTML の入れ子の深さの上限。実ページ最大31の約16.5倍で、深い入れ子を読み込み時に打ち切る */
const MAX_HTML_DEPTH = 512;
/**
 * 1つのタグの属性数の上限。実ページ最大13の約19.7倍で、
 * 属性の探索が2乗で遅くなるのを防ぐ
 */
const MAX_HTML_ATTRIBUTES_PER_TAG = 256;
/**
 * 1ページで作る要素と属性の量の上限。要素1個を1、属性1個を1として数える。
 * 実ページ27件の最大は 16,381 で、その約12.2倍。解析で使うメモリを抑える
 */
const MAX_CREATED_ELEMENT_WEIGHT = 200_000;
/**
 * 親の子要素リストを探す・ずらす処理の量の上限。1ページ通算で数える。
 * 1回あたりの量は対象の子要素リストの長さ（0なら1）。実ページ27件の最大は0。
 * 子要素リストの走査が重なる解析で時間が伸びるのを防ぐ
 */
const MAX_CHILDREN_LIST_WORK = 200_000_000;
/** page から読む meta のキー */
const META_KEYS = new Set([
  "og:title", "twitter:title",
  "og:description", "twitter:description", "description",
  "og:site_name", "application-name",
  "og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src",
  "og:image:alt", "twitter:image:alt",
  "twitter:card",
]);

/**
 * 汎用の展開から外すホスト。専用の展開があるもの（X・YouTube・TikTok・Instagram・GitHub・Steam）、
 * Discord 自身のリンク、GIF、公式の Embed で再生できるもの（抑制すると再生できなくなる）は Discord に任せる。
 */
const EXCLUDED_HOSTS = [
  "x.com", "twitter.com", "vxtwitter.com", "fxtwitter.com", "fixupx.com",
  "youtube.com", "youtu.be",
  "tiktok.com",
  "instagram.com", "instagr.am",
  "github.com",
  "discord.com", "discordapp.com", "discordapp.net", "discord.gg", "discord.media",
  "tenor.com", "giphy.com",
  "spotify.com", "spotify.link", "twitch.tv", "soundcloud.com", "vimeo.com", "streamable.com",
];
/** 画像・動画・音声への直リンクは Discord がそのまま表示するので展開しない */
const DIRECT_MEDIA_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|mp4|webm|mov|m4v|mp3|wav|ogg|flac|m4a)$/iu;

export type WebReplyTarget = {
  url: string;
};

export type WebPagePreview = {
  /** 利用者が貼った URL。開くボタンに使う */
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  imageUrl?: string;
  imageAlt?: string;
  /** twitter:card が summary のページは画像を小さなサムネイルにする */
  largeImage: boolean;
  /** AI要約に使う本文 */
  text: string;
};

function stripUrlTail(urlText: string): string {
  return sharedStripUrlTail(urlText, MARKDOWN_TRIM_TAIL_CHARS);
}

function isExcludedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return EXCLUDED_HOSTS.some((excluded) => host === excluded || host.endsWith(`.${excluded}`));
}

/** 汎用の展開の対象にする URL か。対象なら正規化した URL を返す */
export function parseWebUrl(urlText: string): WebReplyTarget | null {
  let url: URL;
  try { url = new URL(stripUrlTail(urlText)); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  if (!url.hostname.includes(".") || isExcludedHost(url.hostname)) return null;
  if (DIRECT_MEDIA_EXTENSIONS.test(url.pathname)) return null;
  if (extractSteamLinks(url.toString()).length > 0) return null;
  url.hash = "";
  // 開くボタンの URL の上限（512 文字）を超えるとカードごと送れないので展開しない
  if (url.toString().length > MAX_LINK_BUTTON_URL_LENGTH) return null;
  return { url: url.toString() };
}

/**
 * 本文から https のリンクを取り出す。`<https://...>` のように Embed を抑制する書き方をしたリンクは、
 * 投稿者が展開を望んでいないので取り出さない。
 */
export function extractWebLinks(content: string): string[] {
  const text = String(content || "");
  const found: string[] = [];
  for (const match of text.matchAll(WEB_URL_PATTERN)) {
    const index = match.index ?? 0;
    if (text[index - 1] === "<") continue;
    const trimmed = stripUrlTail(match[0]);
    if (trimmed) found.push(trimmed);
  }
  return found;
}

export function collectWebReplyTargets(links: readonly string[]): WebReplyTarget[] {
  const seen = new Set<string>();
  const targets: WebReplyTarget[] = [];
  for (const link of links) {
    const target = parseWebUrl(link);
    if (!target || seen.has(target.url)) continue;
    seen.add(target.url);
    targets.push(target);
    if (targets.length >= MAX_WEB_TARGETS) break;
  }
  return targets;
}

const CHARSET_PATTERN = /charset\s*=\s*["']?\s*([\w-]+)/iu;

/** Content-Type か HTML 内の meta charset から文字コードを決めて復号する（日本のサイトの Shift_JIS・EUC-JP など） */
export function decodeHtml(body: Buffer, contentType: string): string {
  const declared = CHARSET_PATTERN.exec(contentType)?.[1]
    ?? CHARSET_PATTERN.exec(body.subarray(0, 4_096).toString("latin1"))?.[1];
  try {
    return new TextDecoder(declared?.toLowerCase() ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

/** ページ全体を1回なめ、必要な meta の最初の1つと最初の title 要素を集める */
function collectMetaEntries(root: HtmlNode): {
  byProperty: Map<string, string | undefined>;
  byName: Map<string, string | undefined>;
  titleElement: HtmlNode | null;
} {
  const byProperty = new Map<string, string | undefined>();
  const byName = new Map<string, string | undefined>();
  let titleElement: HtmlNode | null = null;
  const stack: HtmlNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      break;
    }

    // meta は property と name を別々に最初の1件だけ覚える
    const attribs = node.attribs;
    if (attribs && node.name === "meta") {
      const property = attribs.property;
      if (property !== undefined && META_KEYS.has(property) && !byProperty.has(property)) {
        byProperty.set(property, attribs.content);
      }
      const name = attribs.name;
      if (name !== undefined && META_KEYS.has(name) && !byName.has(name)) {
        byName.set(name, attribs.content);
      }
    }
    if (titleElement === null && node.name === "title") {
      titleElement = node;
    }
    pushChildrenReversed(stack, node);
  }
  return { byProperty, byName, titleElement };
}

function metaContent(
  byProperty: Map<string, string | undefined>,
  byName: Map<string, string | undefined>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = byProperty.get(key) ?? byName.get(key);
    const text = value?.trim();
    if (text) return text;
  }
  return undefined;
}

/** 要素の中の文字を連結する。入れ子が深くてもスタックがあふれないよう繰り返しでたどる */
function extractRawText(node: HtmlNode): string {
  const parts: string[] = [];
  const stack: HtmlNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    if (current.type === "text") {
      parts.push(current.data ?? "");
      continue;
    }
    if (current.type === "comment") {
      continue;
    }
    pushChildrenReversed(stack, current);
  }
  return parts.join("");
}

function resolveHttpsUrl(value: string | undefined, base: string): string | undefined {
  return safeHttpsUrl(value, { base });
}

/**
 * 開いている要素の深さ、1ページで作る要素と属性の量、親の子要素リストを扱う量を数え、
 * 上限を超えたら例外を投げて読み込みをやめる treeAdapter を返す。parse5 は要素を積むたびに
 * onItemPush、降ろすたびに onItemPop を対で呼ぶ。要素を作るときは createElement、
 * 子要素リストを探す・ずらすときは insertBefore、insertTextBefore、detachNode を呼ぶ
 */
function createDepthLimitedTreeAdapter(): typeof htmlparser2TreeAdapter {
  let depth = 0;
  let createdElementWeight = 0;
  let childrenListWork = 0;

  /** 子要素リストを扱う処理の量を足し、上限を超えたら例外を投げる */
  function addChildrenListWork(length: number): void {
    childrenListWork += Math.max(1, length);
    if (childrenListWork > MAX_CHILDREN_LIST_WORK) {
      throw new RangeError("HTML child list work is too high");
    }
  }

  return {
    ...htmlparser2TreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      createdElementWeight += 1 + attrs.length;
      if (createdElementWeight > MAX_CREATED_ELEMENT_WEIGHT) {
        throw new RangeError("HTML created element weight is too high");
      }
      return htmlparser2TreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
    onItemPush() {
      depth += 1;
      if (depth > MAX_HTML_DEPTH) {
        throw new RangeError("HTML nesting is too deep");
      }
    },
    onItemPop() {
      depth -= 1;
    },
    insertBefore(parentNode, newNode, referenceNode) {
      addChildrenListWork(parentNode.children.length);
      return htmlparser2TreeAdapter.insertBefore(parentNode, newNode, referenceNode);
    },
    insertTextBefore(parentNode, text, referenceNode) {
      addChildrenListWork(parentNode.children.length);
      return htmlparser2TreeAdapter.insertTextBefore(parentNode, text, referenceNode);
    },
    detachNode(node) {
      if (node.parent) {
        addChildrenListWork(node.parent.children.length);
      }
      return htmlparser2TreeAdapter.detachNode(node);
    },
  };
}

/**
 * 1つのタグの属性数が上限を超えたら例外を投げる tokenizer。
 * parse5 8.1.1 の Tokenizer は、属性を1つ読むたびに同じタグの既存の属性を
 * 順に探すため、属性が多いタグでは属性数の2乗の時間がかかる。
 * 公開 API ではない protected の _leaveAttrName を上書きして、属性を1つ
 * 読み終えた時点で数える。parse5 の更新でこのメソッドが呼ばれなくなると、
 * 上限を1つ超えるタグのテストが失敗する
 */
class LimitedAttributeTokenizer extends Tokenizer {
  protected override _leaveAttrName(): void {
    // 元の処理で属性を追加し、重複を除いたあとの属性数で判定する
    super._leaveAttrName();
    const token = this.currentToken;
    if (token === null || !("attrs" in token)) {
      return;
    }
    if (token.attrs.length > MAX_HTML_ATTRIBUTES_PER_TAG) {
      throw new RangeError("HTML tag has too many attributes");
    }
  }
}

/**
 * cheerio の load と同じ設定（scriptingEnabled: true、treeAdapter）で
 * HTML を文書に解析する
 */
function parseHtmlWithLimits(
  html: string,
  treeAdapter: typeof htmlparser2TreeAdapter,
): ReturnType<typeof htmlparser2TreeAdapter.createDocument> {
  // Parser が作る tokenizer を、属性数の上限付きのものに
  // 差し替えてから解析する
  const parser = new Parser({ scriptingEnabled: true, treeAdapter });
  parser.tokenizer = new LimitedAttributeTokenizer(parser.options, parser);
  parser.tokenizer.write(html, true);
  return parser.document;
}

/** ページの OGP と本文を読む。タイトルが取れないページは展開しない */
export function parseWebPageHtml(html: string, url: string, finalUrl = url): WebPagePreview | null {
  const document = parseHtmlWithLimits(html, createDepthLimitedTreeAdapter());
  const $ = load(document);
  const pageRoot = $.root()[0] as unknown as HtmlNode;
  const meta = collectMetaEntries(pageRoot);
  const title = metaContent(meta.byProperty, meta.byName, "og:title", "twitter:title")
    ?? (meta.titleElement ? extractRawText(meta.titleElement).trim() : "");
  if (!title) return null;
  const description = metaContent(
    meta.byProperty, meta.byName, "og:description", "twitter:description", "description",
  );
  const siteName = metaContent(meta.byProperty, meta.byName, "og:site_name", "application-name");
  const imageUrl = resolveHttpsUrl(
    metaContent(
      meta.byProperty,
      meta.byName,
      "og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src",
    ),
    finalUrl,
  );
  const imageAlt = metaContent(meta.byProperty, meta.byName, "og:image:alt", "twitter:image:alt");
  const twitterCard = metaContent(meta.byProperty, meta.byName, "twitter:card");
  const largeImage = twitterCard?.toLowerCase() !== "summary";
  const text = extractMainText(pageRoot);
  return {
    url,
    title: compactText(title, MAX_TITLE_CHARS),
    ...(description ? { description: compactText(description, MAX_DESCRIPTION_CHARS) } : {}),
    ...(siteName ? { siteName: compactText(siteName, 100) } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(imageAlt ? { imageAlt: compactText(imageAlt, 1_000) } : {}),
    largeImage,
    text,
  };
}

/**
 * X の記事カードと同じ構成のカード。大きな画像のページは記事画像をメディアギャラリーに、
 * それ以外は右側の小さなサムネイルにする。タイトルと説明は翻訳の対象にする。
 */
export function webPreviewToDocument(page: WebPagePreview): PreviewDocument {
  const largeImage = page.imageUrl && page.largeImage ? page.imageUrl : undefined;
  const thumbnailUrl = page.imageUrl && !largeImage ? page.imageUrl : undefined;
  const imageDescription = page.imageAlt ?? "記事の画像";
  const host = new URL(page.url).hostname;
  const siteLabel = page.siteName && page.siteName.toLowerCase() !== host.toLowerCase()
    ? `${page.siteName} · ${host}`
    : host;
  const text: PreviewTextBlock = {
    type: "text",
    id: "card",
    ...(thumbnailUrl ? { thumbnailUrl, thumbnailDescription: imageDescription } : {}),
    lines: [
      { prefix: "🔗 ", parts: [{ text: page.title, translationKey: "title", strong: true }] },
      ...(page.description ? [{ parts: [{ text: page.description, translationKey: "description" }] }] : []),
      { prefix: "-# ", parts: [{ text: siteLabel }] },
    ],
  };
  return {
    version: 1,
    source: "web",
    url: page.url,
    openLabel: "リンクを開く",
    summaryAction: true,
    blocks: [
      ...(largeImage
        ? [{ type: "media" as const, id: "card-media", items: [{ url: largeImage, description: imageDescription }] }]
        : []),
      text,
    ],
  };
}
