import { load } from "cheerio";
import { URL } from "node:url";
import type { PreviewDocument, PreviewTextBlock } from "../shared/previewDocument.js";
import {
  compactText,
  MARKDOWN_TRIM_TAIL_CHARS,
  safeHttpsUrl,
  stripUrlTail as sharedStripUrlTail,
} from "../shared/urlUtils.js";
import { extractSteamLinks } from "../steam/steamPreviewSource.js";

const WEB_URL_PATTERN = /https:\/\/[^\s<>\u3000]+/giu;
/** 1投稿でページを取得してカードにするリンクの数。超えた分は取得せず「ほかのリンク」カードにまとめる */
export const MAX_WEB_PREVIEWS = 3;
/** 「ほかのリンク」カードに並べるリンクの上限 */
const MAX_WEB_TARGETS = 20;
const MAX_LINK_BUTTON_URL_LENGTH = 512;
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 300;
/** 要約に使う本文の上限。AI に渡すときにさらに切り詰める */
const MAX_TEXT_CHARS = 12_000;
/** 本文として採用する最小の文字数。これより短い article などは次の候補へ回る */
const MIN_MAIN_TEXT_LENGTH = 200;
/** 本文から取り除く要素のタグ名。script と style は name がタグ名と同じ */
const REMOVED_ELEMENT_NAMES = new Set([
  "script", "style", "noscript", "template", "svg", "iframe",
  "form", "nav", "header", "footer", "aside",
]);
/** 本文として行を拾う要素のタグ名 */
const TEXT_BLOCK_NAMES = new Set(["h1", "h2", "h3", "h4", "p", "li", "blockquote", "pre", "td"]);
/** 本文を取るルートの候補。先頭ほど優先する */
const CONTENT_ROOT_SELECTORS = ["article", "main", "[role='main']", "body"] as const;
type ContentRootSelector = (typeof CONTENT_ROOT_SELECTORS)[number];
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

/** cheerio が作る DOM のうち、ここで読む項目だけを型にする */
type HtmlNode = {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: HtmlNode[];
};

function pushChildrenReversed(stack: HtmlNode[], node: HtmlNode): void {
  const children = node.children;
  if (!children) {
    return;
  }
  for (let i = children.length - 1; i >= 0; i -= 1) {
    stack.push(children[i]);
  }
}

/** 本文から取り除く要素か。script と style は名前で判定する */
function isRemovedElement(node: HtmlNode): boolean {
  if (node.name !== undefined && REMOVED_ELEMENT_NAMES.has(node.name)) {
    return true;
  }
  return node.attribs?.["aria-hidden"] === "true";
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

/** 空白を1文字の半角スペースにまとめる。正規表現の \s と同じ文字を空白として扱う */
function isWhitespaceCode(code: number): boolean {
  return code === 0x20
    || (code >= 0x09 && code <= 0x0d)
    || code === 0xa0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
    || code === 0xfeff;
}

/**
 * 要素の文字を、余分な空白と前後の空白を除いた形で maxChars 文字まで取り出す。
 * 取り除く要素の子孫は飛ばす。本文の上限に達したら残りを数えずにやめる
 */
function extractNormalizedText(node: HtmlNode, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  const stack: HtmlNode[] = [];
  pushChildrenReversed(stack, node);
  let result = "";
  let hasPendingSpace = false;
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    if (isRemovedElement(current)) {
      continue;
    }

    // 文字ノードは空白の連続を1つにまとめ、前後に余分な空白が残らないようにする
    if (current.type === "text") {
      const data = current.data ?? "";
      for (let i = 0; i < data.length; i += 1) {
        if (isWhitespaceCode(data.charCodeAt(i))) {
          if (result.length > 0) hasPendingSpace = true;
          continue;
        }
        if (hasPendingSpace) {
          result += " ";
          hasPendingSpace = false;
          if (result.length >= maxChars) {
            return result;
          }
        }
        result += data[i];
        if (result.length >= maxChars) {
          return result;
        }
      }
      continue;
    }
    if (current.type === "comment") {
      continue;
    }
    pushChildrenReversed(stack, current);
  }
  return result;
}

function matchesContentRoot(node: HtmlNode, selector: ContentRootSelector): boolean {
  if (selector === "article") {
    return node.name === "article";
  }
  if (selector === "main") {
    return node.name === "main";
  }
  if (selector === "[role='main']") {
    return node.attribs?.role === "main";
  }
  return node.name === "body";
}

/** 取り除く要素を飛ばして、selector に合う最初の要素を文書順で探す */
function findFirstContentRoot(root: HtmlNode, selector: ContentRootSelector): HtmlNode | null {
  const stack: HtmlNode[] = [];
  pushChildrenReversed(stack, root);
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      break;
    }
    if (isRemovedElement(node)) {
      continue;
    }
    if (matchesContentRoot(node, selector)) {
      return node;
    }
    pushChildrenReversed(stack, node);
  }
  return null;
}

/** ルート要素の中の本文ブロックを文書順に拾い、上限に達するまで連結する */
function extractRootText(root: HtmlNode): string {
  let joined = "";
  const stack: HtmlNode[] = [];
  pushChildrenReversed(stack, root);
  while (stack.length > 0 && joined.length < MAX_TEXT_CHARS) {
    const node = stack.pop();
    if (node === undefined) {
      break;
    }
    if (isRemovedElement(node)) {
      continue;
    }

    // 本文ブロックは、入れ子のブロックも含めた文字をそのまま1行として扱う
    if (node.name !== undefined && TEXT_BLOCK_NAMES.has(node.name)) {
      if (joined.length === 0) {
        joined = extractNormalizedText(node, MAX_TEXT_CHARS);
        if (joined.length === 0) {
          continue;
        }
      } else {
        const remaining = MAX_TEXT_CHARS - joined.length - 1;
        if (remaining > 0) {
          const blockText = extractNormalizedText(node, remaining);
          if (blockText.length === 0) {
            continue;
          }
          joined += `\n${blockText}`;
        } else {
          // 残りが改行1文字だけのときも、後ろに本文ブロックがあるかを確かめる
          if (extractNormalizedText(node, 1).length === 0) {
            continue;
          }
          joined += "\n";
        }
      }
    }
    pushChildrenReversed(stack, node);
  }
  if (joined.length > 0) {
    return joined;
  }
  return extractNormalizedText(root, MAX_TEXT_CHARS);
}

function resolveHttpsUrl(value: string | undefined, base: string): string | undefined {
  return safeHttpsUrl(value, { base });
}

/** ナビゲーションや広告を除いた本文。記事（article・main）があればそこから取る */
function extractMainText(root: HtmlNode): string {
  for (const selector of CONTENT_ROOT_SELECTORS) {
    const contentRoot = findFirstContentRoot(root, selector);
    if (contentRoot === null) {
      continue;
    }
    const text = extractRootText(contentRoot);
    if (text.length >= MIN_MAIN_TEXT_LENGTH || selector === "body") {
      return text;
    }
  }
  return "";
}

/** ページの OGP と本文を読む。タイトルが取れないページは展開しない */
export function parseWebPageHtml(html: string, url: string, finalUrl = url): WebPagePreview | null {
  const $ = load(html);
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
