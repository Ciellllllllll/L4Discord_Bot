// 異議申し立て: 空の値を、画面や保存に使う代わりの文字列へ置き換える。
export function safeText(value: unknown, fallback = "-"): string {
  const t = value === null || value === undefined ? "" : String(value).trim();
  return t || fallback;
}
