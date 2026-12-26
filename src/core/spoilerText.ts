/** Discord が隠して表示する、|| で囲まれた文。 */
export const SPOILER_TEXT_RE = /\|\|([\s\S]+?)\|\|/g;
const SPOILER_MARK = "||";

/**
 * 文を上限の文字数で切る。ネタバレ文の途中で切れるときは、残りが見えないように || で閉じ直す。
 * 閉じる || と、切った印の suffix も上限の文字数に含める。
 */
export function truncateKeepingSpoiler(text: string, maxLength: number, suffix = ""): string {
  if (text.length <= maxLength) {
    return text;
  }

  // 切る位置をまたぐネタバレ文を探す。
  const end = maxLength - suffix.length;
  const cutSpoiler = [...text.matchAll(SPOILER_TEXT_RE)]
    .find((match) => match.index < end && end < match.index + match[0].length);
  if (!cutSpoiler) {
    return `${text.slice(0, end)}${suffix}`;
  }

  // 閉じる || を入れると中身が残らないときは、ネタバレ文ごと除く。
  const spoilerEnd = end - SPOILER_MARK.length;
  if (spoilerEnd <= cutSpoiler.index + SPOILER_MARK.length) {
    return `${text.slice(0, cutSpoiler.index)}${suffix}`;
  }
  return `${text.slice(0, spoilerEnd)}${suffix}${SPOILER_MARK}`;
}
