import { selectAll, selectOne } from "css-select";
import { textContent, type getElementsByTagName } from "domutils";
import { parseDocument } from "htmlparser2";
import { parse } from "parse5";
import { adapter as htmlparser2TreeAdapter } from "parse5-htmlparser2-tree-adapter";

export type MarkupDocument = ReturnType<typeof parseDocument>;
export type MarkupElement = ReturnType<typeof getElementsByTagName>[number];
type MarkupNode = MarkupDocument | MarkupElement;
/** XML は要素名と属性名の大文字・小文字を区別するため、検索のときも xmlMode を指定する */
type MarkupQueryOptions = { xmlMode?: boolean };

/** HTML を、ブラウザと同じ規則（閉じ忘れの補完など）で文書に解析する */
export function parseHtml(html: string): MarkupDocument {
  return parse(html, { treeAdapter: htmlparser2TreeAdapter });
}

/** RSS などの XML を文書に解析する。検索には `{ xmlMode: true }` を渡す */
export function parseXml(xml: string): MarkupDocument {
  return parseDocument(xml, { xmlMode: true });
}

/** root の子孫から、CSS セレクタに合う要素を文書順にすべて返す */
export function selectElements(
  root: MarkupNode,
  selector: string,
  options: MarkupQueryOptions = {},
): MarkupElement[] {
  return selectAll<MarkupNode, MarkupElement>(selector, root, options);
}

/** root の子孫から、CSS セレクタに合う最初の要素を返す */
export function selectFirst(
  root: MarkupNode,
  selector: string,
  options: MarkupQueryOptions = {},
): MarkupElement | null {
  return selectOne<MarkupNode, MarkupElement>(selector, root, options);
}

/** CSS セレクタに合う最初の要素の文字を返す。要素が無ければ空文字 */
export function selectFirstText(
  root: MarkupNode,
  selector: string,
  options: MarkupQueryOptions = {},
): string {
  const element = selectFirst(root, selector, options);
  return element ? textContent(element) : "";
}
