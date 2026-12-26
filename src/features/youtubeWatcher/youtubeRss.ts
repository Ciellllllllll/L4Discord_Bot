import { parseXml, selectElements, selectFirst, selectFirstText } from "../../core/markup.js";

const CHANNEL_URL_PATTERN = /^https:\/\/(?:www\.)?youtube\.com\/channel\/(UC[\w-]+)\/?$/i;
const FEED_URL = "https://www.youtube.com/feeds/videos.xml";
const XML_QUERY = { xmlMode: true } as const;

export type YouTubeChannelUrl = {
  channelId: string;
  canonicalUrl: string;
};

export type YouTubeFeedEntry = {
  videoId: string;
  title: string;
  channelTitle: string;
  publishedAt: string;
  videoUrl: string;
  thumbnailUrl: string | null;
};

export function parseYouTubeChannelUrl(value: string): YouTubeChannelUrl | null {
  const match = CHANNEL_URL_PATTERN.exec(value.trim());
  if (!match?.[1]) return null;
  const channelId = match[1];
  return { channelId, canonicalUrl: `https://www.youtube.com/channel/${channelId}` };
}

function validHttpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function parseYouTubeChannelFeed(xml: string): YouTubeFeedEntry[] {
  const feed = parseXml(xml);
  const channelTitle = selectFirstText(feed, "feed > title", XML_QUERY).trim();
  if (!channelTitle) throw new Error("RSSにチャンネル名がありません。");
  const entries: YouTubeFeedEntry[] = [];
  for (const entry of selectElements(feed, "feed > entry", XML_QUERY)) {
    const videoId = selectFirstText(entry, "yt\\:videoId", XML_QUERY).trim();
    const title = selectFirstText(entry, "title", XML_QUERY).trim();
    const publishedAtRaw = selectFirstText(entry, "published", XML_QUERY).trim();
    const publishedAtMs = Date.parse(publishedAtRaw);
    const videoLink = selectFirst(entry, "link[rel='alternate']", XML_QUERY);
    const videoUrl = validHttpsUrl(videoLink?.attribs.href ?? "");
    if (!videoId || !title || !Number.isFinite(publishedAtMs) || !videoUrl) {
      continue;
    }
    const thumbnail = selectFirst(entry, "media\\:thumbnail", XML_QUERY);
    const thumbnailUrl = validHttpsUrl(thumbnail?.attribs.url ?? "");
    entries.push({
      videoId,
      title,
      channelTitle,
      publishedAt: new Date(publishedAtMs).toISOString(),
      videoUrl,
      thumbnailUrl,
    });
  }
  return entries;
}

export async function fetchYouTubeChannelFeed(
  channelId: string,
  options: { fetcher?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ ok: true; entries: YouTubeFeedEntry[] } | { ok: false; error: string }> {
  try {
    const url = new URL(FEED_URL);
    url.searchParams.set("channel_id", channelId);
    const response = await (options.fetcher ?? fetch)(url.toString(), { signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
    if (!response.ok) return { ok: false, error: `RSSの取得に失敗しました。(HTTP ${response.status})` };
    try {
      return { ok: true, entries: parseYouTubeChannelFeed(await response.text()) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "RSSの解析に失敗しました。" };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError") ? "RSSの取得がタイムアウトしました。" : "RSSの取得に失敗しました。" };
  }
}
