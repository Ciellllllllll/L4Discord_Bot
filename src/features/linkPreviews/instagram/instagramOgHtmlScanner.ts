const RAWTEXT_TAGS: ReadonlySet<string> = new Set([
  "script", "style", "xmp", "iframe", "noembed", "noframes", "noscript",
]);
const RCDATA_TAGS: ReadonlySet<string> = new Set(["title", "textarea"]);
// 外部コンテンツ内で HTML の要素として扱われると、SVG や MathML の外へ戻るタグ
const FOREIGN_BREAKOUT_TAGS: ReadonlySet<string> = new Set([
  "b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em",
  "embed", "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing",
  "menu", "meta", "nobr", "ol", "p", "pre", "ruby", "s", "small", "span", "strike", "strong",
  "sub", "sup", "table", "tt", "u", "ul", "var",
]);
const SCRIPT_TAG_NAME = "script";
const CHAR_BANG = 0x21;
const CHAR_DOUBLE_QUOTE = 0x22;
const CHAR_SINGLE_QUOTE = 0x27;
const CHAR_HYPHEN_MINUS = 0x2d;
const CHAR_SLASH = 0x2f;
const CHAR_LESS_THAN = 0x3c;
const CHAR_EQUALS = 0x3d;
const CHAR_GT = 0x3e;
const CHAR_QUESTION = 0x3f;

export type RawMetaAttributes = {
  hasProperty: boolean;
  property: string;
  hasName: boolean;
  name: string;
  hasContent: boolean;
  content: string;
};

type ParsedTag = {
  end: number;
  name: string;
  closed: boolean;
  meta?: RawMetaAttributes;
};

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isHtmlWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

function isTagNameDelimiter(code: number): boolean {
  return isHtmlWhitespace(code) || code === CHAR_SLASH || code === CHAR_GT;
}

/**
 * `<` から始まる開始タグ・終了タグを読み、タグ名と属性を返す。
 * meta タグのときだけ属性値を記録し、それ以外のタグは終端の `>` まで読み飛ばす。
 */
function parseTag(html: string, open: number, isEndTag: boolean): ParsedTag {
  const length = html.length;
  let index = open + (isEndTag ? 2 : 1);
  const nameStart = index;
  while (index < length && !isTagNameDelimiter(html.charCodeAt(index))) {
    index += 1;
  }
  const name = html.slice(nameStart, index).toLowerCase();
  let meta: RawMetaAttributes | undefined;
  if (!isEndTag && name === "meta") {
    meta = { hasProperty: false, property: "", hasName: false, name: "", hasContent: false, content: "" };
  }
  let closed = false;

  // 属性の名前と値を HTML の属性構文に沿って読む
  while (index < length) {
    let code = html.charCodeAt(index);
    while (index < length && (isHtmlWhitespace(code) || code === CHAR_SLASH)) {
      index += 1;
      code = html.charCodeAt(index);
    }
    if (index >= length) {
      break;
    }
    if (code === CHAR_GT) {
      closed = true;
      index += 1;
      break;
    }

    const attributeStart = index;
    while (index < length) {
      code = html.charCodeAt(index);
      if (isHtmlWhitespace(code) || code === CHAR_SLASH || code === CHAR_GT || code === CHAR_EQUALS) {
        break;
      }
      index += 1;
    }
    if (index === attributeStart) {
      // `<meta =x>` のような不正な属性名でも無限ループしないように1文字進める
      index += 1;
    }
    const attributeName = html.slice(attributeStart, index).toLowerCase();

    while (index < length && isHtmlWhitespace(html.charCodeAt(index))) {
      index += 1;
    }
    let attributeValue = "";
    if (index < length && html.charCodeAt(index) === CHAR_EQUALS) {
      index += 1;
      while (index < length && isHtmlWhitespace(html.charCodeAt(index))) {
        index += 1;
      }
      if (index < length) {
        code = html.charCodeAt(index);
        if (code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE) {
          const quote = html[index]!;
          index += 1;
          const valueStart = index;
          const close = html.indexOf(quote, index);
          if (close < 0) {
            attributeValue = html.slice(valueStart);
            index = length;
          } else {
            attributeValue = html.slice(valueStart, close);
            index = close + 1;
          }
        } else {
          const valueStart = index;
          while (index < length) {
            code = html.charCodeAt(index);
            if (isHtmlWhitespace(code) || code === CHAR_GT) {
              break;
            }
            index += 1;
          }
          attributeValue = html.slice(valueStart, index);
        }
      }
    }

    if (meta) {
      if (attributeName === "property" && !meta.hasProperty) {
        meta.hasProperty = true;
        meta.property = attributeValue;
      } else if (attributeName === "name" && !meta.hasName) {
        meta.hasName = true;
        meta.name = attributeValue;
      } else if (attributeName === "content" && !meta.hasContent) {
        meta.hasContent = true;
        meta.content = attributeValue;
      }
    }
  }

  return { end: index, name, closed, ...(meta ? { meta } : {}) };
}

/** HTML コメントの終端を読み、次の位置を返す。`<!-->` や `<!--->`、`--!>` も閉じたものとして扱う。 */
function skipComment(html: string, contentStart: number): number {
  const length = html.length;
  if (contentStart >= length) {
    return length;
  }
  if (html.charCodeAt(contentStart) === CHAR_GT) {
    return contentStart + 1;
  }
  if (html.charCodeAt(contentStart) === CHAR_HYPHEN_MINUS && html.charCodeAt(contentStart + 1) === CHAR_GT) {
    return contentStart + 2;
  }
  const normalEnd = html.indexOf("-->", contentStart);
  const bangEnd = html.indexOf("--!>", contentStart);
  if (normalEnd < 0 && bangEnd < 0) {
    return length;
  }
  if (bangEnd < 0 || (normalEnd >= 0 && normalEnd < bangEnd)) {
    return normalEnd + 3;
  }
  return bangEnd + 4;
}

function matchesScriptName(html: string, nameStart: number): boolean {
  const nameEnd = nameStart + SCRIPT_TAG_NAME.length;
  if (html.slice(nameStart, nameEnd).toLowerCase() !== SCRIPT_TAG_NAME) {
    return false;
  }
  return isTagNameDelimiter(html.charCodeAt(nameEnd));
}

type ScriptDataState =
  | "data"
  | "escaped"
  | "escapedDash"
  | "escapedDashDash"
  | "doubleEscaped"
  | "doubleEscapedDash"
  | "doubleEscapedDashDash";

/**
 * `<script>` の中身を HTML の script data 状態に沿って読み飛ばし、終了タグの後ろを返す。
 * `<!--` で囲まれた中に `<script>` が入れ子になっても、終了タグを途中で閉じないようにする。
 */
function skipScriptData(html: string, start: number): number {
  const length = html.length;
  let index = start;
  let state: ScriptDataState = "data";

  while (index < length) {
    const code = html.charCodeAt(index);

    // script data: `<!--` でエスケープ状態へ、`</script` で終了する
    if (state === "data") {
      if (code === CHAR_LESS_THAN) {
        if (html.startsWith("<!--", index)) {
          state = "escapedDashDash";
          index += 4;
          continue;
        }
        if (html.charCodeAt(index + 1) === CHAR_SLASH && matchesScriptName(html, index + 2)) {
          return parseTag(html, index, true).end;
        }
      }
      index += 1;
      continue;
    }

    // script data escaped: `-->` で data へ戻り、`<script` で二重エスケープへ入る
    if (state === "escaped" || state === "escapedDash" || state === "escapedDashDash") {
      if (code === CHAR_GT && state === "escapedDashDash") {
        state = "data";
        index += 1;
        continue;
      }
      if (code === CHAR_HYPHEN_MINUS) {
        state = state === "escaped" ? "escapedDash" : "escapedDashDash";
        index += 1;
        continue;
      }
      if (code === CHAR_LESS_THAN) {
        if (html.charCodeAt(index + 1) === CHAR_SLASH && matchesScriptName(html, index + 2)) {
          return parseTag(html, index, true).end;
        }
        if (matchesScriptName(html, index + 1)) {
          state = "doubleEscaped";
          index += 1 + SCRIPT_TAG_NAME.length;
          continue;
        }
      }
      if (state !== "escaped") {
        state = "escaped";
      }
      index += 1;
      continue;
    }

    // script data double escaped: `</script` で escaped へ戻る
    if (code === CHAR_GT && state === "doubleEscapedDashDash") {
      state = "data";
      index += 1;
      continue;
    }
    if (code === CHAR_HYPHEN_MINUS) {
      state = state === "doubleEscaped" ? "doubleEscapedDash" : "doubleEscapedDashDash";
      index += 1;
      continue;
    }
    if (code === CHAR_LESS_THAN) {
      if (html.charCodeAt(index + 1) === CHAR_SLASH && matchesScriptName(html, index + 2)) {
        state = "escaped";
        index += 2 + SCRIPT_TAG_NAME.length;
        continue;
      }
      state = "doubleEscaped";
      index += 1;
      continue;
    }
    if (state !== "doubleEscaped") {
      state = "doubleEscaped";
    }
    index += 1;
  }
  return length;
}

/** 生テキスト要素・RCDATA 要素の終了タグまでを読み飛ばし、終了タグの後ろを返す。 */
function skipRawText(html: string, start: number, tagName: string): number {
  if (tagName === SCRIPT_TAG_NAME) {
    return skipScriptData(html, start);
  }
  let searchFrom = start;
  while (searchFrom < html.length) {
    const candidate = html.indexOf("</", searchFrom);
    if (candidate < 0) {
      return html.length;
    }
    const nameStart = candidate + 2;
    const nameEnd = nameStart + tagName.length;
    if (html.slice(nameStart, nameEnd).toLowerCase() === tagName) {
      if (isTagNameDelimiter(html.charCodeAt(nameEnd))) {
        return parseTag(html, candidate, true).end;
      }
    }
    searchFrom = candidate + 2;
  }
  return html.length;
}

/** HTML を先頭から線形に走査し、出現順の `<meta>` タグの属性値を返す。 */
export function scanHtmlMetaAttributes(html: string): RawMetaAttributes[] {
  const metas: RawMetaAttributes[] = [];
  const length = html.length;
  let position = 0;
  let foreignDepth = 0;
  let selectDepth = 0;

  // タグ・コメント・生テキストを先頭から順にたどる
  while (position < length) {
    const open = html.indexOf("<", position);
    if (open < 0 || open + 1 >= length) {
      break;
    }
    const next = html.charCodeAt(open + 1);

    if (next === CHAR_BANG) {
      if (html.startsWith("<!--", open)) {
        position = skipComment(html, open + 4);
      } else if (foreignDepth > 0 && html.startsWith("<![CDATA[", open)) {
        const cdataEnd = html.indexOf("]]>", open + 9);
        position = cdataEnd < 0 ? length : cdataEnd + 3;
      } else {
        const bogusEnd = html.indexOf(">", open + 2);
        position = bogusEnd < 0 ? length : bogusEnd + 1;
      }
      continue;
    }

    if (next === CHAR_QUESTION) {
      const bogusEnd = html.indexOf(">", open + 2);
      position = bogusEnd < 0 ? length : bogusEnd + 1;
      continue;
    }

    if (next === CHAR_SLASH) {
      const afterSlash = html.charCodeAt(open + 2);
      if (!isAsciiLetter(afterSlash)) {
        if (afterSlash === CHAR_GT) {
          position = open + 3;
        } else {
          const bogusEnd = html.indexOf(">", open + 2);
          position = bogusEnd < 0 ? length : bogusEnd + 1;
        }
        continue;
      }
      const endTag = parseTag(html, open, true);
      position = endTag.end;
      if (endTag.name === "select" && selectDepth > 0) {
        selectDepth -= 1;
      } else if ((endTag.name === "svg" || endTag.name === "math") && foreignDepth > 0) {
        foreignDepth -= 1;
      }
      continue;
    }

    if (!isAsciiLetter(next)) {
      position = open + 1;
      continue;
    }

    const startTag = parseTag(html, open, false);
    position = startTag.end;
    const tagName = startTag.name;

    if (tagName === "svg" || tagName === "math") {
      foreignDepth += 1;
      continue;
    }
    if (foreignDepth > 0) {
      if (!FOREIGN_BREAKOUT_TAGS.has(tagName)) {
        continue;
      }
      foreignDepth = 0;
    }
    if (selectDepth > 0) {
      if (tagName === "select" || tagName === "input" || tagName === "keygen" || tagName === "textarea") {
        selectDepth = 0;
      }
    } else if (tagName === "select") {
      selectDepth += 1;
      continue;
    }
    if (tagName === "plaintext") {
      position = length;
      continue;
    }
    if (tagName === "meta") {
      if (startTag.closed && selectDepth === 0 && startTag.meta) {
        metas.push(startTag.meta);
      }
      continue;
    }
    if (RAWTEXT_TAGS.has(tagName) || RCDATA_TAGS.has(tagName)) {
      position = skipRawText(html, position, tagName);
    }
  }
  return metas;
}
