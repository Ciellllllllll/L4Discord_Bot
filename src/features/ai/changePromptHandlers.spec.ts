import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MessageFlags } from "discord.js";
import { createInMemoryAiUserPromptDb } from "../../test/inMemoryAiUserPromptDb.js";
import { handleChangePromptModalSubmit } from "./changePromptHandlers.js";
import { UserPromptStore } from "./userPromptStore.js";
import {
  CHANGE_PROMPT_FILE_ID,
  CHANGE_PROMPT_MODAL_ID,
  CHANGE_PROMPT_TEXT_ID,
} from "./changePromptIds.js";

type TestAttachment = { name: string; size: number; url: string };

function makeInteraction(options: { text?: string; attachment?: TestAttachment | null } = {}) {
  const calls = {
    reply: [] as unknown[],
    deferReply: [] as unknown[],
    editReply: [] as unknown[],
  };
  const state = { deferred: false, replied: false };
  const uploaded = new Map<string, TestAttachment>();
  if (options.attachment) {
    uploaded.set("file", options.attachment);
  }
  const interaction = {
    customId: CHANGE_PROMPT_MODAL_ID,
    guildId: "guild",
    inGuild: () => true,
    user: { id: "12345", username: "tester" },
    fields: {
      getTextInputValue: (customId: string) => {
        if (customId !== CHANGE_PROMPT_TEXT_ID) {
          throw new Error(`unexpected text field: ${customId}`);
        }
        return options.text ?? "";
      },
      getUploadedFiles: (customId: string) => {
        if (customId !== CHANGE_PROMPT_FILE_ID) {
          throw new Error(`unexpected file field: ${customId}`);
        }
        return uploaded;
      },
    },
    get deferred() {
      return state.deferred;
    },
    get replied() {
      return state.replied;
    },
    reply: async (payload: unknown) => {
      state.replied = true;
      calls.reply.push(payload);
    },
    deferReply: async (payload: unknown) => {
      state.deferred = true;
      calls.deferReply.push(payload);
    },
    editReply: async (payload: unknown) => {
      calls.editReply.push(payload);
    },
  };
  return { interaction, calls };
}

function makeCtx(root: string, db = createInMemoryAiUserPromptDb().db) {
  return {
    config: {
      GUILD_ID: "guild",
      USER_PROMPT_DIR: root,
      PROMPT_FILE_PATH: join(root, "base.txt"),
    },
    db,
    log: { warn: () => undefined, info: () => undefined, error: () => undefined },
    aiHistoryDb: {},
  } as never;
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  const root = mkdtempSync(join(tmpdir(), "l4-change-prompt-"));
  try {
    await run(root);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

void test("handleChangePromptModalSubmit defers before a slow attachment download", async () => {
  await withTempRoot(async (root) => {
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    globalThis.fetch = (async () => {
      markFetchStarted();
      await fetchGate;
      return new Response("prompt body", { status: 200 });
    }) as typeof fetch;
    const { interaction, calls } = makeInteraction({
      attachment: { name: "notes.txt", size: 11, url: "https://example.test/notes.txt" },
    });
    const memory = createInMemoryAiUserPromptDb();
    const ctx = makeCtx(root, memory.db);

    const pending = handleChangePromptModalSubmit(interaction as never, ctx);
    await fetchStarted;
    assert.equal(calls.deferReply.length, 1);
    assert.equal((calls.deferReply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
    assert.equal(calls.reply.length, 0);
    assert.equal(calls.editReply.length, 0);

    releaseFetch();
    assert.equal(await pending, true);
    assert.equal(calls.reply.length, 0);
    assert.equal(calls.editReply.length, 1);
    assert.match((calls.editReply[0] as { content: string }).content, /自分用プロンプトを更新しました/);
    const store = new UserPromptStore({ db: memory.db, basePromptPath: join(root, "base.txt") });
    assert.equal(await store.load("12345"), "prompt body");
  });
});

void test("handleChangePromptModalSubmit uses editReply for attachment errors after defer", async () => {
  await withTempRoot(async (root) => {
    globalThis.fetch = (async () => new Response("upstream error", { status: 500 })) as typeof fetch;
    const failed = makeInteraction({
      attachment: { name: "notes.txt", size: 11, url: "https://example.test/notes.txt" },
    });
    assert.equal(await handleChangePromptModalSubmit(failed.interaction as never, makeCtx(root)), true);
    assert.equal(failed.calls.deferReply.length, 1);
    assert.equal(failed.calls.reply.length, 0);
    assert.equal(failed.calls.editReply.length, 1);
    assert.match((failed.calls.editReply[0] as { content: string }).content, /ファイルの取得に失敗/);

    globalThis.fetch = (async () => new Response("  \n", { status: 200 })) as typeof fetch;
    const empty = makeInteraction({
      attachment: { name: "empty.md", size: 3, url: "https://example.test/empty.md" },
    });
    assert.equal(await handleChangePromptModalSubmit(empty.interaction as never, makeCtx(root)), true);
    assert.equal(empty.calls.deferReply.length, 1);
    assert.equal(empty.calls.reply.length, 0);
    assert.equal(empty.calls.editReply.length, 1);
    assert.match((empty.calls.editReply[0] as { content: string }).content, /中身のある/);
  });
});

void test("handleChangePromptModalSubmit replies immediately with ephemeral validation errors", async () => {
  await withTempRoot(async (root) => {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      throw new Error("must not download invalid input");
    }) as typeof fetch;

    const invalidExtension = makeInteraction({
      attachment: { name: "book.pdf", size: 11, url: "https://example.test/book.pdf" },
    });
    assert.equal(await handleChangePromptModalSubmit(invalidExtension.interaction as never, makeCtx(root)), true);
    assert.equal(fetchCount, 0);
    assert.equal(invalidExtension.calls.deferReply.length, 0);
    assert.equal(invalidExtension.calls.editReply.length, 0);
    assert.equal(invalidExtension.calls.reply.length, 1);
    assert.equal((invalidExtension.calls.reply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
    assert.match((invalidExtension.calls.reply[0] as { content: string }).content, /拡張子が \.txt または \.md/);

    const missingInput = makeInteraction();
    assert.equal(await handleChangePromptModalSubmit(missingInput.interaction as never, makeCtx(root)), true);
    assert.equal(missingInput.calls.deferReply.length, 0);
    assert.equal(missingInput.calls.editReply.length, 0);
    assert.equal(missingInput.calls.reply.length, 1);
    assert.equal((missingInput.calls.reply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
    assert.match((missingInput.calls.reply[0] as { content: string }).content, /テキスト欄に入力するか/);
  });
});

void test("handleChangePromptModalSubmit defers text-only input before saving", async () => {
  await withTempRoot(async (root) => {
    globalThis.fetch = (async () => {
      throw new Error("must not download for text-only input");
    }) as typeof fetch;
    const { interaction, calls } = makeInteraction({ text: "my prompt" });
    assert.equal(await handleChangePromptModalSubmit(interaction as never, makeCtx(root)), true);
    assert.equal(calls.deferReply.length, 1);
    assert.equal((calls.deferReply[0] as { flags: unknown }).flags, MessageFlags.Ephemeral);
    assert.equal(calls.reply.length, 0);
    assert.equal(calls.editReply.length, 1);
    assert.match((calls.editReply[0] as { content: string }).content, /自分用プロンプトを更新しました/);
  });
});
