import assert from "node:assert/strict";
import { AttachmentBuilder, ComponentType, EmbedType, MessageFlags, type APIEmbed } from "discord.js";
import type { PreviewDocumentTranslations } from "../shared/previewTranslationGate.js";
import {
  buildYouTubeComponentsOnlyFallbackPayload,
  buildYouTubeReplyPayloads,
  prepareYouTubeLinkExpansion,
  sendYouTubeLinkExpansion,
} from "./youtubeLinkExpansion.js";
import { PREVIEW_YOUTUBE_MEDIA_REFRESH_ID } from "./youtubeMediaRefresh.js";
import {
  fetchYouTubePreview,
  fetchYouTubeVideoDescription,
  type YouTubeReplyTarget,
} from "./youtubePreviewSource.js";

const target: YouTubeReplyTarget = {
  kind: "video",
  originalUrl: "https://youtu.be/video-1",
  canonicalUrl: "https://www.youtube.com/watch?v=video-1",
  id: "video-1",
};
const translated: PreviewDocumentTranslations = {
  model: "test-model",
  translations: {
    title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "訳題" },
    description: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "訳文" },
  },
};
const attachmentFetcher = async () => new Response(Buffer.from("mp4"), {
  status: 200,
  headers: { "content-type": "video/mp4", "content-length": "3" },
});

let translations = 0;
const [built] = await buildYouTubeReplyPayloads([target], {
  apiKey: "key",
  fetcher: async () => new Response(JSON.stringify({ items: [{
    snippet: { title: "Original title", description: "Original description", thumbnails: { high: { url: "https://i.ytimg.com/original.jpg" } } },
    contentDetails: {}, statistics: {},
  }] }), { status: 200 }),
  translate: async () => { translations += 1; return translated; },
  mediaMode: "vps",
  mediaUrlOverride: "https://media.example/video.mp4",
});
assert.equal(translations, 1);
assert.equal(JSON.stringify(built).includes("訳題"), true);
assert.equal(JSON.stringify(built).includes("https://media.example/video.mp4"), true);
assert.equal(JSON.stringify(built?.previewState?.document).includes("https://media.example/video.mp4"), false);
assert.equal(JSON.stringify(built?.previewState?.document).includes("https://i.ytimg.com/original.jpg"), true);
assert.equal(JSON.stringify(built).includes(PREVIEW_YOUTUBE_MEDIA_REFRESH_ID), true);

const descriptionTarget: YouTubeReplyTarget = {
  ...target,
  originalUrl: "https://youtu.be/video-description-1",
  canonicalUrl: "https://www.youtube.com/watch?v=video-description-1",
  id: "video-description-1",
};
const [descriptionPayload] = await buildYouTubeReplyPayloads([descriptionTarget], {
  fetcher: async () => new Response(JSON.stringify({
    title: "動画タイトル",
    description: "紹介文 https://store.steampowered.com/app/730/Counter_Strike_2/",
    thumbnail_url: "https://i.ytimg.com/description.jpg",
  }), { status: 200 }),
  translate: async () => ({ translations: {} }),
});
assert.deepEqual(descriptionPayload?.detectedSteamLinks, [
  "https://store.steampowered.com/app/730/Counter_Strike_2/",
]);

// 長い説明文は AI にだけ渡し、カードと保存データには短くした文を使う
// 確認する経路: 直接の構築、先出しあり、Discord の Embed（先出しあり・なし）、Embed で API が失敗
for (const route of ["build", "staged", "native", "native-staged", "native-failed"] as const) {
  const isNative = route.startsWith("native");
  const longDescription = `${"長い説明".repeat(100)}末尾の要点`;
  const longTarget: YouTubeReplyTarget = {
    ...target,
    canonicalUrl: `${target.canonicalUrl}-long-${route}`,
    id: `video-long-${route}`,
  };
  let aiInput = "";
  let savedState = "";
  const requestedPaths: string[] = [];
  const fetcher = async (url: unknown) => {
    requestedPaths.push(new URL(String(url)).pathname);
    if (route === "native-failed") {
      return new Response("", { status: 500 });
    }
    return new Response(JSON.stringify({ items: [{
      snippet: { title: "動画", description: longDescription, channelId: "channel-long" },
      contentDetails: {},
      statistics: {},
    }] }), { status: 200 });
  };
  const nativeEmbed: APIEmbed | null = isNative
    ? { type: EmbedType.Video, title: "動画", description: longDescription.slice(0, 200) }
    : null;
  const aiRouter = {
    async chat(_guildId: string, _task: string, messages: Array<{ content: string }>) {
      aiInput = messages[1]!.content;
      return { model: "test-model", content: JSON.stringify({ translations: {
        description: {
          shouldTranslate: true, sourceLanguage: "ja", confidence: 1, translatedText: "要約",
        },
      } }) };
    },
  } as never;
  const config = { GUILD_ID: "guild-1", YOUTUBE_DATA_API_KEY: "key" } as never;
  if (route !== "build") {
    await sendYouTubeLinkExpansion({
      guildId: "guild-1", channelId: "channel-1", reply: async () => ({ id: "reply-summary" }),
    } as never, { items: [{ target: longTarget, nativeEmbed }] } as never, {
      db: {}, config, aiRouter, log: { warn() {} }, fetcher,
      ...(route === "native" ? {} : { replyInitial: async () => true }),
      mediaResolver: async () => ({ status: "fallback", reason: "resolver_failed" }),
      saveState: async (_db: unknown, state: unknown) => { savedState = JSON.stringify(state); },
    } as never);
  } else {
    const [payload] = await buildYouTubeReplyPayloads([longTarget], {
      apiKey: "key", fetcher, config, aiRouter, guildId: "guild-1", mediaMode: "none",
    });
    savedState = JSON.stringify(payload?.previewState);
  }
  assert.equal(aiInput.includes("末尾の要点"), route !== "native-failed", route);
  if (isNative) {
    assert.deepEqual(requestedPaths, ["/youtube/v3/videos"], route);
  }
  assert.equal(savedState.includes("要約"), true, route);
  assert.equal(savedState.includes("末尾の要点"), false, route);
}

// oEmbed の結果だけが残っているときは、説明文を Data API に問い合わせ直す
{
  const recoveredTarget: YouTubeReplyTarget = {
    ...target,
    canonicalUrl: `${target.canonicalUrl}-recovered`,
    id: "video-recovered",
  };
  let isDataApiDown = true;
  const options = {
    apiKey: "key",
    fetcher: async (url: unknown) => {
      if (new URL(String(url)).pathname === "/oembed") {
        return new Response(JSON.stringify({ title: "動画" }));
      }
      return isDataApiDown
        ? new Response("", { status: 500 })
        : new Response(JSON.stringify({
          items: [{ snippet: { title: "動画", description: "全文" } }],
        }));
    },
  };
  assert.equal((await fetchYouTubePreview(recoveredTarget, options)).status, "ok");
  isDataApiDown = false;
  assert.equal(await fetchYouTubeVideoDescription(recoveredTarget, options), "全文");
}

const events: string[] = [];
const native: APIEmbed = {
  type: EmbedType.Video,
  title: "Native title",
  description: "Native description",
  url: target.canonicalUrl,
  video: { proxy_url: "https://media.discordapp.net/native.mp4", content_type: "video/mp4" },
};
const plan = await prepareYouTubeLinkExpansion({
  id: "message-1",
  guild: { premiumTier: 1 },
  embeds: [{ toJSON: () => native }],
} as never, [target], {
  production: true,
  cache: async () => { events.push("cache"); return { mediaMode: "vps", mediaUrl: "https://media.example/video.mp4", lastError: null }; },
  waitForNative: async () => { events.push("native"); return native; },
});
assert.deepEqual(events, ["cache", "native"]);

let sendTranslations = 0;
let replies = 0;
let savedStates = 0;
let savedReferences = 0;
let cachedMediaResolverCalls = 0;
const message = {
  guildId: "guild-1",
  channelId: "channel-1",
  async reply(payload: unknown) {
    replies += 1;
    if (replies === 1) throw new Error("native rejected");
    assert.equal((payload as { flags?: number }).flags !== undefined, true);
    return { id: "reply-1", components: [{ toJSON: () => ({ type: ComponentType.Container, components: [] }) }], edit: async () => undefined };
  },
};
await sendYouTubeLinkExpansion(message as never, plan, {
  db: {} as never,
  config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
  log: { warn() {} },
  translate: async () => { sendTranslations += 1; return translated; },
  saveState: async () => { savedStates += 1; },
  saveReference: async () => { savedReferences += 1; return plan.items[0]!.media!; },
  cacheReferenceRepo: {} as never,
  mediaResolver: async () => {
    cachedMediaResolverCalls += 1;
    return { status: "fallback", reason: "must_not_run" };
  },
});
assert.equal(sendTranslations, 1);
assert.equal(replies, 2);
assert.equal(savedStates, 1);
assert.equal(savedReferences, 1);
assert.equal(cachedMediaResolverCalls, 0);

const referenceRepo = { marker: "reference-repo" };
let referenceFactories = 0;
for (const media of [
  { mediaMode: "google" as const, mediaUrl: "https://rr.example.googlevideo.com/native.mp4", lastError: "cache_persist_error" },
  { mediaMode: "none" as const, lastError: "no_media" },
]) {
  let nativeTranslations = 0;
  let apiBuilds = 0;
  let nativeResolverCalls = 0;
  let savedNotificationMedia: unknown;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sent.push(payload);
      return { id: `reply-${media.mediaMode}`, components: [], edit: async () => undefined };
    },
  } as never, { items: [{ target, nativeEmbed: native, media }] }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "broken", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    translate: async () => { nativeTranslations += 1; return translated; },
    buildReplyPayloads: async () => { apiBuilds += 1; throw new Error("API must not run when native exists"); },
    saveReference: async (_ctx, repo, _target, _input, notification) => {
      assert.equal(repo, referenceRepo);
      savedNotificationMedia = notification.media;
      return media;
    },
    createCacheReferenceRepo: () => {
      referenceFactories += 1;
      return referenceRepo as never;
    },
    mediaResolver: async () => {
      nativeResolverCalls += 1;
      return { status: "fallback", reason: "must_not_run" };
    },
    fetcher: attachmentFetcher,
  });
  assert.equal(nativeTranslations, 1);
  assert.equal(apiBuilds, 0);
  assert.equal(JSON.stringify(sent[0]).includes("訳題"), true);
  assert.equal(JSON.stringify(sent[0]).includes("googlevideo.com"), false);
  if (media.mediaMode === "google") assert.equal(JSON.stringify(sent[0]).includes("attachment://youtube-preview.mp4"), true);
  assert.equal(nativeResolverCalls, 0);
  assert.deepEqual(savedNotificationMedia, media);
}
assert.equal(referenceFactories, 2);

let noMediaRepoFactories = 0;
await sendYouTubeLinkExpansion({
  guildId: "guild-1",
  channelId: "channel-1",
  async reply() { return { id: "reply-no-media", components: [], edit: async () => undefined }; },
} as never, { items: [{ target, nativeEmbed: native }] }, {
  db: {} as never,
  config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
  log: { warn() {} },
  translate: async () => translated,
  createCacheReferenceRepo: () => { noMediaRepoFactories += 1; return referenceRepo as never; },
});
assert.equal(noMediaRepoFactories, 0);

const thumbnailOnlyNative: APIEmbed = {
  type: EmbedType.Video,
  title: "Thumbnail only native",
  description: "Native metadata must remain translated",
  url: target.canonicalUrl,
  thumbnail: { url: "https://i.ytimg.com/vi/video-1/hqdefault.jpg" },
  video: { url: "https://www.youtube.com/embed/video-1" },
};
const googleVideoUrl = "https://rr.example.googlevideo.com/videoplayback?id=video-1";
const externalMediaFetcher = async (url: string | URL | Request) => {
  assert.equal(String(url), googleVideoUrl);
  return new Response(Buffer.from("mp4"), {
    headers: { "content-type": "video/mp4", "content-length": "3" },
  });
};

for (const media of [undefined, { mediaMode: "none" as const, lastError: "resolver_failed" }]) {
  let resolverCalls = 0;
  let translationCalls = 0;
  let savedMedia: unknown;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sent.push(payload);
      return { id: `reply-final-fallback-${media?.mediaMode ?? "debug"}`, components: [], edit: async () => undefined };
    },
  } as never, {
    items: [{ target, nativeEmbed: thumbnailOnlyNative, ...(media ? { media } : {}) }],
  }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    attachmentSizeLimitBytes: 1024,
    translate: async () => { translationCalls += 1; return translated; },
    mediaResolver: async (url: string) => {
      resolverCalls += 1;
      assert.equal(url, target.canonicalUrl);
      return resolverCalls % 2 === 1
        ? { status: "fallback", reason: "temporary_failure" }
        : { status: "ok", mediaUrl: googleVideoUrl };
    },
    fetcher: externalMediaFetcher as never,
    saveState: async () => undefined,
    ...(media ? {
      saveReference: async (
        _ctx: never,
        _repo: never,
        _target: never,
        _input: never,
        notification: { media: unknown },
      ) => {
        savedMedia = notification.media;
        return notification.media;
      },
      cacheReferenceRepo: {} as never,
    } : {}),
  } as never);
  assert.equal(resolverCalls, 2);
  assert.equal(translationCalls, 1);
  assert.equal(JSON.stringify(sent[0]).includes(googleVideoUrl), false);
  assert.equal(JSON.stringify(sent[0]).includes("attachment://youtube-preview.mp4"), true);
  assert.equal(JSON.stringify(sent[0]).includes("訳題"), true);
  if (media) {
    assert.deepEqual(savedMedia, {
      mediaMode: "google",
      mediaUrl: googleVideoUrl,
      lastError: null,
    });
  }
}

for (const media of [undefined, { mediaMode: "none" as const, lastError: "cache_failed" }]) {
  let resolverCalls = 0;
  let savedMedia: unknown;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sent.push(payload);
      return { id: "reply-resolver-failure", components: [], edit: async () => undefined };
    },
  } as never, { items: [{ target, nativeEmbed: thumbnailOnlyNative, ...(media ? { media } : {}) }] }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    translate: async () => translated,
    mediaResolver: async () => {
      resolverCalls += 1;
      return { status: "fallback", reason: "resolver_failed" };
    },
    fetcher: async () => { throw new Error("媒体URLがない場合はdownloadしない"); },
    saveState: async () => undefined,
    saveReference: async (_ctx: never, _repo: never, _target: never, _input: never, notification: { media: unknown }) => {
      savedMedia = notification.media;
      return notification.media;
    },
    cacheReferenceRepo: {} as never,
  } as never);
  assert.equal(resolverCalls, 2);
  assert.equal(JSON.stringify(sent[0]).includes(thumbnailOnlyNative.thumbnail!.url), false);
  assert.deepEqual(savedMedia, {
    mediaMode: "none",
    lastError: "googlevideo_pending:resolver_failed",
  });
}

for (const media of [undefined, { mediaMode: "none" as const, lastError: "cache_metadata_failed" }]) {
  let resolverCalls = 0;
  let savedMedia: unknown;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sent.push(payload);
      return { id: "reply-metadata-failure", components: [], edit: async () => undefined };
    },
  } as never, { items: [{ target, nativeEmbed: null, ...(media ? { media } : {}) }] }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "key", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    buildReplyPayloads: async () => [buildYouTubeComponentsOnlyFallbackPayload(target.canonicalUrl)],
    translate: async () => translated,
    mediaResolver: async () => {
      resolverCalls += 1;
      return { status: "fallback", reason: "metadata_media_failed" };
    },
    saveReference: async (_ctx: never, _repo: never, _target: never, _input: never, notification: { media: unknown }) => {
      savedMedia = notification.media;
      return notification.media as never;
    },
    cacheReferenceRepo: {} as never,
  } as never);
  assert.equal(resolverCalls, 2);
  assert.equal(JSON.stringify(sent[0]).includes("i.ytimg.com"), false);
  assert.deepEqual(savedMedia, {
    mediaMode: "none",
    lastError: "googlevideo_pending:metadata_media_failed",
  });
}

{
  let resolverCalls = 0;
  let savedMedia: unknown;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1", channelId: "channel-1",
    async reply(payload: unknown) {
      sent.push(payload);
      return { id: "reply-already-pending", components: [], edit: async () => undefined };
    },
  } as never, { items: [{
    target,
    nativeEmbed: thumbnailOnlyNative,
    media: { mediaMode: "none", lastError: "googlevideo_pending:timeout" },
  }] }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    translate: async () => translated,
    mediaResolver: async () => { resolverCalls += 1; return { status: "fallback", reason: "unused" }; },
    saveState: async () => undefined,
    saveReference: async (_ctx: never, _repo: never, _target: never, _input: never, notification: { media: unknown }) => {
      savedMedia = notification.media;
      return notification.media;
    },
    cacheReferenceRepo: {} as never,
  } as never);
  assert.equal(resolverCalls, 0);
  assert.equal(JSON.stringify(sent[0]).includes(thumbnailOnlyNative.thumbnail!.url), false);
  assert.deepEqual(savedMedia, { mediaMode: "none", lastError: "googlevideo_pending:timeout" });
}

{
  let resolverCalls = 0;
  let translationCalls = 0;
  let sendAttempts = 0;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sendAttempts += 1;
      if (sendAttempts === 1) throw new Error("native media rejected");
      sent.push(payload);
      return { id: "reply-native-retry", components: [], edit: async () => undefined };
    },
  } as never, { items: [{ target, nativeEmbed: native }] }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    attachmentSizeLimitBytes: 1024,
    translate: async () => { translationCalls += 1; return translated; },
    mediaResolver: async () => {
      resolverCalls += 1;
      return { status: "ok", mediaUrl: googleVideoUrl };
    },
    fetcher: externalMediaFetcher as never,
    saveState: async () => undefined,
  } as never);
  assert.equal(sendAttempts, 2);
  assert.equal(resolverCalls, 1);
  assert.equal(translationCalls, 1);
  assert.equal(JSON.stringify(sent[0]).includes(googleVideoUrl), false);
  assert.equal(JSON.stringify(sent[0]).includes("attachment://youtube-preview.mp4"), true);
  assert.equal(JSON.stringify(sent[0]).includes("訳題"), true);
}

{
  let resolverCalls = 0;
  let translationCalls = 0;
  let savedMedia: unknown;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sent.push(payload);
      return { id: "reply-api-final-fallback", components: [], edit: async () => undefined };
    },
  } as never, {
    items: [{ target, nativeEmbed: null, media: { mediaMode: "none", lastError: "cache_failed" } }],
  }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "key", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    attachmentSizeLimitBytes: 1024,
    translate: async () => { translationCalls += 1; return translated; },
    mediaResolver: async () => {
      resolverCalls += 1;
      return { status: "ok", mediaUrl: googleVideoUrl };
    },
    fetcher: async (url: string | URL | Request) => String(url).includes("googleapis.com")
      ? new Response(JSON.stringify({ items: [{
        snippet: {
          title: "API title",
          description: "API description",
          thumbnails: { high: { url: thumbnailOnlyNative.thumbnail!.url } },
        },
        contentDetails: {},
        statistics: {},
      }] }), { status: 200 })
      : await externalMediaFetcher(url),
    saveState: async () => undefined,
    saveReference: async (
      _ctx: never,
      _repo: never,
      _target: never,
      _input: never,
      notification: { media: unknown },
    ) => {
      savedMedia = notification.media;
      return notification.media as never;
    },
    cacheReferenceRepo: {} as never,
  } as never);
  assert.equal(resolverCalls, 1);
  assert.equal(translationCalls, 1);
  assert.equal(JSON.stringify(sent[0]).includes(googleVideoUrl), false);
  assert.equal(JSON.stringify(sent[0]).includes("attachment://youtube-preview.mp4"), true);
  assert.deepEqual(savedMedia, { mediaMode: "google", mediaUrl: googleVideoUrl, lastError: null });
}

{
  let resolverCalls = 0;
  let translationCalls = 0;
  let sendAttempts = 0;
  const sent: unknown[] = [];
  await sendYouTubeLinkExpansion({
    guildId: "guild-1",
    channelId: "channel-1",
    async reply(payload: unknown) {
      sendAttempts += 1;
      if (sendAttempts === 1) throw new Error("native media rejected");
      sent.push(payload);
      return { id: "reply-native-thumbnail-retry", components: [], edit: async () => undefined };
    },
  } as never, { items: [{ target, nativeEmbed: { ...native, thumbnail: thumbnailOnlyNative.thumbnail } }] }, {
    db: {} as never,
    config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
    log: { warn() {} },
    translate: async () => { translationCalls += 1; return translated; },
    mediaResolver: async () => {
      resolverCalls += 1;
      return { status: "fallback", reason: "resolver_failed" };
    },
    fetcher: async () => { throw new Error("媒体URLがない場合はdownloadしない"); },
    saveState: async () => undefined,
  } as never);
  assert.equal(sendAttempts, 2);
  assert.equal(resolverCalls, 2);
  assert.equal(translationCalls, 1);
  assert.equal(JSON.stringify(sent[0]).includes(thumbnailOnlyNative.thumbnail!.url), false);
  assert.equal(JSON.stringify(sent[0]).includes(native.video!.proxy_url!), false);
}

// 動画保存が翻訳より先に終わったとき、sendYouTubeLinkExpansion が翻訳完了前に下書きへ動画を反映すること
{
  let releaseTranslation!: () => void;
  const translationGate = new Promise<void>((resolve) => {
    releaseTranslation = resolve;
  });
  const initialCalls: Array<{ key: string; payload: unknown }> = [];
  const finalCalls: Array<{ key: string; payload: unknown }> = [];
  const vpsUrl = "https://media.example/adhd/early-video.mp4";
  const earlyTarget: YouTubeReplyTarget = {
    ...target,
    canonicalUrl: "https://www.youtube.com/watch?v=early-video",
    id: "early-video",
  };
  const expansionPromise = sendYouTubeLinkExpansion(
    { guildId: "guild-1", channelId: "channel-1" } as never,
    {
      items: [{
        target: earlyTarget,
        nativeEmbed: null,
        pendingMedia: Promise.resolve({ mediaMode: "vps", mediaUrl: vpsUrl, lastError: null }),
      }],
    },
    {
      db: {} as never,
      config: { YOUTUBE_DATA_API_KEY: "key", YOUTUBE_REQUEST_TIMEOUT_MS: 100 } as never,
      log: { warn() {} },
      fetcher: async () => new Response(JSON.stringify({
        items: [{
          snippet: {
            title: "Original title",
            description: "Original description",
            thumbnails: { high: { url: "https://i.ytimg.com/early.jpg" } },
          },
          contentDetails: {},
          statistics: {},
        }],
      }), { status: 200 }),
      translate: async () => {
        await translationGate;
        return translated;
      },
      mediaResolver: async () => ({ status: "fallback", reason: "unused" }),
      replyInitial: async (_message: unknown, key: string, payload: unknown) => {
        initialCalls.push({ key, payload });
        // 2回目の呼び出し（動画の即時反映）が来たら翻訳を解放する
        if (initialCalls.length === 2) {
          releaseTranslation();
        }
        return true;
      },
      replyExpansion: async (_message: unknown, key: string, payload: unknown) => {
        finalCalls.push({ key, payload });
        return { id: "final-early-video", components: [], edit: async () => undefined };
      },
      saveState: async () => undefined,
    } as never,
  );
  await expansionPromise;
  assert.equal(initialCalls.length, 2);
  assert.equal(JSON.stringify(initialCalls[0]!.payload).includes(vpsUrl), false);
  assert.equal(JSON.stringify(initialCalls[1]!.payload).includes(vpsUrl), true);
  assert.equal(finalCalls.length, 1);
  assert.equal(JSON.stringify(finalCalls[0]!.payload).includes("訳題"), true);
  assert.equal(JSON.stringify(finalCalls[0]!.payload).includes(vpsUrl), true);
}

// non-native の送信失敗は再送せず、1件目の Steam リンクを保持したまま2件目を続行する
{
  const sentKeys: string[] = [];
  const warnings: string[] = [];
  const firstTarget: YouTubeReplyTarget = {
    ...target,
    canonicalUrl: "https://www.youtube.com/watch?v=non-native-fail",
    id: "non-native-fail",
  };
  const secondTarget: YouTubeReplyTarget = {
    ...target,
    canonicalUrl: "https://www.youtube.com/watch?v=non-native-ok",
    id: "non-native-ok",
  };
  const steamLinks = await sendYouTubeLinkExpansion(
    { guildId: "guild-1", channelId: "channel-1" } as never,
    { items: [{ target: firstTarget, nativeEmbed: null }, { target: secondTarget, nativeEmbed: null }] },
    {
      db: {} as never,
      config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
      log: { warn: (_meta: unknown, msg?: unknown) => { warnings.push(String(msg)); } },
      buildReplyPayloads: async ([current]: readonly YouTubeReplyTarget[]) => [{
        embeds: [],
        flags: MessageFlags.IsComponentsV2,
        components: [{ type: ComponentType.TextDisplay, content: current!.id ?? "" }],
        allowedMentions: { parse: [], repliedUser: false },
        resolvedMedia: { mediaUrl: "https://media.example/ok.mp4" },
        detectedSteamLinks: [
          current!.id === "non-native-fail"
            ? "https://store.steampowered.com/app/10/"
            : "https://store.steampowered.com/app/20/",
        ],
      }],
      replyExpansion: async (_message: unknown, key: string) => {
        sentKeys.push(key);
        if (key === "youtube:0") {
          throw new Error("discord failed");
        }
        return { id: "reply-second" } as never;
      },
    } as never,
  );
  assert.deepEqual(sentKeys, ["youtube:0", "youtube:1"]);
  assert.deepEqual(warnings, ["youtube preview reply error"]);
  assert.deepEqual(steamLinks, [
    "https://store.steampowered.com/app/10/",
    "https://store.steampowered.com/app/20/",
  ]);
}

// DB 保存の失敗は警告にとどめ、送信 -> 翻訳状態保存 -> 動画参照保存の順で後続を止めない
{
  const order: string[] = [];
  const warnings: Array<{ messageId?: string; msg: string }> = [];
  const secondTarget: YouTubeReplyTarget = {
    ...target,
    canonicalUrl: "https://www.youtube.com/watch?v=db-warn-2",
    id: "db-warn-2",
  };
  await sendYouTubeLinkExpansion(
    { guildId: "guild-1", channelId: "channel-1" } as never,
    {
      items: [
        {
          target,
          nativeEmbed: native,
          media: { mediaMode: "vps", mediaUrl: "https://media.example/video.mp4", lastError: null },
        },
        { target: secondTarget, nativeEmbed: native },
      ],
    },
    {
      db: {} as never,
      config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
      log: {
        warn: (meta: { messageId?: string }, msg?: unknown) => {
          warnings.push({ messageId: meta.messageId, msg: String(msg) });
        },
      },
      translate: async () => translated,
      replyExpansion: async (_message: unknown, key: string) => {
        order.push(`send:${key}`);
        return { id: `reply-${key}` } as never;
      },
      saveState: async (_db: unknown, state: { messageId: string }) => {
        order.push(`saveState:${state.messageId}`);
        if (state.messageId === "reply-youtube:0") {
          throw new Error("state db down");
        }
      },
      saveReference: async (
        _ctx: never,
        _repo: never,
        _target: never,
        _input: never,
        notification: { message: { id: string } },
      ) => {
        order.push(`saveReference:${notification.message.id}`);
        throw new Error("ref db down");
      },
      cacheReferenceRepo: {} as never,
    } as never,
  );
  assert.deepEqual(order, [
    "send:youtube:0",
    "saveState:reply-youtube:0",
    "saveReference:reply-youtube:0",
    "send:youtube:1",
    "saveState:reply-youtube:1",
  ]);
  assert.deepEqual(warnings, [
    { messageId: "reply-youtube:0", msg: "youtube preview state save failed" },
    { messageId: "reply-youtube:0", msg: "youtube video cache reference save failed" },
  ]);
}

// pendingMedia があるときは添付を外し、mediaResolutionError を失敗理由として保存する
{
  let resolverCalls = 0;
  let savedMedia: unknown;
  const sentPayloads: Array<{ files?: unknown[] }> = [];
  await sendYouTubeLinkExpansion(
    { guildId: "guild-1", channelId: "channel-1" } as never,
    { items: [{ target, nativeEmbed: null }] },
    {
      db: {} as never,
      config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
      log: { warn() {} },
      buildReplyPayloads: async () => [{
        embeds: [],
        flags: MessageFlags.IsComponentsV2,
        components: [{ type: ComponentType.TextDisplay, content: "card" }],
        allowedMentions: { parse: [], repliedUser: false },
        files: [new AttachmentBuilder(Buffer.from("mp4"), { name: "youtube-preview.mp4" })],
        mediaResolutionError: "upstream_failed",
      }],
      mediaResolver: async () => {
        resolverCalls += 1;
        return { status: "fallback", reason: "fallback_failed" };
      },
      replyExpansion: async (_message: unknown, _key: string, payload: { files?: unknown[] }) => {
        sentPayloads.push(payload);
        return { id: "reply-pending-strip" } as never;
      },
      saveReference: async (
        _ctx: never,
        _repo: never,
        _target: never,
        _input: never,
        notification: { media: unknown },
      ) => {
        savedMedia = notification.media;
        return notification.media as never;
      },
      cacheReferenceRepo: {} as never,
    } as never,
  );
  assert.equal(resolverCalls, 2);
  assert.deepEqual(sentPayloads[0]?.files, []);
  assert.deepEqual(savedMedia, {
    mediaMode: "none",
    lastError: "googlevideo_pending:upstream_failed",
  });
}

// VPS キャッシュありの公式 Embed 送信失敗時は代替取得を呼ばず discord_send_error として保存する
{
  let resolverCalls = 0;
  let sendAttempts = 0;
  let savedMedia: unknown;
  await sendYouTubeLinkExpansion(
    { guildId: "guild-1", channelId: "channel-1" } as never,
    {
      items: [{
        target,
        nativeEmbed: native,
        media: { mediaMode: "vps", mediaUrl: "https://media.example/video.mp4", lastError: null },
      }],
    },
    {
      db: {} as never,
      config: { YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 } as never,
      log: { warn() {} },
      translate: async () => translated,
      mediaResolver: async () => {
        resolverCalls += 1;
        return { status: "ok", mediaUrl: googleVideoUrl };
      },
      replyExpansion: async () => {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          throw new Error("discord send failed");
        }
        return { id: "reply-vps-retry" } as never;
      },
      saveState: async () => undefined,
      saveReference: async (
        _ctx: never,
        _repo: never,
        _target: never,
        _input: never,
        notification: { media: unknown },
      ) => {
        savedMedia = notification.media;
        return notification.media as never;
      },
      cacheReferenceRepo: {} as never,
    } as never,
  );
  assert.equal(sendAttempts, 2);
  assert.equal(resolverCalls, 0);
  assert.deepEqual(savedMedia, {
    mediaMode: "none",
    lastError: "googlevideo_pending:discord_send_error",
  });
}

console.log("youtubeLinkExpansion.spec.ts: all assertions passed");
