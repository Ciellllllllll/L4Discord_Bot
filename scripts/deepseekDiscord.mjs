// Discord の通知では総評しか見えないため、見つかった指摘の一覧を総評の下に並べる。
// Discord の embed の description は 4096 文字までなので、余裕を持って収める。

const maxDescriptionChars = 3800;
const maxSummaryChars = 1200;

function clip(text, maxLength) {
  const value = String(text ?? "");
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1).toWellFormed()}…`;
}

// AI の文章に [表示名](URL) があると、行き先を隠したリンクになるため崩す
function breakLinks(text) {
  return text.replace(/\]\s*\(/g, "] (");
}

// 指摘のタイトルは AI が書いた文字列なので、Discord の装飾（`、*、~ など）が崩れないよう単純な文字にそろえる。
// _ は risk_level のような名前に使われるため残す
function plainText(text) {
  return breakLinks(String(text ?? "").replace(/[`*~|>\r\n]+/g, " ").replace(/\s+/g, " ").trim());
}

/**
 * 総評に、指摘を「重要度 ファイル:行 タイトル」の1行ずつで並べた文字列を返す。
 * 入りきらない指摘は「ほか N件」にまとめる。指摘がなければ総評だけを返す。
 */
export function buildDiscordDescription(summary, comments, severityLabel) {
  // 閉じられない ` があると下の指摘一覧までコード表示になるため取り除く
  const text = clip(breakLinks(String(summary ?? "総評はありません。").replaceAll("`", "")), comments.length === 0 ? maxDescriptionChars : maxSummaryChars);
  if (comments.length === 0) return text;

  const header = `${text}\n\n**見つかった指摘（${comments.length}件）**`;
  const lines = comments.map((comment) =>
    `- \`${severityLabel(comment.severity)}\` \`${plainText(comment.path)}:${comment.line}\` ${clip(plainText(comment.title), 120)}`,
  );

  let description = header;
  let shown = 0;
  for (const line of lines) {
    // 「ほか N件」の行を足す余地を残しておく
    if (description.length + line.length + 20 > maxDescriptionChars) break;
    description += `\n${line}`;
    shown += 1;
  }
  if (shown < lines.length) description += `\n- ほか${lines.length - shown}件`;
  return description;
}
