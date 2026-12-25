/** 要約に使う本文の上限。AI に渡すときにさらに切り詰める */
const MAX_TEXT_CHARS = 12_000;
/** 本文として採用する最小の文字数。これより短い article などは次の候補へ回る */
const MIN_MAIN_TEXT_LENGTH = 200;
/** 本文の走査で見るノード数の上限。実ページ最大43103の約11.6倍で、1ページ全体で通算する */
const MAX_TEXT_SCAN_NODES = 500_000;
/** 本文の走査で見る文字数の上限。実ページ最大49309の約12.2倍で、1ページ全体で通算する */
const MAX_TEXT_SCAN_CHARS = 600_000;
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

/** cheerio が作る DOM のうち、ここで読む項目だけを型にする */
export type HtmlNode = {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: HtmlNode[];
};

/** 1ページの本文の走査で使ったノード数と文字数。上限に達したらページの走査全体をやめる */
type TextScanState = {
  nodeCount: number;
  charCount: number;
  isStopped: boolean;
};

/** 子ノードを逆順に積む。スタックから取り出すと文書順になる */
export function pushChildrenReversed(stack: HtmlNode[], node: HtmlNode): void {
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

/** 走査中ならノードを1つ数える。上限に達していたら走査全体をやめて false を返す */
function countScanNode(scan: TextScanState): boolean {
  if (scan.nodeCount >= MAX_TEXT_SCAN_NODES) {
    scan.isStopped = true;
    return false;
  }
  scan.nodeCount += 1;
  return true;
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
 * 取り除く要素の子孫は飛ばす。本文の上限か走査の上限に達したら残りを数えずにやめる
 */
function extractNormalizedText(node: HtmlNode, maxChars: number, scan: TextScanState): string {
  if (maxChars <= 0 || scan.isStopped) {
    return "";
  }
  const stack: HtmlNode[] = [];
  pushChildrenReversed(stack, node);
  let result = "";
  let hasPendingSpace = false;
  while (!scan.isStopped && stack.length > 0) {
    if (!countScanNode(scan)) {
      break;
    }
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
        if (scan.charCount >= MAX_TEXT_SCAN_CHARS) {
          scan.isStopped = true;
          return result;
        }
        scan.charCount += 1;
        if (isWhitespaceCode(data.charCodeAt(i))) {
          if (result.length > 0) {
            hasPendingSpace = true;
          }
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

/** node が本文を取るルートの候補に合うか */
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
function findFirstContentRoot(
  root: HtmlNode,
  selector: ContentRootSelector,
  scan: TextScanState,
): HtmlNode | null {
  const stack: HtmlNode[] = [];
  pushChildrenReversed(stack, root);
  while (!scan.isStopped && stack.length > 0) {
    if (!countScanNode(scan)) {
      break;
    }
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
function extractRootText(root: HtmlNode, scan: TextScanState): string {
  let joined = "";
  const stack: HtmlNode[] = [];
  pushChildrenReversed(stack, root);
  while (!scan.isStopped && stack.length > 0 && joined.length < MAX_TEXT_CHARS) {
    if (!countScanNode(scan)) {
      break;
    }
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
        joined = extractNormalizedText(node, MAX_TEXT_CHARS, scan);
        if (joined.length === 0) {
          continue;
        }
      } else {
        const remaining = MAX_TEXT_CHARS - joined.length - 1;
        if (remaining > 0) {
          const blockText = extractNormalizedText(node, remaining, scan);
          if (blockText.length === 0) {
            continue;
          }
          joined += `\n${blockText}`;
        } else {
          // 残りが改行1文字だけのときも、後ろに本文ブロックがあるかを確かめる
          if (extractNormalizedText(node, 1, scan).length === 0) {
            continue;
          }
          joined += "\n";
        }
      }
    }
    if (scan.isStopped) {
      break;
    }
    pushChildrenReversed(stack, node);
  }
  if (joined.length > 0) {
    return joined;
  }
  return extractNormalizedText(root, MAX_TEXT_CHARS, scan);
}

/**
 * ナビゲーションや広告を除いた本文。記事（article・main）があればそこから取る。
 * 走査の上限に達したら、そこまでに集めた本文を返して次の候補へ進まない
 */
export function extractMainText(root: HtmlNode): string {
  const scan: TextScanState = { nodeCount: 0, charCount: 0, isStopped: false };
  let lastText = "";
  for (const selector of CONTENT_ROOT_SELECTORS) {
    if (scan.isStopped) {
      return lastText;
    }
    const contentRoot = findFirstContentRoot(root, selector, scan);
    if (contentRoot === null) {
      if (scan.isStopped) {
        return lastText;
      }
      continue;
    }
    const text = extractRootText(contentRoot, scan);
    if (text.length > 0) {
      lastText = text;
    }
    if (text.length >= MIN_MAIN_TEXT_LENGTH || selector === "body" || scan.isStopped) {
      return lastText;
    }
  }
  return "";
}
