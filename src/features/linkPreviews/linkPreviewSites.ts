import { createGithubPreviewSite, type GithubPreviewSiteDeps } from "./github/githubPreviewSite.js";
import { createInstagramPreviewSite, type InstagramPreviewSiteDeps } from "./instagram/instagramPreviewSite.js";
import type { LinkPreviewHandlerDeps, LinkPreviewReplyDeps, LinkPreviewSite } from "./shared/linkPreviewSite.js";
import { createSteamPreviewSite, type SteamPreviewSiteDeps } from "./steam/steamPreviewSite.js";
import { createTikTokPreviewSite, type TikTokPreviewSiteDeps } from "./tiktok/tiktokPreviewSite.js";
import { createTwitterPreviewSite, type TwitterPreviewSiteDeps } from "./twitter/twitterPreviewSite.js";
import { createWebPreviewSite, type WebPreviewSiteDeps } from "./web/webPreviewSite.js";
import { createYouTubePreviewSite, type YouTubePreviewSiteDeps } from "./youtube/youtubePreviewSite.js";

export type LinkPreviewSiteDeps =
  & TwitterPreviewSiteDeps
  & TikTokPreviewSiteDeps
  & InstagramPreviewSiteDeps
  & YouTubePreviewSiteDeps
  & SteamPreviewSiteDeps
  & GithubPreviewSiteDeps
  & WebPreviewSiteDeps;

// 展開できるサイトの一覧。この順番でカードを送る（Steam は X と YouTube の結果を使うため、後に置く）。
export function createLinkPreviewSites(
  ctx: LinkPreviewHandlerDeps,
  reply: LinkPreviewReplyDeps,
  deps: LinkPreviewSiteDeps,
): LinkPreviewSite[] {
  return [
    createTwitterPreviewSite(ctx, reply, deps),
    createTikTokPreviewSite(ctx, reply, deps),
    createInstagramPreviewSite(ctx, reply, deps),
    createYouTubePreviewSite(ctx, reply, deps),
    createSteamPreviewSite(ctx, reply, deps),
    createGithubPreviewSite(ctx, reply, deps),
    createWebPreviewSite(ctx, reply, deps),
  ];
}
