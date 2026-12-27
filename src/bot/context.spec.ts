import assert from "node:assert/strict";
import { test } from "node:test";
import type { PreviewDocument } from "../features/linkPreviews/shared/previewDocument.js";
import { botLinkAppealToDetecterIncident } from "./appealDetecterWiring.js";
import { botCancelPendingModmailReplies } from "./appealModmailWiring.js";
import { createYouTubeWatcherPreviewTranslator } from "./youtubeWatcherTranslationWiring.js";

test("bot layer cancels the pending modmail replies of the resolved appeal", async () => {
  const replies = [
    { id: "reply-1", appeal_id: "appeal-1", status: "Pending", guild_id: "guild-1" },
    { id: "reply-2", appeal_id: "appeal-2", status: "Pending", guild_id: "guild-1" },
  ];
  const filtered = (conditions: Array<[string, unknown]>) =>
    replies.filter((reply) => conditions.every(([column, value]) => reply[column as keyof typeof reply] === value));
  const ticketDb = {
    selectFrom: () => {
      const conditions: Array<[string, unknown]> = [];
      const query = {
        selectAll: () => query,
        where: (column: string, _operator: string, value: unknown) => { conditions.push([column, value]); return query; },
        execute: async () => filtered(conditions).map((reply) => ({ ...reply })),
      };
      return query;
    },
    updateTable: () => {
      const conditions: Array<[string, unknown]> = [];
      let patch = {};
      const query = {
        set: (next: object) => { patch = next; return query; },
        where: (column: string, _operator: string, value: unknown) => { conditions.push([column, value]); return query; },
        executeTakeFirst: async () => {
          const matched = filtered(conditions);
          for (const reply of matched) Object.assign(reply, patch);
          return { numUpdatedRows: BigInt(matched.length) };
        },
      };
      return query;
    },
    insertInto: () => ({ values: () => ({ execute: async () => undefined }) }),
  };
  const client = { guilds: { fetch: async () => null } };

  await botCancelPendingModmailReplies({ ticketDb, client, log: { warn: () => undefined } } as never, "appeal-1");

  assert.equal(replies[0]?.status, "CancelledByTicketClose");
  assert.equal((replies[0] as { cancel_reason?: string }).cancel_reason, "appeal_resolved");
  assert.equal(replies[1]?.status, "Pending");
});

test("bot layer links an appeal to the detecter incident it was made for", async () => {
  const updates: unknown[] = [];
  const db = {
    updateTable: (table: string) => ({
      set: (patch: unknown) => ({
        where: (...condition: unknown[]) => ({
          execute: async () => { updates.push({ table, patch, condition }); },
        }),
      }),
    }),
  };
  await botLinkAppealToDetecterIncident({ db } as never, "incident-1", "appeal-1");
  assert.deepEqual(updates, [{
    table: "detecter_incidents",
    patch: { appeal_ticket_id: "appeal-1" },
    condition: ["id", "=", "incident-1"],
  }]);
});

test("bot layer wires YouTube watcher preview translation to aiRouter with guild fallback", async () => {
  const calls: Array<{ guildId: string; task: string }> = [];
  const document: PreviewDocument = {
    version: 1,
    source: "youtube",
    url: "https://www.youtube.com/watch?v=video-1",
    openLabel: "YouTube",
    blocks: [{
      type: "text",
      id: "title",
      lines: [{ parts: [{ text: "English title", translationKey: "title" }] }],
    }],
  };
  const translator = createYouTubeWatcherPreviewTranslator({
    config: {
      GUILD_ID: "guild-default",
      DEEPSEEK_API_KEY: "test-key",
      AI_REQUEST_TIMEOUT_MS: 5_000,
    },
    log: { warn: () => undefined, info: () => undefined },
    aiRouter: {
      chat: async (guildId: string, task: string) => {
        calls.push({ guildId, task });
        return {
          model: "test-model",
          content: JSON.stringify({
            translations: {
              title: {
                shouldTranslate: true,
                sourceLanguage: "en",
                confidence: 0.99,
                translatedText: "日本語タイトル",
              },
            },
          }),
        };
      },
    },
  } as unknown as Parameters<typeof createYouTubeWatcherPreviewTranslator>[0]);

  const withExplicitGuild = await translator(document, "guild-explicit");
  const withFallbackGuild = await translator(document);

  assert.deepEqual(calls, [
    { guildId: "guild-explicit", task: "preview_translation" },
    { guildId: "guild-default", task: "preview_translation" },
  ]);
  assert.equal(withExplicitGuild.model, "test-model");
  assert.equal(withExplicitGuild.translations.title?.translatedText, "日本語タイトル");
  assert.equal(withFallbackGuild.translations.title?.translatedText, "日本語タイトル");
});

test("bot layer YouTube watcher preview translator returns empty translations on error", async () => {
  const warnings: string[] = [];
  const document: PreviewDocument = {
    version: 1,
    source: "youtube",
    url: "https://www.youtube.com/watch?v=video-1",
    openLabel: "YouTube",
    blocks: [{
      type: "text",
      id: "title",
      lines: [{ parts: [{ text: "English title", translationKey: "title" }] }],
    }],
  };
  const translator = createYouTubeWatcherPreviewTranslator({
    config: {
      GUILD_ID: "guild-default",
      DEEPSEEK_API_KEY: "test-key",
      AI_REQUEST_TIMEOUT_MS: 5_000,
    },
    log: {
      warn: (_obj: unknown, message?: string) => {
        warnings.push(message ?? "");
      },
      info: () => undefined,
    },
    aiRouter: {
      chat: async () => {
        throw new Error("router failed");
      },
    },
  } as unknown as Parameters<typeof createYouTubeWatcherPreviewTranslator>[0]);

  const result = await translator(document, "guild-1");

  assert.deepEqual(result, { translations: {} });
  assert.equal(warnings.includes("preview translation skipped"), true);
});
