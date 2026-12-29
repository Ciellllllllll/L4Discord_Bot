import assert from "node:assert/strict";
import { ComponentType, MessageFlags, type Message } from "discord.js";
import {
  LinkPreviewMessageHandler,
  extractXLinks,
  extractYouTubeLinks,
  extractGithubLinks,
  extractGithubEmbedImageUrls,
  extractInstagramLinks,
  refreshPreviewTranslationState,
  type LinkPreviewHandlerDeps,
} from "./linkPreviewMessageHandler.js";
import {
  buildYouTubeComponentsOnlyFallbackPayload,
} from "./youtube/youtubeLinkExpansion.js";
import { buildGithubFailurePayload, type GithubPreviewPayload } from "./github/githubLinkExpansion.js";
import { parseGithubUrl } from "./github/githubPreviewSource.js";
import { setMediaWorkerBaseUrl } from "../youtube/mediaWorkerClient.js";

function createDb(settings: Record<string, unknown> = {}): LinkPreviewHandlerDeps["db"] {
  const db = {
    selectFrom: () => ({
      selectAll: () => ({
        where: () => ({
          executeTakeFirst: async () => ({
            guild_id: "guild-1",
            data: JSON.stringify(settings),
          }),
        }),
      }),
    }),
  };
  return db as never;
}

function createCtx(overrides: Partial<LinkPreviewHandlerDeps["config"]> = {}): LinkPreviewHandlerDeps {
  const fields = {
    config: {
      COLD_LAUGH_STORE_PATH: "NUL",
      GUILD_ID: "guild-1",
      YOUTUBE_PREVIEW_ENABLED: true,
      YOUTUBE_DATA_API_KEY: "",
      YOUTUBE_REQUEST_TIMEOUT_MS: 10,
      ...overrides,
    },
    db: createDb(),
    log: {
      error: () => {},
      warn: () => {},
    },
  } satisfies Record<keyof Pick<LinkPreviewHandlerDeps, "config" | "db" | "log">, unknown>;
  return fields as never;
}

type FakeMessageOptions = {
  id?: string;
  author?: { bot?: boolean; id?: string };
  guild?: { id: string; premiumTier?: number } | null;
  guildId?: string;
  channelId?: string;
  content?: string;
  embeds?: Array<{ toJSON(): unknown }>;
  components?: Array<{ toJSON(): unknown }>;
  flags?: { has(flag: number): boolean };
  suppressEmbeds?: (value: boolean) => Promise<unknown>;
  reply?: (payload: unknown) => Promise<unknown>;
  fetch?: (force?: boolean) => Promise<unknown>;
};

function createMessage(options: FakeMessageOptions): Message {
  return options as never;
}

async function run(): Promise<void> {
  const mixed = "x.com/user/status/123 youtube.com/watch?v=abc youtu.be/def www.youtu.be/ghi twitter.com/user/status/456";
  assert.deepEqual(extractXLinks(mixed), [
    "x.com/user/status/123",
    "twitter.com/user/status/456",
  ]);
  assert.deepEqual(extractXLinks([
    "https://vxtwitter.com/vx/status/101",
    "fxtwitter.com/fx/status/102",
    "fixupx.com/fixup/status/103",
    "fixtwitter.com/unsafe/status/104",
    "notvxtwitter.com/lookalike/status/105",
  ].join(" ")), [
    "https://vxtwitter.com/vx/status/101",
    "fxtwitter.com/fx/status/102",
    "fixupx.com/fixup/status/103",
  ]);
  assert.deepEqual(extractYouTubeLinks(mixed), [
    "youtube.com/watch?v=abc",
    "youtu.be/def",
    "www.youtu.be/ghi",
  ]);
  assert.deepEqual(extractGithubLinks([
    "github.com/octo/hello.",
    "https://github.com/octo/hello/issues/42)",
    "https://github.com.evil.example/octo/hello",
  ].join(" ")), [
    "github.com/octo/hello",
    "https://github.com/octo/hello/issues/42",
  ]);
  assert.deepEqual(extractYouTubeLinks("notyoutube.com/watch?v=落ち着けw"), []);
  assert.deepEqual(extractYouTubeLinks("notyoutube.com?u=youtube.com/watch?v=落ち着けw"), []);
  assert.deepEqual(extractYouTubeLinks("example.com?next=youtube.com/watch?v=落ち着けw"), []);
  assert.deepEqual(extractYouTubeLinks("abc#youtube.com/watch?v=落ち着けw"), []);
  assert.deepEqual(extractYouTubeLinks("https://example.com/path/youtube.com/watch?v=落ち着けw"), []);
  assert.deepEqual(extractYouTubeLinks("https://youtube.com/watch?v=scheme"), [
    "https://youtube.com/watch?v=scheme",
  ]);
  assert.deepEqual(extractYouTubeLinks([
    "youtube.com/watch?v=start",
    " youtube.com/watch?v=space",
    "\u3000youtube.com/watch?v=fullwidth-space",
    "<youtube.com/watch?v=angle",
    "(youtube.com/watch?v=paren",
    "[youtube.com/watch?v=bracket",
    "{youtube.com/watch?v=brace",
    "\"youtube.com/watch?v=double-quote",
    "'youtube.com/watch?v=single-quote",
  ].join(" ")), [
    "youtube.com/watch?v=start",
    "youtube.com/watch?v=space",
    "youtube.com/watch?v=fullwidth-space",
    "youtube.com/watch?v=angle",
    "youtube.com/watch?v=paren",
    "youtube.com/watch?v=bracket",
    "youtube.com/watch?v=brace",
    "youtube.com/watch?v=double-quote",
    "youtube.com/watch?v=single-quote",
  ]);
  assert.deepEqual(extractYouTubeLinks([
    "youtube.com/watch?v=bare",
    "www.youtube.com/watch?v=www",
    "m.youtube.com/watch?v=mobile",
    "music.youtube.com/watch?v=music",
    "youtu.be/short",
    "www.youtu.be/www-short",
    "https://youtube.com/watch?v=scheme",
    "https://www.youtube.com/watch?v=scheme-www",
    "https://m.youtube.com/watch?v=scheme-mobile",
    "https://music.youtube.com/watch?v=scheme-music",
    "https://youtu.be/scheme-short",
    "https://www.youtu.be/scheme-www-short",
  ].join(" ")), [
    "youtube.com/watch?v=bare",
    "www.youtube.com/watch?v=www",
    "m.youtube.com/watch?v=mobile",
    "music.youtube.com/watch?v=music",
    "youtu.be/short",
    "www.youtu.be/www-short",
    "https://youtube.com/watch?v=scheme",
    "https://www.youtube.com/watch?v=scheme-www",
    "https://m.youtube.com/watch?v=scheme-mobile",
    "https://music.youtube.com/watch?v=scheme-music",
    "https://youtu.be/scheme-short",
    "https://www.youtu.be/scheme-www-short",
  ]);

  const replies: unknown[] = [];
  let suppressCalls = 0;
  const messageOptions = {
    author: { bot: false, id: "user-1" },
    guild: { id: "guild-1", premiumTier: 3 },
    channelId: "channel-1",
    content: "x.com/profile youtube.com/c/custom",
    suppressEmbeds: async (value: boolean) => {
      assert.equal(value, true);
      suppressCalls += 1;
    },
    reply: async (payload: unknown) => {
      replies.push(payload);
    },
  };
  await new LinkPreviewMessageHandler(createCtx()).onMessage(createMessage(messageOptions));
  assert.equal(suppressCalls, 1);
  assert.equal((replies[0] as { content?: string }).content, "https://vxtwitter.com/profile");
  assert.equal((replies[1] as { flags?: number }).flags, MessageFlags.IsComponentsV2);
  assert.equal("content" in (replies[1] as object), false);

  const mirrorReplies: unknown[] = [];
  let mirrorSuppressCalls = 0;
  await new LinkPreviewMessageHandler(createCtx()).onMessage(createMessage({
    ...messageOptions,
    content: "https://fxtwitter.com/profile",
    suppressEmbeds: async (value: boolean) => {
      assert.equal(value, true);
      mirrorSuppressCalls += 1;
    },
    reply: async (payload: unknown) => {
      mirrorReplies.push(payload);
    },
  }));
  assert.equal(mirrorSuppressCalls, 1);
  assert.equal((mirrorReplies[0] as { content?: string }).content, "https://vxtwitter.com/profile");
  assert.equal((mirrorReplies[0] as { flags?: number }).flags, MessageFlags.SuppressEmbeds);

  const mirrorStatusTargets: string[] = [];
  const mirrorStatusReplies: unknown[] = [];
  await new LinkPreviewMessageHandler(createCtx(), {
    buildVxTwitterReplyPayloads: async (targets) => {
      mirrorStatusTargets.push(...targets.map((target) => typeof target === "string" ? target : target.vxUrl));
      return [{
        embeds: [],
        flags: MessageFlags.IsComponentsV2,
        components: [{ type: ComponentType.TextDisplay, content: "mirror status card" }],
        allowedMentions: { parse: [], repliedUser: false },
      }];
    },
  }).onMessage(createMessage({
    ...messageOptions,
    content: [
      "https://vxtwitter.com/vx/status/201",
      "https://fxtwitter.com/fx/status/202",
      "https://fixupx.com/fixup/status/203",
    ].join(" "),
    reply: async (payload: unknown) => {
      mirrorStatusReplies.push(payload);
      return { id: "mirror-status-reply" };
    },
  }));
  assert.deepEqual(mirrorStatusTargets, [
    "https://vxtwitter.com/vx/status/201",
    "https://vxtwitter.com/fx/status/202",
    "https://vxtwitter.com/fixup/status/203",
  ]);
  assert.equal((mirrorStatusReplies[0] as { flags?: number }).flags, MessageFlags.IsComponentsV2);

  const youtubeDisabledReplies: unknown[] = [];
  const youtubeDisabledMessage = createMessage({
    ...messageOptions,
    content: "youtube.com/c/custom",
    suppressEmbeds: async () => {
      throw new Error("suppress should not be called");
    },
    reply: async (payload: unknown) => {
      youtubeDisabledReplies.push(payload);
    },
  });
  await new LinkPreviewMessageHandler(createCtx({ YOUTUBE_PREVIEW_ENABLED: false })).onMessage(youtubeDisabledMessage);
  assert.deepEqual(youtubeDisabledReplies, []);

  const passedYoutubeOptions: unknown[] = [];
  const injectedReplies: unknown[] = [];
  const injectedMessage = createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=abc123",
    reply: async (payload: unknown) => {
      injectedReplies.push(payload);
    },
  });
  const injectedCtx = createCtx();
  const injectedMediaResolver = async () => ({ status: "fallback" as const, reason: "test" });
  const injectedFetcher = async () => new Response(null, { status: 404 });
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async (_targets, options) => {
      passedYoutubeOptions.push(options);
      return [{
        content: "youtube injected reply",
        allowedMentions: { parse: [], repliedUser: false },
      }];
    },
    mediaResolver: injectedMediaResolver,
    fetcher: injectedFetcher,
  }).onMessage(injectedMessage);
  assert.equal(passedYoutubeOptions.length, 1);
  assert.deepEqual(passedYoutubeOptions[0], {
    apiKey: "",
    requestTimeoutMs: 10,
    componentsOnly: true,
    attachmentSizeLimitBytes: 100_000_000,
    config: injectedCtx.config,
    aiRouter: undefined,
    guildId: "guild-1",
    log: injectedCtx.log,
    translate: undefined,
    mediaResolver: injectedMediaResolver,
    fetcher: injectedFetcher,
  });
  assert.equal((injectedReplies[0] as { flags?: number }).flags, MessageFlags.IsComponentsV2);
  assert.equal("content" in (injectedReplies[0] as object), false);

  let nativeFallbackCalled = false;
  const nativeReplies: unknown[] = [];
  const nativeEmbed = {
    type: "video",
    title: "Discord標準YouTube Embed",
    description: "標準説明",
    url: "https://www.youtube.com/watch?v=native-message",
    thumbnail: { url: "https://i.ytimg.com/vi/native-message/hqdefault.jpg" },
    video: {
      url: "https://www.youtube.com/embed/native-message",
      proxy_url: "https://media.discordapp.net/attachments/native-message.mp4",
      content_type: "video/mp4",
    },
  };
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async () => {
      nativeFallbackCalled = true;
      return [];
    },
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=native-message",
    embeds: [{ toJSON: () => nativeEmbed }],
    reply: async (payload: unknown) => {
      nativeReplies.push(payload);
    },
  }));
  assert.equal(nativeFallbackCalled, false);
  assert.equal(nativeReplies.length, 1);
  const nativePayload = nativeReplies[0] as { flags?: number; embeds?: unknown[]; components?: Array<{ type?: number; components?: Array<{ type?: number }> }> };
  assert.equal(nativePayload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(nativePayload.embeds, []);
  assert.equal(nativePayload.components?.[0]?.type, ComponentType.Container);
  assert.equal(nativePayload.components?.[0]?.components?.some((component) => component.type === ComponentType.MediaGallery), true);

  let failedNativeFallbackCalled = false;
  let failedNativeResolverCalls = 0;
  let failedNativeSendAttempts = 0;
  const failedNativeReplies: unknown[] = [];
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async () => {
      failedNativeFallbackCalled = true;
      return [];
    },
    mediaResolver: async () => {
      failedNativeResolverCalls += 1;
      return { status: "ok", mediaUrl: "https://rr.example.googlevideo.com/native-send-failed.mp4" };
    },
    fetcher: async () => new Response(null, {
      headers: { "content-type": "video/mp4", "content-length": "100000001" },
    }),
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=native-send-failed",
    embeds: [{ toJSON: () => ({ ...nativeEmbed, url: "https://www.youtube.com/watch?v=native-send-failed" }) }],
    reply: async (payload: unknown) => {
      failedNativeSendAttempts += 1;
      if (failedNativeSendAttempts === 1) throw new Error("native payload rejected");
      failedNativeReplies.push(payload);
    },
  }));
  // native送信失敗時は同じ準備済み文書を再描画し、取得・翻訳をやり直さない。
  assert.equal(failedNativeFallbackCalled, false);
  assert.equal(failedNativeResolverCalls, 1);
  assert.equal(failedNativeReplies.length, 1);
  assert.equal((failedNativeReplies[0] as { flags?: number }).flags, MessageFlags.IsComponentsV2);
  assert.equal(JSON.stringify(failedNativeReplies[0]).includes("rr.example.googlevideo.com/native-send-failed.mp4"), false);

  let thumbnailNativeFallbackCalled = false;
  let thumbnailNativeResolverCalls = 0;
  const thumbnailNativeReplies: unknown[] = [];
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async () => {
      thumbnailNativeFallbackCalled = true;
      return [];
    },
    mediaResolver: async () => {
      thumbnailNativeResolverCalls += 1;
      return { status: "ok", mediaUrl: "https://rr.example.googlevideo.com/thumbnail-native.mp4" };
    },
    fetcher: async () => new Response(null, {
      headers: { "content-type": "video/mp4", "content-length": "100000001" },
    }),
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=thumbnail-native",
    embeds: [{
      toJSON: () => ({
        type: "video",
        title: "Thumbnail only native Embed",
        url: "https://www.youtube.com/watch?v=thumbnail-native",
        thumbnail: { url: "https://i.ytimg.com/vi/thumbnail-native/hqdefault.jpg" },
        video: { url: "https://www.youtube.com/embed/thumbnail-native" },
      }),
    }],
    reply: async (payload: unknown) => {
      thumbnailNativeReplies.push(payload);
    },
  }));
  // native Embedがあれば媒体種別と独立して同じ文書を翻訳し、Data APIを再取得しない。
  assert.equal(thumbnailNativeFallbackCalled, false);
  assert.equal(thumbnailNativeResolverCalls, 1);
  assert.equal(thumbnailNativeReplies.length, 1);
  assert.equal((thumbnailNativeReplies[0] as { flags?: number }).flags, MessageFlags.IsComponentsV2);
  assert.equal(JSON.stringify(thumbnailNativeReplies[0]).includes("rr.example.googlevideo.com/thumbnail-native.mp4"), false);

  const urllessNativeFallbackTargets: string[] = [];
  const urllessReplies: unknown[] = [];
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async (targets) => {
      urllessNativeFallbackTargets.push(...targets.map((target) => target.canonicalUrl));
      return [];
    },
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=url-less-one youtube.com/watch?v=url-less-two",
    embeds: [{ toJSON: () => ({ type: "video", video: { url: "https://www.youtube.com/embed/unknown" } }) }],
    reply: async (payload: unknown) => {
      urllessReplies.push(payload);
    },
  }));
  assert.deepEqual(urllessNativeFallbackTargets, [
    "https://www.youtube.com/watch?v=url-less-one",
    "https://www.youtube.com/watch?v=url-less-two",
  ]);
  assert.equal(urllessReplies.length, 2);
  for (const payload of urllessReplies) {
    const container = (payload as { components?: Array<{ components?: Array<{ content?: string }> }> }).components?.[0];
    assert.equal(container?.components?.some((component) => component.content?.includes("YouTube動画")), true);
  }

  let delayedFallbackCalled = false;
  const delayedReplies: unknown[] = [];
  const delayedMessage = createMessage({
    ...messageOptions,
    id: "delayed-native-message",
    content: "youtube.com/watch?v=delayed-native",
    embeds: [],
    reply: async (payload: unknown) => {
      delayedReplies.push(payload);
    },
  });
  // 公式 Embed が後から付くのを待たず、すぐ自前のカードを作る
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async () => {
      delayedFallbackCalled = true;
      return [];
    },
    mediaResolver: async () => ({ status: "fallback", reason: "test_stub" }),
  }).onMessage(delayedMessage);
  assert.equal(delayedFallbackCalled, true);
  assert.equal(delayedReplies.length, 1);

  let dmYoutubeCalls = 0;
  const dmMessage = createMessage({
    ...messageOptions,
    guild: null,
    content: "youtube.com/watch?v=dm-test",
    suppressEmbeds: async () => {
      throw new Error("suppress should not be called in dm");
    },
    reply: async () => {
      throw new Error("reply should not be called in dm");
    },
  });
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async () => {
      dmYoutubeCalls += 1;
      return [];
    },
  }).onMessage(dmMessage);
  assert.equal(dmYoutubeCalls, 0);

  const tier2Options: unknown[] = [];
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async (_targets, options) => {
      tier2Options.push(options);
      return [];
    },
  }).onMessage(createMessage({
    ...messageOptions,
    guild: { id: "guild-1", premiumTier: 2 },
    content: "youtube.com/watch?v=tier2",
  }));
  assert.equal((tier2Options[0] as { attachmentSizeLimitBytes?: number }).attachmentSizeLimitBytes, 50_000_000);

  const defaultLimitOptions: unknown[] = [];
  await new LinkPreviewMessageHandler(injectedCtx, {
    buildYouTubeReplyPayloads: async (_targets, options) => {
      defaultLimitOptions.push(options);
      return [];
    },
  }).onMessage(createMessage({
    ...messageOptions,
    guild: { id: "guild-1", premiumTier: 1 },
    content: "youtube.com/watch?v=default-limit",
  }));
  assert.equal((defaultLimitOptions[0] as { attachmentSizeLimitBytes?: number }).attachmentSizeLimitBytes, 10 * 1024 * 1024);

  const productionEvents: string[] = [];
  const productionReplies: unknown[] = [];
  const savedReferences: unknown[] = [];
  await new LinkPreviewMessageHandler(createCtx({ BOT_PROFILE: "production" }), {
    cacheYouTubeVideoForPost: async (_ctx, target) => {
      productionEvents.push(`cache:${target.videoId}`);
      return { mediaMode: "vps", mediaUrl: `https://media.example/${target.videoId}.mp4`, lastError: null };
    },
    saveYouTubeVideoCacheReference: async (_ctx, _repo, target, _input, notification) => {
      savedReferences.push({ target, notification });
      return notification.media;
    },
    buildYouTubeReplyPayloads: async () => {
      throw new Error("VPS媒体ではnative Embedを使ってよい");
    },
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=cache-before-native",
    embeds: [{ toJSON: () => ({ ...nativeEmbed, url: "https://www.youtube.com/watch?v=cache-before-native" }) }],
    reply: async (payload: unknown) => {
      productionEvents.push("reply");
      productionReplies.push(payload);
      return { id: "production-reply", components: [], edit: async () => undefined };
    },
  }));
  assert.deepEqual(productionEvents, ["cache:cache-before-native", "reply"]);
  assert.equal(JSON.stringify(productionReplies[0]).includes("https://media.example/cache-before-native.mp4"), true);
  assert.equal((savedReferences[0] as { notification: { message: { id: string } } }).notification.message.id, "production-reply");

  let recoveryReplyCount = 0;
  let recoveryFallbackBuilds = 0;
  await new LinkPreviewMessageHandler(createCtx({ BOT_PROFILE: "production" }), {
    cacheYouTubeVideoForPost: async () => ({ mediaMode: "vps", mediaUrl: "https://media.example/recovery.mp4", lastError: null }),
    saveYouTubeVideoCacheReference: async () => { throw new Error("reference recovery failed"); },
    buildYouTubeReplyPayloads: async () => { recoveryFallbackBuilds += 1; return []; },
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=reference-recovery",
    embeds: [{ toJSON: () => ({ ...nativeEmbed, url: "https://www.youtube.com/watch?v=reference-recovery" }) }],
    reply: async () => { recoveryReplyCount += 1; return { id: "recovery-reply", components: [], edit: async () => undefined }; },
  }));
  assert.equal(recoveryReplyCount, 1);
  assert.equal(recoveryFallbackBuilds, 0);

  const fallbackPayloads: unknown[] = [];
  await new LinkPreviewMessageHandler(createCtx({ BOT_PROFILE: "production" }), {
    cacheYouTubeVideoForPost: async () => ({
      mediaMode: "google",
      mediaUrl: "https://rr.example.googlevideo.com/direct.mp4",
      lastError: "cache_persist_error",
    }),
    saveYouTubeVideoCacheReference: async (_ctx, _repo, _target, _input, notification) => notification.media,
    buildYouTubeReplyPayloads: async () => [buildYouTubeComponentsOnlyFallbackPayload("https://www.youtube.com/watch?v=google-fallback")],
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=google-fallback",
    reply: async (payload: unknown) => {
      fallbackPayloads.push(payload);
      return { id: "google-reply", components: [], edit: async () => undefined };
    },
  }));
  const fallbackJson = JSON.stringify(fallbackPayloads[0]);
  assert.equal(fallbackJson.includes("rr.example.googlevideo.com/direct.mp4"), false);
  assert.equal(fallbackJson.includes("i.ytimg.com"), false);
  assert.equal(fallbackJson.includes("attachment://"), false);

  let nonVideoCacheCalls = 0;
  await new LinkPreviewMessageHandler(createCtx({ BOT_PROFILE: "production" }), {
    cacheYouTubeVideoForPost: async () => {
      nonVideoCacheCalls += 1;
      return { mediaMode: "none", lastError: null };
    },
    buildYouTubeReplyPayloads: async () => [],
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/playlist?list=playlist-1 youtube.com/@channel-1",
    reply: async () => ({ id: "playlist-reply" }),
  }));
  assert.equal(nonVideoCacheCalls, 0);

  let debugCacheCalls = 0;
  await new LinkPreviewMessageHandler(createCtx({ BOT_PROFILE: "debug" }), {
    cacheYouTubeVideoForPost: async () => {
      debugCacheCalls += 1;
      return { mediaMode: "none", lastError: null };
    },
    buildYouTubeReplyPayloads: async () => [],
  }).onMessage(createMessage({
    ...messageOptions,
    content: "youtube.com/watch?v=debug-video",
    reply: async () => ({ id: "debug-reply" }),
  }));
  assert.equal(debugCacheCalls, 0);

  const githubTarget = parseGithubUrl("https://github.com/octo/hello/issues/42")!;
  const githubEmbedImageUrl = "https://opengraph.githubassets.com/abc/octo/hello";
  assert.deepEqual(extractGithubEmbedImageUrls(createMessage({ embeds: [
    { toJSON: () => ({ url: "https://github.com/octo/hello", image: { url: githubEmbedImageUrl } }) },
    { toJSON: () => ({ url: "https://example.com/not-github", image: { url: "https://example.com/ignored.png" } }) },
  ] })), new Map([["https://github.com/octo/hello", githubEmbedImageUrl]]));
  const githubFailureResult = {
    target: githubTarget,
    status: "error" as const,
    reason: "not_found" as const,
    payload: buildGithubFailurePayload(githubTarget, "not_found"),
  };
  let githubOnlySuppressCalls = 0;
  const githubOnlyReplies: unknown[] = [];
  await new LinkPreviewMessageHandler(createCtx(), {
    buildGithubReplyPayloads: async () => [githubFailureResult],
  }).onMessage(createMessage({
    ...messageOptions,
    content: githubTarget.canonicalUrl,
    embeds: [],
    suppressEmbeds: async () => { githubOnlySuppressCalls += 1; },
    reply: async (payload: unknown) => { githubOnlyReplies.push(payload); },
  }));
  assert.equal(githubOnlySuppressCalls, 0);
  assert.equal(githubOnlyReplies.length, 0);

  // 一時的な失敗だけの GitHub 単独投稿は、カードを出さずに再試行対象として追跡側へ伝える
  const deferred: string[][] = [];
  for (const reason of ["rate_limited", "not_found"] as const) {
    await new LinkPreviewMessageHandler(createCtx(), {
      buildGithubReplyPayloads: async () => [{
        target: githubTarget, status: "error" as const, reason, payload: buildGithubFailurePayload(githubTarget, reason),
      }],
      deferExpansion: async (_message, key) => { deferred.push([reason, key]); },
    }).onMessage(createMessage({
      ...messageOptions, content: githubTarget.canonicalUrl, embeds: [],
      suppressEmbeds: async () => undefined, reply: async () => undefined,
    }));
  }
  assert.deepEqual(deferred, [["rate_limited", "github:retry"]]);

  let githubMixedSuppressCalls = 0;
  const githubMixedReplies: unknown[] = [];
  const githubRepositoryTarget = parseGithubUrl("https://github.com/octo/hello")!;
  const githubSuccessResult = {
    target: githubRepositoryTarget,
    status: "success" as const,
    payload: {
      embeds: [],
      flags: MessageFlags.IsComponentsV2,
      components: [{
        type: ComponentType.Container,
        components: [{ type: ComponentType.TextDisplay, content: "GitHub成功カード" }],
      }],
      allowedMentions: { parse: [], repliedUser: false },
    } satisfies GithubPreviewPayload,
  };
  await new LinkPreviewMessageHandler(createCtx(), {
    buildGithubReplyPayloads: async () => [githubSuccessResult, githubFailureResult],
  }).onMessage(createMessage({
    ...messageOptions,
    content: "https://github.com/octo/hello https://github.com/octo/hello/issues/42",
    embeds: [],
    suppressEmbeds: async () => { githubMixedSuppressCalls += 1; },
    reply: async (payload: unknown) => { githubMixedReplies.push(payload); },
  }));
  assert.equal(githubMixedSuppressCalls, 1);
  assert.equal(githubMixedReplies.length, 2);
  assert.equal(JSON.stringify(githubMixedReplies[0]).includes("GitHub成功カード"), true);
  assert.equal(JSON.stringify(githubMixedReplies[1]).includes("GitHubリンクを取得できませんでした"), true);

  let githubMaxTargets: string[] = [];
  await new LinkPreviewMessageHandler(createCtx(), {
    buildGithubReplyPayloads: async (targets) => {
      githubMaxTargets = targets.map((item) => item.canonicalUrl);
      return targets.map((item) => ({
        target: item,
        status: "error" as const,
        reason: "not_found" as const,
        payload: buildGithubFailurePayload(item, "not_found"),
      }));
    },
  }).onMessage(createMessage({
    ...messageOptions,
    content: Array.from({ length: 6 }, (_, index) => `https://github.com/octo/hello/issues/${index + 1}`).join(" "),
    embeds: [],
    suppressEmbeds: async () => { throw new Error("GitHub-only failures must not suppress"); },
    reply: async () => { throw new Error("GitHub-only failures must not reply"); },
  }));
  assert.equal(githubMaxTargets.length, 5);

  let mixedWithExistingSuppressCalls = 0;
  const mixedWithExistingReplies: unknown[] = [];
  await new LinkPreviewMessageHandler(createCtx(), {
    expandTwitterLinks: async () => [],
    buildGithubReplyPayloads: async () => [githubFailureResult],
  }).onMessage(createMessage({
    ...messageOptions,
    content: `https://x.com/user/status/123 ${githubTarget.canonicalUrl}`,
    embeds: [],
    suppressEmbeds: async () => { mixedWithExistingSuppressCalls += 1; },
    reply: async (payload: unknown) => { mixedWithExistingReplies.push(payload); },
  }));
  assert.equal(mixedWithExistingSuppressCalls, 1);
  assert.equal(mixedWithExistingReplies.length, 1);

  const refreshMessage = (url: string) => createMessage({
    id: "message-1",
    components: [{
      toJSON: () => ({
        type: ComponentType.Container,
        components: [{
          type: ComponentType.ActionRow,
          components: [{ type: ComponentType.Button, style: 5, label: "開く", url }],
        }],
      }),
    }],
  });
  const refreshed = await refreshPreviewTranslationState(
    refreshMessage("https://www.youtube.com/watch?v=video-1"),
    createCtx(),
    "guild-1",
    "channel-1",
    {
      buildYouTube: async () => [{ previewState: {
        document: {
          version: 1,
          source: "youtube",
          url: "https://www.youtube.com/watch?v=video-1",
          openLabel: "YouTubeで開く",
          blocks: [],
        },
        translations: { translations: {} },
      } }],
    },
  );
  assert.equal(refreshed?.document.source, "youtube");
  assert.equal(refreshed?.messageId, "message-1");
  const refreshGithubMessage = createMessage({
    id: "message-2",
    components: [{
      toJSON: () => ({
        type: ComponentType.Container,
        components: [
          {
            type: ComponentType.MediaGallery,
            items: [{ media: { url: githubEmbedImageUrl } }],
          },
          {
            type: ComponentType.ActionRow,
            components: [{ type: ComponentType.Button, style: 5, label: "開く", url: githubTarget.canonicalUrl }],
          },
        ],
      }),
    }],
  });
  let refreshedGithubImageOptions: ReadonlyMap<string, string> | undefined;
  const refreshedGithub = await refreshPreviewTranslationState(
    refreshGithubMessage,
    createCtx({ GITHUB_API_TOKEN: "test-token" }),
    "guild-1",
    "channel-1",
    {
      buildGithub: async (_targets, options) => {
        refreshedGithubImageOptions = options?.imageUrlByCanonicalUrl;
        return [{
          target: githubTarget,
          status: "success" as const,
          payload: {
            embeds: [],
            flags: MessageFlags.IsComponentsV2,
            components: [],
            allowedMentions: { parse: [], repliedUser: false },
            previewState: {
              document: {
                version: 1,
                source: "github",
                url: githubTarget.canonicalUrl,
                openLabel: "GitHubで開く",
                blocks: [],
              },
              translations: {
                translations: {
                  body: {
                    shouldTranslate: true,
                    sourceLanguage: "en",
                    confidence: 1,
                    translatedText: "本文",
                  },
                },
              },
            },
          },
        }];
      },
    },
  );
  assert.equal(refreshedGithub?.document.source, "github");
  assert.equal(refreshedGithub?.messageId, "message-2");
  assert.equal(refreshedGithubImageOptions?.get(githubTarget.canonicalUrl), githubEmbedImageUrl);
  // 専用の展開に当てはまらないリンクは汎用の展開として作り直す
  const refreshedWebUrls: string[] = [];
  assert.equal(await refreshPreviewTranslationState(
    refreshMessage("https://example.com"),
    createCtx(),
    "guild-1",
    "channel-1",
    {
      buildWeb: async (targets) => {
        refreshedWebUrls.push(...targets.map((target) => target.url));
        return targets.map((target) => ({ target, status: "error" as const, reason: "http_error" as const }));
      },
    },
  ), null);
  assert.deepEqual(refreshedWebUrls, ["https://example.com/"]);
  const refreshedWeb = await refreshPreviewTranslationState(
    refreshMessage("https://example.com/article"),
    createCtx(),
    "guild-1",
    "channel-1",
    {
      buildWeb: async (targets) => targets.map((target) => ({
        target,
        status: "success" as const,
        payload: {
          embeds: [],
          flags: MessageFlags.IsComponentsV2,
          components: [],
          allowedMentions: { parse: [], repliedUser: false },
          previewState: {
            document: {
              version: 1 as const,
              source: "web" as const,
              url: target.url,
              openLabel: "リンクを開く",
              summaryAction: true,
              blocks: [],
            },
            translations: {
              translations: {
                title: { shouldTranslate: true, sourceLanguage: "en", confidence: 1, translatedText: "記事" },
              },
            },
          },
        },
      })),
    },
  );
  assert.equal(refreshedWeb?.document.source, "web");
  assert.equal(refreshedWeb?.sourceUrl, "https://example.com/article");

  // TikTok の展開はキュー待ちがあるため、完了を待たずに onMessage を返す（後続の AutoMod 等を止めない）
  {
    let release!: () => void;
    let started = 0;
    let suppressed = 0;
    const tiktokMessage = createMessage({
      id: "tiktok-1",
      author: { bot: false, id: "user-1" },
      guild: { id: "guild-1", premiumTier: 0 },
      guildId: "guild-1",
      channelId: "channel-1",
      content: "https://www.tiktok.com/@user/video/123",
      suppressEmbeds: async () => { suppressed += 1; },
      reply: async () => undefined,
    });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTikTokLinks: async () => {
        started += 1;
        await new Promise<void>((resolve) => { release = resolve; });
      },
    }).onMessage(tiktokMessage);
    assert.equal(started, 1);
    assert.equal(suppressed, 1);
    release();
  }

  assert.deepEqual(extractInstagramLinks([
    "https://www.instagram.com/reel/DHVrPLrIyQ_/?igsh=abc",
    "instagram.com/p/BsOGulcndj-/。",
    "m.instagram.com/p/CabcdEFG",
    "instagr.am/p/CxyzABCD",
    "https://instagram.com.evil.example/p/BsOGulcndj-/",
    "notinstagram.com/p/BsOGulcndj-/",
  ].join(" ")), [
    "https://www.instagram.com/reel/DHVrPLrIyQ_/?igsh=abc",
    "instagram.com/p/BsOGulcndj-/",
    "m.instagram.com/p/CabcdEFG",
    "instagr.am/p/CxyzABCD",
  ]);

  // Instagram も TikTok と共有キューを使うため、完了を待たずに onMessage を返し、元の埋め込みは非表示にする
  {
    let release!: () => void;
    const expanded: Array<{ shortcode: string; attachmentSizeLimitBytes: number }> = [];
    let suppressed = 0;
    await new LinkPreviewMessageHandler(createCtx(), {
      expandInstagramLinks: async (_message, targets, deps) => {
        expanded.push(...targets.map((t) => ({ shortcode: t.shortcode, attachmentSizeLimitBytes: deps.attachmentSizeLimitBytes })));
        await new Promise<void>((resolve) => { release = resolve; });
      },
    }).onMessage(createMessage({
      id: "instagram-1",
      author: { bot: false, id: "user-1" },
      guild: { id: "guild-1", premiumTier: 0 },
      guildId: "guild-1",
      channelId: "channel-1",
      content: "見て https://www.instagram.com/reel/DHVrPLrIyQ_/?igsh=abc と instagram.com/natgeo/reel/DHVrPLrIyQ_/",
      suppressEmbeds: async () => { suppressed += 1; },
      reply: async () => undefined,
    }));
    assert.deepEqual(expanded.map((e) => e.shortcode), ["DHVrPLrIyQ_"], "同じ投稿は1回だけ展開する");
    assert.ok((expanded[0]?.attachmentSizeLimitBytes ?? 0) > 0);
    assert.equal(suppressed, 1);
    release();
  }

  // 表示切り替え時の再構築では、メディアを取得しないよう添付サイズ上限0で構築する
  {
    let refreshOptions: { attachmentSizeLimitBytes: number } | undefined;
    const instagramUrl = "https://www.instagram.com/reel/DHVrPLrIyQ_/";
    const refreshedInstagram = await refreshPreviewTranslationState(
      refreshMessage(instagramUrl),
      createCtx(),
      "guild-1",
      "channel-1",
      {
        buildInstagram: async (_targets, options) => {
          refreshOptions = options;
          return [{
            embeds: [],
            flags: MessageFlags.IsComponentsV2,
            components: [],
            files: [],
            allowedMentions: { parse: [], repliedUser: false },
            previewState: {
              document: { version: 1, source: "instagram", url: instagramUrl, openLabel: "Instagramで開く", blocks: [] },
              translations: { translations: {} },
            },
          }];
        },
      },
    );
    assert.equal(refreshOptions?.attachmentSizeLimitBytes, 0);
    assert.equal(refreshedInstagram?.document.source, "instagram");
    assert.equal(refreshedInstagram?.sourceUrl, instagramUrl);
    assert.equal(refreshedInstagram?.messageId, "message-1");
  }

  // 記事カードの「記事を開く」が Steam のページを指していても、X のプレビューは X として再構築する
  {
    const calls: string[] = [];
    const xMessage = createMessage({
      id: "message-3",
      components: [{
        toJSON: () => ({
          type: ComponentType.Container,
          components: [{
            type: ComponentType.ActionRow,
            components: [
              { type: ComponentType.Button, style: 5, label: "Xで開く", url: "https://x.com/user/status/123" },
              { type: ComponentType.Button, style: 5, label: "記事を開く", url: "https://store.steampowered.com/app/620/Portal_2/" },
            ],
          }],
        }),
      }],
    });
    const refreshedX = await refreshPreviewTranslationState(
      xMessage,
      createCtx(),
      "guild-1",
      "channel-1",
      {
        buildSteam: async () => { calls.push("steam"); return []; },
        buildTwitter: async () => {
          calls.push("x");
          return [{
            embeds: [],
            flags: MessageFlags.IsComponentsV2,
            components: [],
            allowedMentions: { parse: [], repliedUser: false },
            previewState: {
              document: { version: 1, source: "x", url: "https://x.com/user/status/123", openLabel: "Xで開く", blocks: [] },
              translations: { translations: {} },
            },
          }];
        },
      },
    );
    assert.deepEqual(calls, ["x"]);
    assert.equal(refreshedX?.document.source, "x");
  }

  // Discord の公式 Embed が抑制の後から生成された場合は、カードを送った後に取り直して、残っていればもう一度抑制する
  const lateEmbedMessage = (options: {
    lateEmbeds: number;
    failFetch?: boolean;
    failSuppress?: boolean;
    content?: string;
  }) => {
    const events: string[] = [];
    const message = createMessage({
      id: "late-1",
      author: { bot: false, id: "user-1" },
      guild: { id: "guild-1", premiumTier: 0 },
      guildId: "guild-1",
      channelId: "channel-1",
      content: options.content ?? "https://x.com/user/status/123",
      embeds: [],
      suppressEmbeds: async () => {
        events.push("suppress");
        if (options.failSuppress) throw new Error("Missing Permissions");
      },
      reply: async () => { events.push("reply"); return { id: "reply-1" }; },
      fetch: async () => {
        events.push("fetch");
        if (options.failFetch) throw new Error("Unknown Message");
        return {
          embeds: Array.from({ length: options.lateEmbeds }, () => ({})),
          suppressEmbeds: async () => { events.push("suppress-late"); },
        };
      },
    });
    return { message, events };
  };
  {
    const { message, events } = lateEmbedMessage({ lateEmbeds: 1 });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTwitterLinks: async () => { events.push("x-cards"); return []; },
    }).onMessage(message);
    assert.deepEqual(events, ["suppress", "x-cards", "fetch", "suppress-late"]);
  }
  {
    const { message, events } = lateEmbedMessage({ lateEmbeds: 0 });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTwitterLinks: async () => { events.push("x-cards"); return []; },
    }).onMessage(message);
    assert.deepEqual(events, ["suppress", "x-cards", "fetch"], "Embed が無ければ抑制し直さない");
  }
  {
    const { message, events } = lateEmbedMessage({ lateEmbeds: 1, failFetch: true });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTwitterLinks: async () => { events.push("x-cards"); return []; },
    }).onMessage(message);
    assert.deepEqual(events, ["suppress", "x-cards", "fetch"], "取り直しに失敗しても例外にしない");
  }
  {
    // 権限不足などで最初の抑制に失敗したときは、再確認しても抑制できないので取り直さない
    const { message, events } = lateEmbedMessage({ lateEmbeds: 1, failSuppress: true });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTwitterLinks: async () => { events.push("x-cards"); return []; },
    }).onMessage(message);
    assert.deepEqual(events, ["suppress", "x-cards"]);
  }
  // 抑制の前に messageUpdate の監視を始め（抑制との間に付いた Embed も取りこぼさない）、抑制に失敗したら監視をやめる。
  // カードの送信は抑制の完了を待たない
  {
    const { message, events } = lateEmbedMessage({ lateEmbeds: 0 });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTwitterLinks: async () => { events.push("x-cards"); return []; },
      lateEmbedWatcher: {
        watch: (watched) => { events.push(`watch:${watched.id}`); },
        unwatch: (id) => { events.push(`unwatch:${id}`); },
      },
    }).onMessage(message);
    assert.deepEqual(events, ["watch:late-1", "suppress", "x-cards", "fetch"]);
  }
  {
    const { message, events } = lateEmbedMessage({ lateEmbeds: 0, failSuppress: true });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTwitterLinks: async () => { events.push("x-cards"); return []; },
      lateEmbedWatcher: {
        watch: (watched) => { events.push(`watch:${watched.id}`); },
        unwatch: (id) => { events.push(`unwatch:${id}`); },
      },
    }).onMessage(message);
    assert.deepEqual(events, ["watch:late-1", "suppress", "x-cards", "unwatch:late-1"]);
  }
  {
    const { message, events } = lateEmbedMessage({ lateEmbeds: 1, content: "ただの雑談です" });
    await new LinkPreviewMessageHandler(createCtx(), {
      lateEmbedWatcher: {
        watch: (watched) => { events.push(`watch:${watched.id}`); },
        unwatch: (id) => { events.push(`unwatch:${id}`); },
      },
    }).onMessage(message);
    assert.deepEqual(events, [], "プレビュー対象が無ければ監視しない");
  }
  {
    // プレビュー対象が無いメッセージは最初から抑制していないので、取り直しもしない
    const { message, events } = lateEmbedMessage({ lateEmbeds: 1, content: "ただの雑談です" });
    await new LinkPreviewMessageHandler(createCtx()).onMessage(message);
    assert.deepEqual(events, []);
  }
  {
    // TikTok は完了を待たずに展開するので、展開が終わった後にも取り直して確認する
    let release!: () => void;
    const { message, events } = lateEmbedMessage({ lateEmbeds: 1, content: "https://www.tiktok.com/@user/video/123" });
    await new LinkPreviewMessageHandler(createCtx(), {
      expandTikTokLinks: async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        events.push("tiktok-cards");
      },
    }).onMessage(message);
    const beforeTikTok = events.length;
    // カードをまだ送っていない onMessage の終わりには取り直さない（展開が終わってから確認する）
    assert.deepEqual(events, ["suppress"]);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(events.slice(beforeTikTok), ["tiktok-cards", "fetch", "suppress-late"]);
  }

  // カードを出すか決める前の build の失敗は、onMessage の呼び出し元へ返す
  {
    const events: string[] = [];
    const handler = new LinkPreviewMessageHandler(createCtx(), { lateEmbedWatcher: null });
    (handler as unknown as { sites: unknown[] }).sites = [{
      hasLinks: () => true,
      open: () => ({
        hasTargets: true,
        shouldSuppress: () => false,
        build: async () => {
          events.push("build");
          throw new Error("build failed early");
        },
        expand: async () => {
          events.push("expand");
          return false;
        },
      }),
    }];
    await assert.rejects(
      handler.onMessage(createMessage({
        id: "build-fails-early",
        content: "x",
        channelId: "channel",
        author: { bot: false },
        guild: { id: "guild-1" },
        guildId: "guild-1",
      })),
      /build failed early/,
    );
    assert.deepEqual(events, ["build"]);
  }

  // 先のサイトの展開を待つ間に別の build が失敗しても呼び出し元へ返す
  // 待っていない build の失敗が unhandledRejection にならないことも確かめる
  {
    const events: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    let startExpand!: () => void;
    let releaseExpand!: () => void;
    let rejectBuild!: (error: Error) => void;
    const expandStarted = new Promise<void>((resolve) => {
      startExpand = resolve;
    });
    const expandGate = new Promise<void>((resolve) => {
      releaseExpand = resolve;
    });
    const handler = new LinkPreviewMessageHandler(createCtx(), { lateEmbedWatcher: null });
    (handler as unknown as { sites: unknown[] }).sites = [
      {
        hasLinks: () => true,
        open: () => ({
          hasTargets: true,
          shouldSuppress: () => true,
          expand: async () => {
            events.push("expand-start");
            startExpand();
            await expandGate;
            events.push("expand-end");
            return false;
          },
        }),
      },
      {
        hasLinks: () => true,
        open: () => ({
          hasTargets: true,
          shouldSuppress: () => false,
          build: () => new Promise<void>((_resolve, reject) => {
            rejectBuild = reject;
          }),
          expand: async () => {
            events.push("second-expand");
            return false;
          },
        }),
      },
    ];
    process.on("unhandledRejection", onUnhandled);
    try {
      const handled = handler.onMessage(createMessage({
        id: "build-fails-late",
        content: "x",
        channelId: "channel",
        author: { bot: false },
        guild: { id: "guild-1" },
        guildId: "guild-1",
        suppressEmbeds: async () => undefined,
      })).then(
        () => "resolved",
        (error: unknown) => {
          events.push(String(error));
          return "rejected";
        },
      );
      await expandStarted;
      rejectBuild(new Error("build failed late"));
      // まだ待っていない build の拒否が起きても unhandledRejection にしない
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
      assert.deepEqual(events, ["expand-start"]);
      releaseExpand();
      assert.equal(await handled, "rejected");
      assert.deepEqual(events, ["expand-start", "expand-end", "Error: build failed late"]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  // カードの作り直しで先出しが要らないとき、遅いサイトの完成を待たずに次のサイトを更新する
  {
    const events: string[] = [];
    let releaseGithub!: () => void;
    const githubGate = new Promise<void>((resolve) => {
      releaseGithub = resolve;
    });
    const buildOne = (gate: Promise<void>) => async (
      targets: readonly unknown[],
      options?: { onInitial?: (results: unknown[]) => void },
    ) => {
      const results = [{ target: targets[0], status: "success", payload: { components: [] } }];
      options?.onInitial?.(results);
      await gate;
      return results;
    };
    const handler = new LinkPreviewMessageHandler(createCtx(), {
      lateEmbedWatcher: null,
      suppressLateEmbeds: async () => undefined,
      replyInitial: async () => false,
      replyExpansion: async (_message: Message, key: string) => {
        events.push(key);
        return createMessage({ id: key });
      },
      buildGithubReplyPayloads: buildOne(githubGate),
      buildWebReplyPayloads: buildOne(new Promise((resolve) => setTimeout(resolve, 5))),
      // GitHub と Web で build 結果の型が異なるため、共通の偽 build 関数を両方の型に合わせて型を消す。
    } as never);

    const handled = handler.onMessage(createMessage({
      id: "rerender",
      content: "https://github.com/octo/hello https://a.example/",
      channelId: "channel",
      author: { bot: false },
      guild: { id: "guild-1" },
      guildId: "guild-1",
      embeds: [],
      suppressEmbeds: async () => undefined,
    }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const eventsBeforeGithub = [...events];
    releaseGithub();
    await handled;

    assert.deepEqual(eventsBeforeGithub, ["web:0"]);
    assert.deepEqual(events, ["web:0", "github:0"]);
  }
}

// 展開が無くなった投稿は、監視を止め、抑制していた場合だけ公式 Embed を戻す
{
  const unwatched: string[] = [];
  const suppressions: boolean[] = [];
  const handler = new LinkPreviewMessageHandler(createCtx(), {
    lateEmbedWatcher: { watch: () => undefined, unwatch: (id: string) => { unwatched.push(id); } },
  });
  const messageWith = (suppressed: boolean) => createMessage({
    id: "m", flags: { has: (flag: number) => suppressed && flag === MessageFlags.SuppressEmbeds },
    suppressEmbeds: async (value: boolean) => { suppressions.push(value); },
  });
  await handler.releaseEmbeds(messageWith(true));
  await handler.releaseEmbeds(messageWith(false));
  assert.deepEqual(unwatched, ["m", "m"]);
  assert.deepEqual(suppressions, [false]);
}

// 追跡中に1サイトが失敗しても、残りの処理を待ってから失敗を伝える
{
  const events: string[] = [];
  let finish!: () => void;
  const background = new Promise<void>((resolve) => { finish = resolve; }).then(() => { events.push("background"); });
  const handler = new LinkPreviewMessageHandler(createCtx(), {
    replyExpansion: async () => createMessage({ id: "reply" }), lateEmbedWatcher: null,
  });
  const session = (expand: (run: { backgroundTasks: Promise<void>[] }) => Promise<boolean>) => ({
    hasLinks: () => true, open: () => ({ hasTargets: true, shouldSuppress: () => false, expand }),
  });
  (handler as unknown as { sites: unknown[] }).sites = [
    session(async (run) => { run.backgroundTasks.push(background); return false; }),
    session(async () => { throw new Error("expand failed"); }),
  ];
  const handled = handler.onMessage(createMessage({
    id: "failing", content: "x", channelId: "channel", author: { bot: false }, guild: { id: "guild-1" }, guildId: "guild-1",
  })).catch((error: unknown) => { events.push(String(error)); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, []);
  finish();
  await handled;
  assert.deepEqual(events, ["background", "Error: expand failed"]);
}

// リンクプレビューの既定のメディア解決は、失敗時に media-worker を1回だけ呼ぶ。
// 既定の resolver を渡しても resolveYouTubeVideoMediaWithRetry が1回で終える。
{
  const originalFetch = globalThis.fetch;
  let resolveMediaCalls = 0;
  setMediaWorkerBaseUrl("http://media-worker.test:8788");
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/youtube/resolve-media")) {
      resolveMediaCalls += 1;
      return new Response(JSON.stringify({ status: "fallback", reason: "timeout" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("unavailable", { status: 503 });
  }) as typeof fetch;
  try {
    const previewReplies: unknown[] = [];
    await new LinkPreviewMessageHandler(createCtx(), {
      fetcher: async () => new Response("unavailable", { status: 503 }),
      lateEmbedWatcher: null,
    }).onMessage(createMessage({
      id: "youtube-worker-once",
      author: { bot: false, id: "user-1" },
      guild: { id: "guild-1", premiumTier: 3 },
      guildId: "guild-1",
      channelId: "channel-1",
      content: "youtube.com/watch?v=worker-once",
      embeds: [{
        toJSON: () => ({
          type: "video",
          title: "Worker once",
          url: "https://www.youtube.com/watch?v=worker-once",
          thumbnail: { url: "https://i.ytimg.com/vi/worker-once/hqdefault.jpg" },
        }),
      }],
      suppressEmbeds: async () => undefined,
      reply: async (payload: unknown) => {
        previewReplies.push(payload);
      },
    }));
    assert.equal(resolveMediaCalls, 1);
    assert.equal(previewReplies.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    setMediaWorkerBaseUrl("http://127.0.0.1:8788");
  }
}

try {
  await run();
  console.log("linkPreviewMessageHandler.spec.ts: all assertions passed");
} catch (err) {
  console.error(err);
  process.exit(1);
}
