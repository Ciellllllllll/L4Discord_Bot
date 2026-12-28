import assert from "node:assert/strict";
import { test } from "node:test";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import { PREVIEW_YOUTUBE_MEDIA_REFRESH_ID } from "../features/linkPreviews/youtube/youtubeMediaRefresh.js";
import {
  VC_GENRE_SELECT_ID,
  VC_NAME_MODAL_PREFIX,
  VC_OPEN_MODAL_ID,
} from "../features/vc/vcCreatorUi.js";
import {
  routeButton,
  routeChannelSelectMenu,
  routeModal,
  routeStringSelectMenu,
} from "./handleComponents.js";

type RouteKind = "button" | "modal" | "stringSelect" | "channelSelect";

type WarnCall = {
  fields: Record<string, unknown>;
  message: string;
};

type ReplyCall = {
  method: string;
  payload?: unknown;
  modal?: unknown;
};

const UNHANDLED_INTERACTION_MESSAGE =
  "この操作は現在使えません。古いメッセージの場合は、もう一度コマンドを実行してください。";

const routeByKind: Record<RouteKind, (interaction: never, ctx: never) => Promise<void>> = {
  button: routeButton,
  modal: routeModal,
  stringSelect: routeStringSelectMenu,
  channelSelect: routeChannelSelectMenu,
};

type HandledCase = {
  customId: string;
  overrides?: Record<string, unknown>;
};

const handledCaseByKind: Record<RouteKind, HandledCase> = {
  button: { customId: VC_OPEN_MODAL_ID },
  modal: { customId: `${VC_NAME_MODAL_PREFIX}雑談` },
  stringSelect: { customId: VC_GENRE_SELECT_ID, overrides: { values: [] } },
  channelSelect: { customId: "rem_create_channel:notice" },
};

function createTestContext(warns: WarnCall[]) {
  return {
    config: { GUILD_ID: "guild-1" },
    client: { user: { id: "bot-1" } },
    log: {
      debug() {},
      info() {},
      warn(fields: Record<string, unknown>, message: string) {
        warns.push({ fields, message });
      },
      error() {},
    },
    db: {},
  };
}

function createTestInteraction(
  customId: string,
  kind: RouteKind,
  overrides: Record<string, unknown> = {},
) {
  const calls: ReplyCall[] = [];
  const interaction: Record<string, unknown> = {
    id: "interaction-1",
    customId,
    user: { id: "user-1" },
    guildId: null,
    channelId: null,
    guild: null,
    values: [],
    replied: false,
    deferred: false,
    isButton: () => kind === "button",
    isModalSubmit: () => kind === "modal",
    isStringSelectMenu: () => kind === "stringSelect",
    isChannelSelectMenu: () => kind === "channelSelect",
    async reply(payload: unknown) {
      interaction.replied = true;
      calls.push({ method: "reply", payload });
    },
    async deferReply(payload: unknown) {
      interaction.deferred = true;
      calls.push({ method: "deferReply", payload });
    },
    async editReply(payload: unknown) {
      calls.push({ method: "editReply", payload });
    },
    async followUp(payload: unknown) {
      calls.push({ method: "followUp", payload });
    },
    async deferUpdate() {
      interaction.deferred = true;
      calls.push({ method: "deferUpdate" });
    },
    async update(payload: unknown) {
      interaction.replied = true;
      calls.push({ method: "update", payload });
    },
    async showModal(modal: unknown) {
      calls.push({ method: "showModal", modal });
    },
    ...overrides,
  };
  return { interaction, calls };
}

for (const kind of Object.keys(routeByKind) as RouteKind[]) {
  test(`unhandled ${kind} interaction gets an ephemeral reply and prefix warning`, async () => {
    const warns: WarnCall[] = [];
    const { interaction, calls } = createTestInteraction("unhandledPrefix:detail:1", kind);

    await routeByKind[kind](interaction as never, createTestContext(warns) as never);

    assert.deepEqual(calls, [{
      method: "reply",
      payload: { content: UNHANDLED_INTERACTION_MESSAGE, flags: MessageFlags.Ephemeral },
    }]);
    assert.equal(warns.length, 1);
    assert.deepEqual(warns[0]?.fields, {
      customIdPrefix: "unhandledPrefix",
      userId: "user-1",
      interactionId: "interaction-1",
    });
  });

  for (const state of ["replied", "deferred"] as const) {
    test(`unhandled ${kind} interaction already ${state} is not replied to again`, async () => {
      const warns: WarnCall[] = [];
      const { interaction, calls } = createTestInteraction(
        "unhandledPrefix:detail:1",
        kind,
        { [state]: true },
      );

      await routeByKind[kind](interaction as never, createTestContext(warns) as never);

      assert.deepEqual(calls, []);
      assert.equal(warns.length, 1);
    });
  }

  test(`handled ${kind} interaction does not receive the unhandled reply`, async () => {
    const warns: WarnCall[] = [];
    const handled = handledCaseByKind[kind];
    const { interaction, calls } = createTestInteraction(handled.customId, kind, handled.overrides);

    await routeByKind[kind](interaction as never, createTestContext(warns) as never);

    assert.equal(warns.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "reply");
    assert.notDeepEqual(calls[0]?.payload, {
      content: UNHANDLED_INTERACTION_MESSAGE,
      flags: MessageFlags.Ephemeral,
    });
  });
}

test("unhandled warning keeps a customId without a separator as its prefix", async () => {
  const warns: WarnCall[] = [];
  const { interaction } = createTestInteraction("unknownButton", "button");

  await routeButton(interaction as never, createTestContext(warns) as never);

  assert.equal(warns[0]?.fields.customIdPrefix, "unknownButton");
});

test("button routing gives a legacy id backed by common v1 state to the common handler first", async () => {
  const now = new Date();
  const row = {
    message_id: "message-1",
    guild_id: "guild-1",
    channel_id: "channel-1",
    source_kind: "youtube",
    source_url: "https://www.youtube.com/watch?v=abcdefghijk",
    document: {
      version: 1,
      source: "youtube",
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      openLabel: "YouTubeで開く",
      blocks: [{ type: "text", id: "summary", lines: [{ parts: [{ text: "Hello", translationKey: "title" }] }] }],
    },
    translations: {
      version: 1,
      source: "youtube",
      model: "test-model",
      translations: {
        title: { shouldTranslate: true, sourceLanguage: "en", confidence: 0.9, translatedText: "こんにちは" },
      },
    },
    expires_at: new Date(now.getTime() + 60_000),
    created_at: now,
    updated_at: now,
  };
  const db = {
    selectFrom(table: string) {
      assert.equal(table, "preview_translation_states");
      const query = {
        selectAll: () => query,
        where: () => query,
        executeTakeFirst: async () => row,
      };
      return query;
    },
  };
  const calls: string[] = [];
  const interaction = {
    customId: "vxpreview:show-original",
    guildId: "guild-1",
    channelId: "channel-1",
    deferred: false,
    replied: false,
    message: {
      id: "message-1",
      author: { id: "bot-1" },
      components: [{
        toJSON: () => ({
          type: ComponentType.Container,
          components: [
            { type: ComponentType.TextDisplay, id: 2_140_000_000, content: "こんにちは" },
            {
              type: ComponentType.ActionRow,
              components: [
                { type: ComponentType.Button, style: ButtonStyle.Link, label: "YouTubeで開く", url: row.source_url },
                { type: ComponentType.Button, style: ButtonStyle.Secondary, label: "原文を表示", custom_id: "vxpreview:show-original" },
              ],
            },
          ],
        }),
      }],
      async fetch() { return this; },
    },
    async deferUpdate() { interaction.deferred = true; calls.push("defer"); },
    async editReply(payload: { components: { components: { content: string }[] }[] }) {
      calls.push(`edit:${payload.components[0].components[0].content}`);
    },
    async followUp() { calls.push("followUp"); },
    async reply() { calls.push("reply"); },
  };
  await routeButton(interaction as never, {
    config: { GUILD_ID: "guild-1" },
    client: { user: { id: "bot-1" } },
    db,
    log: { warn() {} },
  } as never);
  assert.deepEqual(calls, ["defer", "edit:Hello"]);
});

test("button routing falls through from common legacy v0 state to the old X handler without double acknowledgement", async () => {
  const now = new Date();
  const db = {
    insertInto(table: string) {
      assert.equal(table, "preview_translation_states");
      const query = {
        values: () => query,
        onConflict: () => query,
        execute: async () => undefined,
      };
      return query;
    },
    selectFrom(table: string) {
      const query = {
        selectAll: () => query,
        where: () => query,
        executeTakeFirst: async () => table === "preview_translation_states"
          ? {
            message_id: "message-x",
            guild_id: "guild-1",
            channel_id: "channel-1",
            source_kind: "x",
            source_url: "https://x.com/user/status/123",
            document: { version: 0, source: "x", legacyTweet: { id: "123" } },
            translations: { version: 0, source: "x", legacyTranslations: {} },
            expires_at: new Date(now.getTime() + 60_000),
            created_at: now,
            updated_at: now,
          }
          : {
            message_id: "message-x",
            guild_id: "guild-1",
            channel_id: "channel-1",
            tweet_url: "https://x.com/user/status/123",
            tweet: {
              id: "123",
              url: "https://x.com/user/status/123",
              text: "Hello",
              author: { screenName: "user" },
              sensitive: false,
              media: [],
            },
            translations: {
              model: "legacy-model",
              main: {
                shouldTranslate: true,
                sourceLanguage: "en",
                confidence: 1,
                translatedText: "こんにちは",
              },
            },
            expires_at: new Date(now.getTime() + 60_000),
            created_at: now,
            updated_at: now,
          },
      };
      return query;
    },
  };
  const calls: string[] = [];
  const interaction = {
    customId: "vxpreview:show-original",
    guildId: "guild-1",
    channelId: "channel-1",
    message: {
      id: "message-x",
      author: { id: "bot-1" },
      components: [],
    },
    async deferUpdate() { calls.push("defer"); },
    async editReply() { calls.push("edit"); },
    async followUp() { calls.push("followUp"); },
  };
  await routeButton(interaction as never, {
    config: { GUILD_ID: "guild-1" },
    client: { user: { id: "bot-1" } },
    db,
    log: { warn() {} },
  } as never);
  assert.deepEqual(calls, ["defer", "edit"]);
});

test("button routing gives YouTube media refresh to its handler immediately after common preview buttons", async () => {
  const calls: string[] = [];
  const message = {
    id: "message-youtube",
    author: { id: "bot-1" },
    components: [{
      toJSON: () => ({
        type: ComponentType.Container,
        components: [{
          type: ComponentType.ActionRow,
          components: [{
            type: ComponentType.Button,
            style: ButtonStyle.Secondary,
            label: "動画を再取得",
            custom_id: PREVIEW_YOUTUBE_MEDIA_REFRESH_ID,
          }],
        }],
      }),
    }],
    async fetch() { calls.push("fetch"); return message; },
  };
  const interaction = {
    customId: PREVIEW_YOUTUBE_MEDIA_REFRESH_ID,
    guildId: "guild-1",
    channelId: "channel-1",
    deferred: false,
    replied: false,
    message,
    async deferUpdate() { interaction.deferred = true; calls.push("defer"); },
    async followUp() { calls.push("followUp"); },
  };
  await routeButton(interaction as never, {
    config: { GUILD_ID: "guild-1", YOUTUBE_REQUEST_TIMEOUT_MS: 1_000 },
    client: { user: { id: "bot-1" } },
    log: { warn() {} },
  } as never);
  assert.deepEqual(calls, ["defer", "fetch", "followUp"]);
});
