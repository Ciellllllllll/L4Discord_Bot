const MARKDOWN_FENCE = "```";
const MARKDOWN_FENCE_LENGTH = MARKDOWN_FENCE.length;
const MIN_FENCED_LENGTH = MARKDOWN_FENCE_LENGTH * 2;

// AI の応答が前後を Markdown のコード囲みで囲まれていれば、囲みと先頭の json を外す。
export function stripOptionalMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_FENCED_LENGTH) {
    return trimmed;
  }
  if (!trimmed.startsWith(MARKDOWN_FENCE) || !trimmed.endsWith(MARKDOWN_FENCE)) {
    return trimmed;
  }

  const inner = trimmed.slice(MARKDOWN_FENCE_LENGTH, -MARKDOWN_FENCE_LENGTH);
  return inner.replace(/^json/i, "").trim();
}

// 前後の空白を除き、上限を超える文字列を省略記号付きで切り詰める。
export function trimMax(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}
