import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AttachmentFlags, AttachmentFlagsBitField, ButtonStyle, ChannelType, Collection, ComponentType, EmbedType, MessageFlags, MessageFlagsBitField, PermissionFlagsBits,
  type APIEmbed, type APIMediaGalleryItem, type APIMessageComponent, type APIMessageTopLevelComponent, type Message,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { buildMessageLinkExpansionPayload, LeaveNotifierMessageHandler } from "./leaveNotifier.js";
import { CyclicQuoteError, type ExpansionReply } from "../linkPreviews/shared/linkExpansionTracker.js";

function makeMessage(input: {
  forwarded?: Message;
  content?: string;
  embeds?: APIEmbed[];
  components?: APIMessageTopLevelComponent[];
  attachments?: Array<{ url: string; name: string; contentType: string | null; spoiler?: boolean; description?: string; flags?: AttachmentFlags }>;
} = {}): Message {
  return {
    id: "400",
    channelId: "200",
    content: input.content ?? "",
    url: "https://discord.com/channels/100/200/400",
    createdAt: new Date("2026-06-10T00:00:00.000Z"),
    member: { displayName: "Bot Name" },
    author: {
      bot: true,
      username: "bot-user",
      displayAvatarURL: () => "https://cdn.example.com/avatar.png",
    },
    embeds: (input.embeds ?? []).map((embed) => ({ toJSON: () => embed })),
    components: (input.components ?? []).map((component) => ({ toJSON: () => component })),
    flags: new MessageFlagsBitField(
      input.components?.some((component) => component.type !== ComponentType.ActionRow) ? MessageFlags.IsComponentsV2 : 0,
    ),
    attachments: new Collection((input.attachments ?? []).map((attachment, index) => [
      String(index), { id: String(index), ...attachment, flags: new AttachmentFlagsBitField(attachment.flags ?? 0) },
    ])),
    messageSnapshots: new Collection(input.forwarded ? [["500", input.forwarded]] : []),
  } as unknown as Message;
}

function handlerFixture(options: {
  postingGuildId?: string;
  linkedChannelId?: string;
  actualGuildId?: string;
  botJoined?: boolean;
  sourceMemberExists?: boolean;
  readerAllowed?: boolean;
  botAllowed?: boolean;
  excluded?: boolean;
  privateThread?: boolean;
  threadMemberExists?: boolean;
  fetchFails?: boolean;
  content?: string;
  authorId?: string;
  authorBot?: boolean;
  replyExpansion?: ExpansionReply;
  lookupError?: { stage: "channel" | "member" | "threadMember" | "botMember" | "message"; code: number };
} = {}) {
  const fail = (stage: NonNullable<typeof options.lookupError>["stage"]) => {
    if (options.lookupError?.stage === stage) throw Object.assign(new Error("lookup failed"), { code: options.lookupError.code });
  };
  const sent: unknown[] = [];
  const warnings: unknown[] = [];
  const fetchedMembers: string[] = [];
  const messageFetchArgs: unknown[] = [];
  let messageFetches = 0;
  let settingsQueries = 0;
  const reader = { id: "reader", guild: { id: "100" } };
  const bot = { id: "bot" };
  const guild = {
    id: "100",
    members: {
      me: options.lookupError?.stage === "botMember" ? undefined : bot,
      fetchMe: async () => { fail("botMember"); return bot; },
      fetch: async (id: string) => {
        fail("member");
        fetchedMembers.push(id);
        return options.sourceMemberExists === false ? null : id === bot.id ? bot : reader;
      },
    },
  };
  const source = {
    guildId: options.actualGuildId ?? "100",
    guild,
    name: "source",
    type: options.privateThread ? ChannelType.PrivateThread : ChannelType.GuildText,
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: (member: unknown) => {
      assert.ok(member === reader || member === bot, "use members from the source guild");
      return {
        has: (permissions: unknown) => {
          if (permissions === PermissionFlagsBits.ManageThreads) return false;
          assert.deepEqual(permissions, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
          return member === reader ? options.readerAllowed !== false : options.botAllowed !== false;
        },
      };
    },
    members: { fetch: async () => { fail("threadMember"); return options.threadMemberExists === false ? null : { id: "reader" }; } },
    messages: {
      fetch: async (fetchOptions: unknown) => {
        messageFetches++;
        messageFetchArgs.push(fetchOptions);
        fail("message");
        if (options.fetchFails) throw new Error("Unknown Message");
        return makeMessage({ content: "引用本文" });
      },
    },
  };
  const query = {
    selectAll() { return this; },
    where() { return this; },
    executeTakeFirst: async () => {
      settingsQueries++;
      return { data: { auto_reply_excluded_channel_ids: options.excluded ? ["200"] : [] } };
    },
  };
  const ctx = {
    config: { GUILD_ID: "100" },
    db: { selectFrom: () => query },
    client: {
      user: bot,
      guilds: { cache: new Map(options.botJoined === false ? [] : [["100", guild]]) },
      channels: { fetch: async () => { fail("channel"); return source; } },
    },
    log: { warn: (entry: unknown) => warnings.push(entry) },
  } as unknown as Pick<CoreDeps, "config" | "db" | "log" | "client">;
  const message = {
    author: { id: options.authorId ?? "reader", bot: options.authorBot ?? false },
    member: { id: "reader", guild: { id: options.postingGuildId ?? "100" } },
    guild: { id: options.postingGuildId ?? "100" },
    guildId: options.postingGuildId ?? "100",
    channelId: "200",
    content: options.content ?? `https://discord.com/channels/100/${options.linkedChannelId ?? "200"}/400`,
    channel: {
      isTextBased: () => true,
      isDMBased: () => false,
      send: async (payload: unknown) => { sent.push(payload); },
    },
  } as unknown as Message;
  return {
    handler: new LeaveNotifierMessageHandler(ctx, options.replyExpansion), message, sent, warnings, fetchedMembers,
    messageFetches: () => messageFetches, messageFetchArgs, settingsQueries: () => settingsQueries,
  };
}

for (const stage of ["channel", "member", "threadMember", "botMember", "message"] as const) {
  void test(`propagates temporary ${stage} lookup errors so tracked quotes can be retried`, async () => {
    for (const code of [503, 50001, 50013]) {
      const fixture = handlerFixture({
        privateThread: true, lookupError: { stage, code },
        replyExpansion: async () => { throw new Error("must not send"); },
      });
      await assert.rejects(fixture.handler.onMessage(fixture.message), /lookup failed/);
      assert.equal(fixture.sent.length, 0);
    }
  });
}

for (const [stage, code] of [["channel", 10003], ["member", 10007], ["threadMember", 10007], ["message", 10008]] as const) {
  void test(`ignores definitively missing ${stage} resources`, async () => {
    const fixture = handlerFixture({
      privateThread: true, lookupError: { stage, code },
      replyExpansion: async () => { throw new Error("must not send"); },
    });
    await fixture.handler.onMessage(fixture.message);
    assert.equal(fixture.sent.length, 0);
  });
}

void test("a rejected cyclic quote does not turn into a retryable lookup failure", async () => {
  const fixture = handlerFixture({ replyExpansion: async () => { throw new CyclicQuoteError("cyclic quote"); } });
  await fixture.handler.onMessage(fixture.message);
  assert.equal(fixture.warnings.length, 1);
  assert.equal(fixture.sent.length, 0);
});

void test("registers a quoted message through the shared tracker after checking human permissions", async () => {
  const calls: Array<{ message: Message; key: string; quoted?: Message }> = [];
  const fixture = handlerFixture({
    postingGuildId: "999",
    replyExpansion: async (message, key, _payload, quoted) => {
      calls.push({ message, key, quoted });
      return {} as Message;
    },
  });
  assert.equal(fixture.handler.hasLinks(fixture.message), true);
  await fixture.handler.onMessage(fixture.message);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.message, fixture.message);
  assert.equal(calls[0]?.key, "discord:0");
  assert.equal(calls[0]?.quoted?.id, "400");
  assert.equal(calls[0]?.quoted?.channelId, "200");
  assert.equal(calls[0]?.quoted?.author.bot, true);
  assert.deepEqual(fixture.fetchedMembers, ["reader"]);
  assert.equal(fixture.sent.length, 0, "must not bypass tracking with a direct send");
});

for (const authorId of ["bot", "other-bot"]) {
  void test(`does not expand bot-authored links using bot permissions: ${authorId}`, async () => {
    const fixture = handlerFixture({ authorId, authorBot: true, readerAllowed: false, botAllowed: true });
    await fixture.handler.onMessage(fixture.message);
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.settingsQueries(), 0);
    assert.deepEqual(fixture.fetchedMembers, []);
    assert.equal(fixture.messageFetches(), 0);
  });
}

for (const content of ["普通の会話です", "", "https://example.com/article"]) {
  void test(`does not query settings when there is no Discord message link: ${JSON.stringify(content)}`, async () => {
    const fixture = handlerFixture({ postingGuildId: "999", content });
    await fixture.handler.onMessage(fixture.message);
    assert.equal(fixture.settingsQueries(), 0);
    assert.equal(fixture.messageFetches(), 0);
    assert.equal(fixture.sent.length, 0);
  });
}

for (const [name, options] of [
  ["same channel", {}],
  ["different channel", { linkedChannelId: "300" }],
  ["different server", { postingGuildId: "999", linkedChannelId: "300" }],
] as const) {
  void test(`quotes a message from ${name}`, async () => {
    const fixture = handlerFixture(options);
    await fixture.handler.onMessage(fixture.message);
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.settingsQueries(), 1);
    assert.equal(fixture.messageFetches(), 1);
    assert.ok(fixture.fetchedMembers.includes("reader"));
    const payload = fixture.sent[0] as { flags: number; allowedMentions: unknown };
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
    assert.equal(fixture.warnings.length, 0);
  });
}

for (const [name, options] of [
  ["bot has not joined", { botJoined: false }],
  ["link server does not match channel", { actualGuildId: "999" }],
  ["reader is not a source member", { sourceMemberExists: false }],
  ["reader cannot read history", { readerAllowed: false }],
  ["bot cannot read history", { botAllowed: false }],
  ["reader has not joined a private thread", { privateThread: true, threadMemberExists: false }],
  ["posting channel is excluded", { excluded: true }],
  ["prefix command", { content: "!echo https://discord.com/channels/100/200/400" }],
] as const) {
  void test(`does not quote when ${name}`, async () => {
    const fixture = handlerFixture(options);
    await fixture.handler.onMessage(fixture.message);
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.messageFetches(), 0);
    assert.equal(fixture.warnings.length, 0);
  });
}

void test("quotes an accessible private thread", async () => {
  const fixture = handlerFixture({ privateThread: true });
  await fixture.handler.onMessage(fixture.message);
  assert.equal(fixture.sent.length, 1);
});

void test("logs fetch errors without sending a partial quote", async () => {
  const fixture = handlerFixture({ fetchFails: true });
  await fixture.handler.onMessage(fixture.message);
  assert.equal(fixture.sent.length, 0);
  assert.equal(fixture.warnings.length, 1);
});

void test("retains legacy embeds and does not re-upload attachments", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({
    content: "本文あり",
    embeds: [{
      title: "通知タイトル", description: "通知本文", color: 0xff0000,
      image: { url: "https://cdn.example.com/image.png" },
      fields: [{ name: "項目", value: "値", inline: true }],
    }],
    attachments: [{ url: "https://cdn.example.com/report.pdf", name: "report.pdf", contentType: "application/pdf" }],
  }), "general");
  const json = JSON.stringify(payload);
  for (const text of ["本文あり", "通知タイトル", "通知本文", "項目", "値", "https://cdn.example.com/image.png"]) {
    assert.ok(json.includes(text), text);
  }
  assert.ok(!json.includes("report.pdf"));
});

void test("quotes nested V2 text, thumbnails, media and files without interactive controls", () => {
  const components: APIMessageTopLevelComponent[] = [{
    type: ComponentType.Container, id: 1, spoiler: true,
    components: [
      { type: ComponentType.TextDisplay, id: 2, content: "V2本文 @everyone <@123>" },
      {
        type: ComponentType.Section,
        components: [{ type: ComponentType.TextDisplay, content: "サムネイルの説明" }],
        accessory: { type: ComponentType.Thumbnail, media: { url: "https://cdn.example.com/thumb.png" } },
      },
      {
        type: ComponentType.Section,
        components: [{ type: ComponentType.TextDisplay, content: "ボタン横の本文" }],
        accessory: { type: ComponentType.Button, style: ButtonStyle.Primary, custom_id: "danger", label: "操作" },
      },
      { type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://pic.jpg" }, spoiler: true, description: "画像説明" }] },
      { type: ComponentType.File, file: { url: "attachment://report.pdf" }, spoiler: true },
      { type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, style: ButtonStyle.Link, url: "https://example.com/", label: "元のボタン" }] },
    ],
  }];
  const source = makeMessage({ components, attachments: [
    { url: "https://cdn.example.com/pic.jpg", name: "pic.jpg", contentType: "image/jpeg" },
    { url: "https://cdn.example.com/report.pdf", name: "report.pdf", contentType: "application/pdf" },
  ] });
  const before = JSON.stringify(components);
  const payload = buildMessageLinkExpansionPayload(source, "general");
  const json = JSON.stringify(payload);
  for (const text of ["V2本文", "サムネイルの説明", "ボタン横の本文", "https://cdn.example.com/thumb.png", "https://cdn.example.com/pic.jpg", "https://cdn.example.com/report.pdf", "画像説明"]) {
    assert.ok(json.includes(text), text);
  }
  for (const text of ["(本文なし)", "custom_id", "元のボタン", "attachment://", '"id":', "accent_color"]) {
    assert.ok(!json.includes(text), text);
  }
  assert.ok(json.includes('"spoiler":true'));
  assert.ok(json.includes("||<https://cdn.example.com/report.pdf>||"));
  assert.equal(JSON.stringify(components), before, "source components must not be mutated");
});

function galleryItems(components: readonly APIMessageComponent[]) {
  return components.flatMap((component): APIMediaGalleryItem[] => {
    if (component.type === ComponentType.MediaGallery) return component.items;
    return component.type === ComponentType.Container ? galleryItems(component.components) : [];
  });
}

void test("quotes attached photos and videos in order, keeping spoilers and leaving other files out", () => {
  for (const components of [[], [{
    type: ComponentType.ActionRow as const,
    components: [{ type: ComponentType.Button as const, style: ButtonStyle.Link as const, url: "https://example.com/", label: "開く" }],
  }]]) {
    const payload = buildMessageLinkExpansionPayload(makeMessage({
      components,
      attachments: [
        { url: "https://cdn.example.com/photo.jpg", name: "photo.jpg", contentType: "image/jpeg", description: "写真の説明" },
        { url: "https://cdn.example.com/report.pdf", name: "report.pdf", contentType: "application/pdf" },
        { url: "https://cdn.example.com/icon.svg", name: "icon.svg", contentType: "image/svg+xml" },
        { url: "https://cdn.example.com/SPOILER_clip.mp4", name: "SPOILER_clip.mp4", contentType: "video/mp4", spoiler: true },
      ],
    }), "general");
    assert.deepEqual(galleryItems(payload.components).map((item) => [item.media.url, item.description, item.spoiler === true]), [
      ["https://cdn.example.com/photo.jpg", "写真の説明", false],
      ["https://cdn.example.com/SPOILER_clip.mp4", undefined, true],
    ]);
  }
});

void test("keeps spoilers on files named SPOILER_ even without the spoiler flag", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({ attachments: [
    { url: "https://cdn.example.com/SPOILER_a.png", name: "SPOILER_a.png", contentType: "image/png", spoiler: false },
  ] }), "general");
  assert.equal(galleryItems(payload.components)[0]?.spoiler, true);
});

void test("falls back to the file extension when the attachment has no content type", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({
    attachments: ["a.JPG", "b.mp4", "c.pdf", "d.svg"].map((name) => ({
      url: `https://cdn.example.com/${name}`, name, contentType: null,
    })),
  }), "general");
  assert.deepEqual(galleryItems(payload.components).map((item) => item.media.url), [
    "https://cdn.example.com/a.JPG", "https://cdn.example.com/b.mp4",
  ]);
});

void test("hides only the cards whose links are spoilered in the source message", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({
    content: "||見て [動画](https://example.com/a.mp4) と\nhttps://example.com/b.png|| https://example.com/c.mp4 ||別の話||",
    embeds: [
      { type: EmbedType.Video, url: "https://example.com/a.mp4", video: { url: "https://example.com/a.mp4" } },
      { type: EmbedType.Image, url: "https://example.com/b.png", thumbnail: { url: "https://example.com/b.png" } },
      { type: EmbedType.Video, url: "https://example.com/c.mp4", video: { url: "https://example.com/c.mp4" } },
    ],
  }), "general");
  assert.deepEqual(
    payload.components.map((component) => component.type === ComponentType.Container && component.spoiler === true),
    [false, true, true, false],
  );
});

for (const [name, content, expected] of [
  ["hides it when its spoilered link was rewritten", "||https://youtu.be/abc|| https://example.com/open", [true, false]],
  ["leaves it visible when every spoilered link has its own card", "https://youtu.be/abc ||https://example.com/open||", [false, true]],
  ["leaves it visible without spoilered links", "https://youtu.be/abc https://example.com/open ||文章||", [false, false]],
] as const) {
  void test(`a card whose link is not in the text: ${name}`, () => {
    const payload = buildMessageLinkExpansionPayload(makeMessage({ content, embeds: [
      { type: EmbedType.Video, title: "動画", url: "https://www.youtube.com/watch?v=abc" },
      { type: EmbedType.Link, title: "記事", url: "https://example.com/open" },
    ] }), "general");
    assert.deepEqual(
      payload.components.slice(1).map((component) => component.type === ComponentType.Container && component.spoiler === true),
      expected,
    );
  });
}

void test("uses the thumbnail rather than the video for link cards, but still plays GIFs and cards without an image", () => {
  const video = { url: "https://video.example.com/a.mp4" };
  const thumbnail = { url: "https://example.com/t.jpg" };
  const build = (embed: APIEmbed) => buildMessageLinkExpansionPayload(makeMessage({ embeds: [embed] }), "general");
  for (const text of [{ title: "投稿" }, { description: "投稿" }]) {
    const card = build({ type: EmbedType.Rich, ...text, thumbnail, video });
    assert.ok(JSON.stringify(card).includes(thumbnail.url));
    assert.deepEqual(galleryItems(card.components), []);
  }
  for (const embed of [{ type: EmbedType.GIFV, title: "GIF", thumbnail, video }, { type: EmbedType.Video, title: "動画", video }]) {
    assert.deepEqual(galleryItems(build(embed).components).map((item) => item.media.url), [video.url]);
  }
});

void test("leaves out thread thumbnails that the source message does not show", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({ attachments: [
    { url: "https://cdn.example.com/t.jpg", name: "t.jpg", contentType: "image/jpeg", flags: AttachmentFlags.IsThumbnail },
    { url: "https://cdn.example.com/p.jpg", name: "p.jpg", contentType: "image/jpeg" },
  ] }), "general");
  assert.deepEqual(galleryItems(payload.components).map((item) => item.media.url), ["https://cdn.example.com/p.jpg"]);
});

void test("keeps the thumbnail when the video cannot be shown because it is not https", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({ embeds: [{
    type: EmbedType.Video, title: "動画", thumbnail: { url: "https://example.com/t.jpg" }, video: { url: "http://example.com/a.mp4" },
  }] }), "general");
  assert.ok(JSON.stringify(payload).includes("https://example.com/t.jpg"));
});

void test("reads the quoted message again instead of reusing cached attachment URLs", async () => {
  const fixture = handlerFixture();
  await fixture.handler.onMessage(fixture.message);
  assert.deepEqual(fixture.messageFetchArgs, [{ message: "400", force: true }]);
});

void test("does not repeat attachments already shown by V2 components", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({
    components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://pic.jpg" } }] }],
    attachments: [{ url: "https://cdn.example.com/pic.jpg", name: "pic.jpg", contentType: "image/jpeg" }],
  }), "general");
  assert.equal(galleryItems(payload.components).length, 1);
});

void test("quotes photos and videos that the source message shows from direct links", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({
    content: "リンク",
    embeds: [
      { type: EmbedType.Video, url: "https://example.com/a.mp4", video: { url: "https://example.com/a.mp4" } },
      { type: EmbedType.GIFV, thumbnail: { url: "https://example.com/b.png" }, video: { url: "https://example.com/b.mp4?x=1" } },
      { type: EmbedType.Image, url: "https://example.com/c.png", thumbnail: { url: "https://example.com/c.png" } },
      { type: EmbedType.Video, title: "YouTube", thumbnail: { url: "https://example.com/yt.jpg" }, video: { url: "https://www.youtube.com/embed/abc" } },
    ],
  }), "general");
  assert.deepEqual(galleryItems(payload.components).map((item) => item.media.url), [
    "https://example.com/a.mp4", "https://example.com/b.mp4?x=1", "https://example.com/c.png",
  ]);
  const json = JSON.stringify(payload);
  assert.ok(json.includes("https://example.com/yt.jpg"), "keep the thumbnail when the video is a player page");
  assert.ok(!json.includes("youtube.com/embed"));
});

function componentStats(components: readonly APIMessageComponent[]): { count: number; text: number } {
  let count = 0;
  let text = 0;
  for (const component of components) {
    count++;
    if (component.type === ComponentType.TextDisplay) text += component.content.length;
    if (component.type === ComponentType.Container || component.type === ComponentType.Section) {
      const child = componentStats(component.components);
      count += child.count + (component.type === ComponentType.Section ? 1 : 0);
      text += child.text;
    }
  }
  return { count, text };
}

void test("keeps long quotes within Discord's text limit", () => {
  const source = makeMessage({ components: [{ type: ComponentType.TextDisplay, content: "長".repeat(4000) }] });
  const payload = buildMessageLinkExpansionPayload(source, "general");
  const stats = componentStats(payload.components);
  assert.ok(stats.count <= 40, `component count: ${stats.count}`);
  assert.ok(stats.text <= 4000, `text length: ${stats.text}`);
  assert.equal(stats.text, 4000, "retain the quote up to the budget");
  assert.ok(JSON.stringify(payload).includes(source.url), "retain a link to the complete original");
});

const spoilerOf = (length: number) => `||${"長".repeat(length)}||`;

for (const [name, source] of [
  ["the message text", makeMessage({ content: spoilerOf(4200) })],
  ["an embed description", makeMessage({ embeds: [{ description: spoilerOf(4090) }] })],
  ["V2 text", makeMessage({ components: [{ type: ComponentType.TextDisplay, content: spoilerOf(3990) }] })],
  ["a forwarded message", makeMessage({ forwarded: makeMessage({ content: spoilerOf(4200) }) })],
] as const) {
  void test(`closes a long spoiler in ${name} within Discord's text limit`, () => {
    const payload = buildMessageLinkExpansionPayload(source, "general");
    assert.equal(JSON.stringify(payload).split("||").length - 1, 2);
    assert.ok(componentStats(payload.components).text <= 4000);
  });
}

void test("quotes the text, photos, videos and embeds of a forwarded message, keeping spoilers", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({ forwarded: makeMessage({
    content: "転送元の本文 ||https://example.com/secret||",
    embeds: [{ type: EmbedType.Link, title: "隠す記事", url: "https://example.com/secret" }],
    attachments: [
      { url: "https://cdn.example.com/photo.jpg", name: "photo.jpg", contentType: "image/jpeg" },
      { url: "https://cdn.example.com/SPOILER_clip.mp4", name: "SPOILER_clip.mp4", contentType: "video/mp4", spoiler: true },
    ],
  }) }), "general");
  const [header, embedCard] = payload.components;
  const headerJson = JSON.stringify(header);
  assert.ok(headerJson.includes("転送されたメッセージ\\n転送元の本文 ||https://example.com/secret||"));
  assert.ok(headerJson.includes("https://discord.com/channels/100/200/400"), "link to the forwarding message");
  assert.deepEqual(galleryItems(payload.components).map((item) => [item.media.url, item.spoiler === true]), [
    ["https://cdn.example.com/photo.jpg", false],
    ["https://cdn.example.com/SPOILER_clip.mp4", true],
  ]);
  assert.ok(embedCard?.type === ComponentType.Container && embedCard.spoiler);
  assert.ok(JSON.stringify(embedCard).includes("隠す記事"));
});

void test("resolves V2 media of a forwarded message from the forwarded attachments", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({ forwarded: makeMessage({
    components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://pic.jpg" }, spoiler: true }] }],
    attachments: [{ url: "https://cdn.example.com/pic.jpg", name: "pic.jpg", contentType: "image/jpeg" }],
  }) }), "general");
  assert.deepEqual(galleryItems(payload.components).map((item) => [item.media.url, item.spoiler]), [
    ["https://cdn.example.com/pic.jpg", true],
  ]);
});

void test("counts nested containers and thumbnail accessories against the component limit", () => {
  const source = makeMessage({ components: Array.from({ length: 8 }, () => ({
    type: ComponentType.Container,
    components: [{
      type: ComponentType.Section,
      components: [
        { type: ComponentType.TextDisplay, content: "本文" },
        { type: ComponentType.TextDisplay, content: "続き" },
      ],
      accessory: { type: ComponentType.Thumbnail, media: { url: "https://cdn.example.com/thumb.png" } },
    }],
  })) });
  const payload = buildMessageLinkExpansionPayload(source, "general");
  assert.equal(componentStats(payload.components).count, 40);
});

void test("does not send unresolved attachment references", () => {
  const payload = buildMessageLinkExpansionPayload(makeMessage({ components: [
    { type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://missing.jpg" } }] },
    { type: ComponentType.File, file: { url: "attachment://missing.pdf" } },
  ] }), "general");
  assert.ok(!JSON.stringify(payload).includes("attachment://"));
});
