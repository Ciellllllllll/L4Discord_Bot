import assert from "node:assert/strict";
import { test } from "node:test";
import { ComponentType, MessageFlags, type Message } from "discord.js";
import { buildTwitterReplyPayloads, expandTwitterLinks } from "../twitter/twitterLinkExpansion.js";
import { buildSteamReplyPayloads, sendSteamLinkExpansion } from "../steam/steamLinkExpansion.js";
import { buildGithubFailurePayload, sendGithubLinkExpansion } from "../github/githubLinkExpansion.js";
import { buildYouTubeReplyPayloads, prepareYouTubeLinkExpansion, sendYouTubeLinkExpansion } from "../youtube/youtubeLinkExpansion.js";
import { expandTikTokLinks } from "../tiktok/tiktokLinkExpansion.js";
import { expandInstagramLinks } from "../instagram/instagramLinkExpansion.js";
import { expandQueuedMediaPreviews } from "./mediaPreviewExpansion.js";
import { createBoundedPreviewFetch } from "./previewMediaDownload.js";
import { LocalLlmQueue } from "../../ai/localLlmQueue.js";
import type { ExpansionReply } from "./linkExpansionTracker.js";

void test("all six preview senders register their responses through the shared expansion reply", async () => {
  const calls: string[] = [];
  const warnings: unknown[] = [];
  const source = {
    id: "source", guildId: "guild", channelId: "channel",
    reply: async () => { throw new Error("untracked reply must not be used"); },
  } as unknown as Message;
  const payload = {
    embeds: [] as [], flags: MessageFlags.IsComponentsV2 as const,
    components: [{ type: ComponentType.TextDisplay as const, content: "プレビュー" }],
    files: [], allowedMentions: { parse: [] as [], repliedUser: false as const },
  };
  const replyExpansion: ExpansionReply = async (message, key, sent) => {
    assert.equal(message, source);
    assert.deepEqual(sent.components, payload.components);
    calls.push(key);
    return { id: `reply-${key}` } as Message;
  };
  const deps = {
    db: {} as never, config: {} as never, log: { warn: (entry: unknown) => warnings.push(entry) }, replyExpansion,
    buildReplyPayloads: async () => [payload], attachmentSizeLimitBytes: 8 * 1024 * 1024,
    queue: new LocalLlmQueue({ maxConcurrent: 1, maxQueue: 1 }),
  };
  await expandTwitterLinks(source, [], deps);
  await sendSteamLinkExpansion(source, [], deps);
  await sendGithubLinkExpansion(source, [{ status: "success", target: {} as never, payload }], {
    db: deps.db, config: deps.config, log: deps.log, replyExpansion,
  });
  await sendYouTubeLinkExpansion(source, { items: [{
    target: { kind: "video", id: "abc", canonicalUrl: "https://youtu.be/abc", originalUrl: "https://youtu.be/abc" }, nativeEmbed: null,
  }] }, {
    ...deps,
    buildReplyPayloads: async () => [{ ...payload, resolvedMedia: { mediaUrl: "https://example.com/video.mp4" } }],
  });
  await expandTikTokLinks(source, [{ url: "https://www.tiktok.com/@user/video/1" }], deps);
  await expandInstagramLinks(source, [{ url: "https://www.instagram.com/p/abc/", shortcode: "abc", kind: "p" }], deps);
  assert.deepEqual(calls, ["twitter:0", "steam:0", "github:0", "youtube:0", "tiktok:0", "instagram:0"]);
  assert.deepEqual(warnings, []);
});

void test("transient Twitter, Steam and GitHub failures are reported as retryable fallbacks", async () => {
  const source = { id: "source", guildId: "guild", channelId: "channel" } as unknown as Message;
  const deps = (retries: Array<boolean | undefined>) => ({
    db: {} as never, config: {} as never, log: { warn: () => undefined },
    replyExpansion: (async (_message, _key, _payload, _quoted, options) => {
      retries.push(options?.retry);
      return { id: "reply" } as Message;
    }) as ExpansionReply,
  });
  const target = { id: "1", screenName: "user", originalUrl: "https://x.com/user/status/1", vxUrl: "https://vxtwitter.com/user/status/1" };
  const twitter = async (status: number) => {
    const retries: Array<boolean | undefined> = [];
    await expandTwitterLinks(source, [{ ...target, statusId: "1" }], {
      ...deps(retries),
      buildReplyPayloads: (targets, options) => buildTwitterReplyPayloads(targets, {
        ...options, fetcher: async () => new Response(null, { status }),
      }),
    });
    return retries;
  };
  assert.deepEqual(await twitter(503), [true]);
  assert.deepEqual(await twitter(404), [false]);

  const steamRetries: Array<boolean | undefined> = [];
  const steamTarget = { canonicalUrl: "https://store.steampowered.com/app/10/", appid: "10" } as never;
  const steamDeps = deps(steamRetries);
  await sendSteamLinkExpansion(source, [steamTarget], {
    ...steamDeps,
    buildReplyPayloads: (targets, options) => buildSteamReplyPayloads(targets, {
      ...options, exchangeRate: null,
      client: { fetchPagePreview: async () => { throw new Error("steam unavailable"); } } as never,
    }),
  });
  await sendSteamLinkExpansion(source, [steamTarget], {
    ...steamDeps,
    buildReplyPayloads: (targets, options) => buildSteamReplyPayloads(targets, {
      ...options, exchangeRate: null,
      client: { fetchPagePreview: async () => ({
        canonicalUrl: "https://store.steampowered.com/app/10/", title: "Game", body: "",
        price: { kind: "unknown" }, rating: {},
      }) } as never,
    }),
  });
  assert.deepEqual(steamRetries, [true, false]);

  const githubRetries: Array<boolean | undefined> = [];
  const githubTarget = { canonicalUrl: "https://github.com/o/r" } as never;
  const failure = (reason: "rate_limited" | "not_found") => ({
    target: githubTarget, status: "error" as const, reason, payload: buildGithubFailurePayload(githubTarget, reason),
  });
  await sendGithubLinkExpansion(source, [failure("rate_limited"), failure("not_found")], deps(githubRetries), { includeFailures: true });
  assert.deepEqual(githubRetries, [true, false]);
});

void test("transient YouTube fetch failures are reported as retryable component fallbacks", async () => {
  const source = { id: "source", guildId: "guild", channelId: "channel" } as unknown as Message;
  const run = async (status: number) => {
    const retries: Array<boolean | undefined> = [];
    await sendYouTubeLinkExpansion(source, { items: [{
      target: { kind: "video", id: `retry${status}`, canonicalUrl: `https://youtu.be/retry${status}`, originalUrl: `https://youtu.be/retry${status}` }, nativeEmbed: null,
    }] }, {
      db: {} as never, config: { YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 } as never, log: { warn: () => undefined }, mediaResolver: async () => ({ status: "fallback", reason: "test" }) as never,
      replyExpansion: (async (_message, _key, _payload, _quoted, options) => {
        retries.push(options?.retry);
        return { id: "reply" } as Message;
      }) as ExpansionReply,
      buildReplyPayloads: (targets, options) => buildYouTubeReplyPayloads(targets, {
        ...options, fetcher: async () => new Response(null, { status }),
      }),
    });
    return retries;
  };
  assert.deepEqual(await run(503), [true]);
  assert.deepEqual(await run(404), [false]);
});

void test("YouTube shows its card before the video is cached and completes it with the cached video", async () => {
  const events: string[] = [];
  const source = { id: "source", guildId: "guild", channelId: "channel", client: {} } as unknown as Message;
  const target = { kind: "video" as const, id: "staged", canonicalUrl: "https://youtu.be/staged", originalUrl: "https://youtu.be/staged" };
  let finishCache!: (media: { mediaMode: "vps"; mediaUrl: string; lastError: null }) => void;
  const plan = await prepareYouTubeLinkExpansion(source, [target], {
    production: true, deferCache: true,
    cache: () => new Promise((resolve) => { finishCache = resolve; }),
    waitForNative: async () => ({ title: "video", url: target.canonicalUrl, description: "https://store.steampowered.com/app/620/" }),
  });
  const saved: unknown[] = [];
  const done = sendYouTubeLinkExpansion(source, plan, {
    db: {} as never, config: {} as never, log: { warn: (entry: unknown) => { throw new Error(String(entry)); } },
    translate: async () => ({ translations: {} }),
    replyInitial: async (_message, key, payload) => {
      events.push(`initial ${key}`);
      assert.doesNotMatch(JSON.stringify(payload.components), /video\.mp4/);
      assert.doesNotMatch(JSON.stringify(payload.components), /動画を再取得/);
      return true;
    },
    onInitialSent: (links) => {
      events.push(`steam ${links.length}`);
      finishCache({ mediaMode: "vps", mediaUrl: "https://cdn.example/video.mp4", lastError: null });
    },
    replyExpansion: (async (_message, key, payload) => {
      events.push(`final ${key}`);
      assert.match(JSON.stringify(payload.components), /https:\/\/cdn\.example\/video\.mp4/);
      assert.match(JSON.stringify(payload.components), /動画を再取得/);
      return { id: "reply" } as Message;
    }) as ExpansionReply,
    cacheReferenceRepo: {} as never,
    saveReference: (async (...args: unknown[]) => { saved.push(args[4]); }) as never,
  });
  await done;
  assert.deepEqual(events, ["initial youtube:0", "steam 1", "final youtube:0"]);
  assert.equal((saved[0] as { media: { mediaMode: string } }).media.mediaMode, "vps");
});

void test("TikTok and Instagram show cards before downloading media and keep them when the queue is full", async () => {
  const source = { id: "source", guildId: "guild", channelId: "channel" } as unknown as Message;
  const run = async (queue: LocalLlmQueue) => {
    const events: string[] = [];
    await expandQueuedMediaPreviews(source, [{ url: "https://example.com/a" }, { url: "https://example.com/b" }], {
      source: "media", maxTargets: 3, db: {} as never, log: { warn: () => undefined }, queue,
      prepare: async (target) => ({ prepared: { result: target.url }, initial: { content: `draft ${target.url}` } }),
      replyInitial: async (_message, key) => { events.push(`initial ${key}`); return true; },
      build: async (_target, prepared) => { events.push(`download ${String(prepared?.result)}`); return { content: "final" }; },
      replyExpansion: (async (_message, key) => { events.push(`final ${key}`); return { id: "reply" } as Message; }) as ExpansionReply,
    });
    return events;
  };
  const events = await run(new LocalLlmQueue({ maxConcurrent: 1, maxQueue: 1 }));
  for (const [index, name] of ["a", "b"].entries()) {
    assert.ok(events.indexOf(`initial media:${index}`) < events.indexOf(`download https://example.com/${name}`));
    assert.ok(events.includes(`final media:${index}`));
  }
  assert.ok(events.indexOf("initial media:0") < events.indexOf("initial media:1"));

  const full = new LocalLlmQueue({ maxConcurrent: 1, maxQueue: 0 });
  let release!: () => void;
  full.enqueue({ userId: "busy", run: () => new Promise<void>((resolve) => { release = resolve; }) });
  assert.deepEqual(await run(full), ["initial media:0", "initial media:1"], "the initial cards stay for reconciliation");
  release();
});

void test("a YouTube card built without the native embed is completed with the cached video", async () => {
  const source = { id: "source", guildId: "guild", channelId: "channel", client: {} } as unknown as Message;
  const oembed = { title: "Direct title", author_name: "Author", provider_name: "YouTube", type: "video", html: "<iframe></iframe>" };
  for (const [id, status] of [["directok", 200], ["directfail", 404]] as const) {
    const target = { kind: "video" as const, id, canonicalUrl: `https://www.youtube.com/watch?v=${id}`, originalUrl: `https://youtu.be/${id}` };
    const finals: string[] = [];
    const drafts: string[] = [];
    const saved: Array<{ media: { mediaMode: string } }> = [];
    await sendYouTubeLinkExpansion(source, { items: [{
      target, nativeEmbed: null,
      pendingMedia: Promise.resolve({ mediaMode: "vps", mediaUrl: "https://cdn.example/video.mp4", lastError: null }),
    }] }, {
      db: {} as never, config: { YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 } as never, log: { warn: () => undefined },
      translate: async () => ({ translations: {} }),
      fetcher: async () => new Response(JSON.stringify(oembed), { status }),
      mediaResolver: async () => { throw new Error("the cached video must be used"); },
      replyInitial: async (_message, _key, payload) => { drafts.push(JSON.stringify(payload.components)); return true; },
      replyExpansion: (async (_message, _key, payload) => {
        finals.push(JSON.stringify(payload.components));
        return { id: "reply" } as Message;
      }) as ExpansionReply,
      cacheReferenceRepo: {} as never,
      saveReference: (async (...args: unknown[]) => { saved.push(args[4] as never); }) as never,
    });
    assert.equal(drafts.length, status === 200 ? 1 : 0);
    for (const draft of drafts) assert.doesNotMatch(draft, /video\.mp4/);
    assert.equal(finals.length, 1);
    assert.match(finals[0]!, /https:\/\/cdn\.example\/video\.mp4/);
    if (status === 200) assert.match(finals[0]!, /Direct title/);
    assert.equal(saved[0]!.media.mediaMode, "vps");
  }
});

void test("waiting preview fetches are bounded and a busy link falls back to its retryable url", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const bounded = createBoundedPreviewFetch({ schedule: ((run: () => Promise<unknown>) => gate.then(run)) as never }, 2);
  const accepted = [bounded(async () => 1), bounded(async () => 2)];
  assert.equal(await bounded(async () => 3), undefined);
  release();
  assert.deepEqual(await Promise.all(accepted), [1, 2]);
  assert.equal(await bounded(async () => 4), 4, "a finished fetch frees its place");
  await assert.rejects(bounded(async () => { throw new Error("failed"); }));
  assert.equal(await bounded(async () => 5), 5);

  const sent: unknown[] = [];
  await expandQueuedMediaPreviews({ id: "source", guildId: "guild" } as unknown as Message, [{ url: "https://example.com/a" }], {
    source: "media", maxTargets: 3, db: {} as never, log: { warn: () => undefined },
    queue: new LocalLlmQueue({ maxConcurrent: 1, maxQueue: 1 }),
    prepare: async () => undefined,
    replyInitial: async () => true,
    build: async () => { throw new Error("a busy link must not be built"); },
    replyExpansion: (async (_message, key, payload, _quoted, options) => {
      sent.push([key, payload.content, options?.retry]);
      return { id: "reply" } as Message;
    }) as ExpansionReply,
  });
  assert.deepEqual(sent, [["media:0", "https://example.com/a", true]]);
});
