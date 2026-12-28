export type ParsedCustomId = {
  domain: string;
  action: string;
  shortId: string;
};

export function parseCustomId(customId: string): ParsedCustomId | null {
  const parts = customId.split(":");
  if (parts.length < 3) return null;
  const [domain, action, ...rest] = parts;
  const shortId = rest.join(":");
  if (!domain || !action || !shortId) return null;
  return { domain, action, shortId };
}

// customId が接頭辞で始まっていれば、接頭辞より後ろの文字列を返す。始まっていなければ null を返す。
// 新しく作る customId の区切り文字は `:` を使う。`|` 区切りの既存の customId は、
// 投稿済みのボタンが動くようにそのまま読む。
export function getCustomIdSuffix(customId: string, prefix: string): string | null {
  if (!customId.startsWith(prefix)) {
    return null;
  }
  return customId.slice(prefix.length);
}
