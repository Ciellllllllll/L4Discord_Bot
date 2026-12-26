import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageFlags } from "discord.js";
import { LinkPreviewMessageHandler } from "../linkPreviewMessageHandler.js";
import { LinkExpansionTracker } from "../shared/linkExpansionTracker.js";
import type {
  ExpansionRecord,
  ExpansionSource,
  LinkExpansionRepository,
} from "../shared/linkExpansionRepository.js";
import { buildGithubReplyPayloads } from "../github/githubLinkExpansion.js";
import { buildWebReplyPayloads, type WebPreviewBuildResult } from "./webLinkExpansion.js";
import type { WebFetchResult } from "./webPageFetcher.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i += 1) {
    await Promise.resolve();
  }
  assert.equal(condition(), true);
}

function page(url: string, title: string): WebFetchResult {
  const body = Buffer.from(`<title>${title}</title>`);
  return {
    status: "ok",
    response: { status: 200, finalUrl: url, contentType: "text/html", body },
  };
}

function createCtx(): unknown {
  return {
    config: { GUILD_ID: "guild-1", YOUTUBE_PREVIEW_ENABLED: true, YOUTUBE_DATA_API_KEY: "", YOUTUBE_REQUEST_TIMEOUT_MS: 10 },
    db: {
      selectFrom: () => ({
        selectAll: () => ({ where: () => ({ executeTakeFirst: async () => ({ guild_id: "guild-1", data: "{}" }) }) }),
      }),
    },
    log: { error() {}, warn() {} },
  };
}

function message(content: string) {
  const calls = { suppressed: 0, replies: [] as Array<{ key: string; payload: unknown }> };
  return {
    calls,
    value: {
      id: "message-1",
      author: { bot: false, id: "user-1" },
      guild: { id: "guild-1", premiumTier: 0 },
      guildId: "guild-1",
      channelId: "channel-1",
      content,
      embeds: [],
      suppressEmbeds: async () => { calls.suppressed += 1; },
    },
  };
}

function success(url: string): WebPreviewBuildResult {
  return {
    target: { url },
    status: "success",
    payload: { embeds: [], flags: MessageFlags.IsComponentsV2, components: [], allowedMentions: { parse: [], repliedUser: false } },
  };
}

void test("suppresses the embed and sends a card when a generic https page was loaded", async () => {
  const { value, calls } = message("これ https://news.example/post <https://quiet.example/>");
  const requested: string[] = [];
  const handler = new LinkPreviewMessageHandler(createCtx() as never, {
    replyExpansion: async (_message, key, payload) => { calls.replies.push({ key, payload }); return { id: "reply-1" } as never; },
    buildWebReplyPayloads: async (targets) => {
      requested.push(...targets.map((target) => target.url));
      return targets.map((target) => success(target.url));
    },
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  });
  assert.equal(handler.hasLinks(value as never), true);
  await handler.onMessage(value as never);
  assert.deepEqual(requested, ["https://news.example/post"]);
  assert.equal(calls.suppressed, 1);
  assert.deepEqual(calls.replies.map((reply) => reply.key), ["web:0"]);
});

void test("keeps Discord's own embed when the page could not be loaded", async () => {
  const { value, calls } = message("https://down.example/");
  await new LinkPreviewMessageHandler(createCtx() as never, {
    replyExpansion: async (_message, key, payload) => { calls.replies.push({ key, payload }); return { id: "reply-1" } as never; },
    buildWebReplyPayloads: async (targets) => targets.map((target) => ({ target, status: "error", reason: "timeout" })),
    lateEmbedWatcher: null,
  }).onMessage(value as never);
  assert.equal(calls.suppressed, 0);
  assert.equal(calls.replies.length, 0);
});

void test("replaces the suppressed embed of a failed link with a fallback card in mixed messages", async () => {
  const { value, calls } = message("https://news.example/post https://down.example/");
  await new LinkPreviewMessageHandler(createCtx() as never, {
    replyExpansion: async (_message, key, payload) => { calls.replies.push({ key, payload }); return { id: "reply-1" } as never; },
    buildWebReplyPayloads: async (targets) => targets.map((target, index) => (
      index === 0 ? success(target.url) : { target, status: "error", reason: "timeout" }
    )),
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  }).onMessage(value as never);
  assert.equal(calls.suppressed, 1);
  assert.deepEqual(calls.replies.map((reply) => reply.key), ["web:0", "web:1"]);
  assert.match(JSON.stringify(calls.replies[1]!.payload), /ページの情報を取得できませんでした/);
});

void test("fetches only the first three generic links and lists the rest in an overflow card", async () => {
  const urls = ["https://a.example/", "https://b.example/", "https://c.example/", "https://d.example/", "https://e.example/"];
  const { value, calls } = message(urls.join(" "));
  const requested: string[] = [];
  await new LinkPreviewMessageHandler(createCtx() as never, {
    replyExpansion: async (_message, key, payload) => { calls.replies.push({ key, payload }); return { id: key } as never; },
    buildWebReplyPayloads: async (targets) => {
      requested.push(...targets.map((target) => target.url));
      return targets.map((target) => success(target.url));
    },
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  }).onMessage(value as never);
  assert.deepEqual(requested, urls.slice(0, 3));
  assert.deepEqual(calls.replies.map((reply) => reply.key), ["web:0", "web:1", "web:2", "web:overflow"]);
  assert.match(JSON.stringify(calls.replies[3]!.payload), /d\.example[\s\S]*e\.example/);
});

void test("does not treat suppressed or dedicated links as generic web links", () => {
  const handler = new LinkPreviewMessageHandler(createCtx() as never, { lateEmbedWatcher: null });
  assert.equal(handler.hasLinks(message("<https://quiet.example/>").value as never), false);
  assert.equal(handler.hasLinks(message("https://example.com/cat.gif").value as never), false);
});

void test("sends ready web cards in order and sends each card once", async () => {
  const gates = new Map<string, ReturnType<typeof deferred<WebFetchResult>>>();
  const fetcher = (url: string) => {
    const gate = deferred<WebFetchResult>();
    gates.set(url, gate);
    return gate.promise;
  };
  const initialKeys: string[] = [];
  const finalKeys: string[] = [];
  const labels: string[] = [];
  const { value } = message("https://a.example/ https://b.example/ https://c.example/");
  const run = new LinkPreviewMessageHandler(createCtx() as never, {
    replyInitial: async (_message, key, payload) => {
      initialKeys.push(key);
      labels.push(JSON.stringify(payload).match(/Page ([ABC])/)?.[1] ?? "?");
      return true;
    },
    replyExpansion: async (_message, key) => {
      finalKeys.push(key);
      return { id: key } as never;
    },
    buildWebReplyPayloads: (targets, options) => buildWebReplyPayloads(targets, {
      ...options,
      fetcher,
      translate: async () => ({ translations: {} }),
    }),
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  }).onMessage(value as never);
  await waitUntil(() => gates.size === 3);
  gates.get("https://a.example/")!.resolve(page("https://a.example/", "Page A"));
  await waitUntil(() => initialKeys.length === 1);
  assert.deepEqual(initialKeys, ["web:0"]);
  assert.deepEqual(finalKeys, []);
  gates.get("https://c.example/")!.resolve(page("https://c.example/", "Page C"));
  await waitUntil(() => gates.size === 3);
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
  assert.deepEqual(initialKeys, ["web:0"], "web:2 waits for web:1 to finish");
  gates.get("https://b.example/")!.resolve(page("https://b.example/", "Page B"));
  await waitUntil(() => finalKeys.length === 3);
  await run;
  assert.deepEqual(initialKeys, ["web:0", "web:1", "web:2"]);
  assert.deepEqual(finalKeys, ["web:0", "web:1", "web:2"]);
  assert.deepEqual(labels, ["A", "B", "C"]);
});

void test("keeps a failed web link in order and marks its final card as retryable", async () => {
  const gates = new Map<string, ReturnType<typeof deferred<WebFetchResult>>>();
  const fetcher = (url: string) => {
    const gate = deferred<WebFetchResult>();
    gates.set(url, gate);
    return gate.promise;
  };
  const initialKeys: string[] = [];
  const finalRetries: Array<[string, boolean | undefined]> = [];
  const payloads = new Map<string, string>();
  const { value } = message("https://a.example/ https://b.example/ https://c.example/");
  const run = new LinkPreviewMessageHandler(createCtx() as never, {
    replyInitial: async (_message, key, payload) => {
      initialKeys.push(key);
      payloads.set(key, JSON.stringify(payload));
      return true;
    },
    replyExpansion: async (_message, key, payload, _quoted, options) => {
      finalRetries.push([key, options?.retry]);
      payloads.set(key, JSON.stringify(payload));
      return { id: key } as never;
    },
    buildWebReplyPayloads: (targets, options) => buildWebReplyPayloads(targets, {
      ...options,
      fetcher,
      translate: async () => ({ translations: {} }),
    }),
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  }).onMessage(value as never);
  await waitUntil(() => gates.size === 3);
  gates.get("https://a.example/")!.resolve(page("https://a.example/", "Page A"));
  await waitUntil(() => initialKeys.length === 1);
  gates.get("https://b.example/")!.resolve({ status: "error", reason: "timeout" });
  await waitUntil(() => initialKeys.length === 2);
  assert.match(payloads.get("web:1") ?? "", /ページの情報を取得できませんでした/);
  gates.get("https://c.example/")!.resolve(page("https://c.example/", "Page C"));
  await waitUntil(() => finalRetries.length === 3);
  await run;
  assert.deepEqual(initialKeys, ["web:0", "web:1", "web:2"]);
  assert.deepEqual(finalRetries, [["web:0", false], ["web:1", true], ["web:2", false]]);
});

void test("sends an earlier site card before a later site link resolves", async () => {
  const gates = new Map<string, ReturnType<typeof deferred<WebFetchResult>>>();
  const fetcher = (url: string) => {
    const gate = deferred<WebFetchResult>();
    gates.set(url, gate);
    return gate.promise;
  };
  const initialKeys: string[] = [];
  const translationGate = deferred<void>();
  const translate = async () => {
    await translationGate.promise;
    return { translations: {} };
  };
  const { value } = message("https://github.com/octo/gh1 https://a.example/ https://b.example/");
  const run = new LinkPreviewMessageHandler(createCtx() as never, {
    replyInitial: async (_message, key) => {
      initialKeys.push(key);
      return true;
    },
    replyExpansion: async (_message, key) => ({ id: key }) as never,
    buildWebReplyPayloads: (targets, options) => buildWebReplyPayloads(targets, {
      ...options,
      fetcher,
      translate,
    }),
    buildGithubReplyPayloads: (targets, options) => buildGithubReplyPayloads(targets, {
      ...options,
      translate,
      client: {
        fetchPreview: async (target) => ({
          status: "ok",
          preview: {
            kind: "repository",
            canonicalUrl: target.canonicalUrl,
            owner: target.owner,
            repository: target.repository,
            title: `${target.owner}/${target.repository}`,
            description: "",
            author: { name: target.owner },
            stats: {},
          },
        }),
      },
    }),
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  }).onMessage(value as never);
  await waitUntil(() => gates.size === 2 && initialKeys.length === 1);
  assert.deepEqual(initialKeys, ["github:0"], "the web link is still pending");
  gates.get("https://a.example/")!.resolve(page("https://a.example/", "Page A"));
  await waitUntil(() => initialKeys.length === 2);
  assert.deepEqual(initialKeys, ["github:0", "web:0"]);
  gates.get("https://b.example/")!.resolve(page("https://b.example/", "Page B"));
  await waitUntil(() => initialKeys.length === 3);
  assert.deepEqual(initialKeys, ["github:0", "web:0", "web:1"]);
  translationGate.resolve();
  await run;
});

void test("keeps Discord's embeds until the first card in order can be sent", async () => {
  const githubGate = deferred<void>();
  const events: string[] = [];
  const { value } = message("https://github.com/octo/gh1 https://a.example/");
  value.suppressEmbeds = async () => {
    events.push("suppress");
  };
  let webReady = false;
  const run = new LinkPreviewMessageHandler(createCtx() as never, {
    replyInitial: async (_message, key) => {
      events.push(`initial ${key}`);
      return true;
    },
    replyExpansion: async (_message, key) => {
      events.push(`final ${key}`);
      return { id: key } as never;
    },
    buildWebReplyPayloads: async (targets) => {
      webReady = true;
      return targets.map((target) => success(target.url));
    },
    buildGithubReplyPayloads: async (targets, options) => {
      await githubGate.promise;
      return buildGithubReplyPayloads(targets, {
        ...options,
        client: { fetchPreview: async () => ({ status: "error", reason: "timeout" }) },
      });
    },
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  }).onMessage(value as never);

  // 後ろの web だけが成功しても、前の GitHub を待つ間は公式 Embed を消さない
  await waitUntil(() => webReady);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 0);

  githubGate.resolve();
  await run;
  assert.equal(events[0], "suppress");
  assert.deepEqual(
    events.filter((event) => event.startsWith("final")),
    ["final github:0", "final web:0"],
  );
});

type FakeMessage = {
  id: string;
  guildId: string | null;
  channelId: string;
  content: string;
  components: unknown[];
  createdTimestamp: number;
  flags: { has(flag: number): boolean };
};
type FakeSource = FakeMessage & {
  guild: { id: string; premiumTier: number };
  author: { bot: boolean; id: string };
  embeds: unknown[];
  attachments: Map<unknown, unknown>;
  suppressEmbeds(value: boolean): Promise<void>;
  reply(payload: unknown): Promise<FakeMessage>;
  fetch(): Promise<FakeMessage>;
};
type FakeReply = FakeMessage & {
  flags: { has(flag: number): boolean };
  edit(update: { components?: unknown[] }): Promise<FakeMessage>;
  delete(): Promise<void>;
  fetch(): Promise<FakeMessage>;
};

function trackedWebFixture(content: string, fetcher: (url: string) => Promise<WebFetchResult>) {
  const messages = new Map<string, FakeMessage>();
  const payloads: string[] = [];
  const deleted: string[] = [];
  let sequence = 0;
  // 投稿と返信を、Discord のメッセージと同じ形でメモリに置く
  const source: FakeSource = {
    id: "source-1",
    guildId: "guild-1",
    guild: { id: "guild-1", premiumTier: 0 },
    channelId: "channel-1",
    author: { bot: false, id: "user-1" },
    content,
    embeds: [],
    components: [],
    attachments: new Map(),
    createdTimestamp: Date.now(),
    flags: { has: () => false },
    suppressEmbeds: async () => undefined,
    reply: async (payload: unknown) => {
      const id = `reply-${++sequence}`;
      payloads.push(JSON.stringify(payload));
      const response: FakeReply = {
        id,
        guildId: null,
        channelId: "channel-1",
        content: "",
        components: (payload as { components?: unknown[] }).components ?? [],
        createdTimestamp: Date.now(),
        flags: { has: (flag: number) => flag === MessageFlags.IsComponentsV2 },
        edit: async (update: { components?: unknown[] }) => {
          response.components = update.components ?? [];
          return response;
        },
        delete: async () => {
          deleted.push(id);
          messages.delete(id);
        },
        fetch: async () => response,
      };
      messages.set(id, response);
      return response;
    },
    fetch: async () => {
      const latest = messages.get(source.id);
      if (!latest) {
        throw Object.assign(new Error("Unknown Message"), { code: 10008 });
      }
      return latest;
    },
  };
  messages.set(source.id, source);
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    messages: {
      fetch: async (input: string | { message: string }) => {
        const id = typeof input === "string" ? input : input.message;
        const found = messages.get(id);
        if (!found) {
          throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        }
        return found;
      },
    },
  };

  // DB の代わりに、展開元と返信の対応をメモリに保存する
  const sources = new Map<string, ExpansionSource>();
  const records = new Map<string, ExpansionRecord[]>();
  const repository = {
    async source(id: string) {
      const row = sources.get(id);
      return row && row.expires_at.getTime() > Date.now() ? row : undefined;
    },
    async register(message: { id: string; channelId: string; guildId: string }) {
      if (!sources.has(message.id)) {
        sources.set(message.id, {
          bot_id: "bot",
          message_id: message.id,
          channel_id: message.channelId,
          guild_id: message.guildId,
          content_hash: null,
          expires_at: new Date(Date.now() + 86_400_000),
        });
      }
      return sources.get(message.id);
    },
    async records(id: string) {
      return [...(records.get(id) ?? [])];
    },
    async save(record: ExpansionRecord) {
      const list = (records.get(record.source_message_id) ?? [])
        .filter((row) => row.expansion_key !== record.expansion_key);
      records.set(record.source_message_id, [...list, record]);
    },
    async markRendered(id: string, hash: string) {
      const row = sources.get(id);
      if (row) {
        row.content_hash = hash;
      }
    },
    async markIncomplete(id: string) {
      const row = sources.get(id);
      if (row) {
        row.content_hash = null;
      }
    },
    async forgetResponse(id: string) {
      for (const [sourceId, list] of records) {
        records.set(sourceId, list.filter((row) => row.response_message_id !== id));
      }
    },
    async forgetSource(id: string) {
      records.delete(id);
      sources.delete(id);
    },
    async affected(id: string, includeResponses = false) {
      const ids = new Set<string>([id]);
      for (const [sourceId, list] of records) {
        const matched = list.some((row) => (
          row.quoted_message_id === id
          || (includeResponses && row.response_message_id === id)
        ));
        if (matched) {
          ids.add(sourceId);
        }
      }
      return [...sources.values()].filter((row) => ids.has(row.message_id));
    },
  } as unknown as LinkExpansionRepository;

  // 実際の Handler と Tracker を、上の偽物につなぐ
  const base = createCtx() as { config: unknown; db: unknown; log: unknown };
  const ctx = { ...base, client: { channels: { fetch: async () => channel } } };
  const tracker = new LinkExpansionTracker(ctx as never, repository, async (message) => {
    await handler.onMessage(message);
  });
  const handler = new LinkPreviewMessageHandler(ctx as never, {
    replyExpansion: tracker.reply,
    replyInitial: tracker.replyInitial,
    deferExpansion: tracker.defer,
    buildWebReplyPayloads: (targets, options) => buildWebReplyPayloads(targets, {
      ...options,
      fetcher,
      translate: async () => ({ translations: {} }),
    }),
    suppressLateEmbeds: async () => undefined,
    lateEmbedWatcher: null,
  });
  return { source, messages, payloads, deleted, tracker };
}

void test("deleting the source while a slow link is pending removes early cards", async () => {
  const gates = new Map<string, ReturnType<typeof deferred<WebFetchResult>>>();
  const fetcher = (url: string) => {
    const gate = deferred<WebFetchResult>();
    gates.set(url, gate);
    return gate.promise;
  };
  const fixture = trackedWebFixture(
    "https://a.example/ https://b.example/ https://c.example/",
    fetcher,
  );
  const run = fixture.tracker.onCreate(fixture.source as never);
  await waitUntil(() => gates.size === 3);
  gates.get("https://a.example/")!.resolve(page("https://a.example/", "Page A"));
  await waitUntil(() => fixture.payloads.length === 1);
  fixture.messages.delete(fixture.source.id);
  const deletion = fixture.tracker.onDelete({ id: fixture.source.id });
  gates.get("https://b.example/")!.resolve(page("https://b.example/", "Page B"));
  gates.get("https://c.example/")!.resolve(page("https://c.example/", "Page C"));
  await Promise.all([run, deletion]);
  assert.equal(fixture.payloads.length, 1);
  assert.deepEqual(fixture.deleted, ["reply-1"]);
  assert.deepEqual([...fixture.messages.keys()], []);
});

void test("editing the source while waiting leaves only the edited card", async () => {
  const gates = new Map<string, ReturnType<typeof deferred<WebFetchResult>>>();
  const fetcher = (url: string) => {
    if (url === "https://e.example/") {
      return Promise.resolve(page(url, "Page E"));
    }
    const gate = deferred<WebFetchResult>();
    gates.set(url, gate);
    return gate.promise;
  };
  const fixture = trackedWebFixture(
    "https://a.example/ https://b.example/ https://c.example/",
    fetcher,
  );
  const run = fixture.tracker.onCreate(fixture.source as never);
  await waitUntil(() => gates.size === 3);
  gates.get("https://a.example/")!.resolve(page("https://a.example/", "Page A"));
  await waitUntil(() => fixture.payloads.length === 1);
  const edited: FakeSource = { ...fixture.source, content: "https://e.example/" };
  fixture.messages.set(fixture.source.id, edited);
  const update = fixture.tracker.onUpdate(edited as never);
  gates.get("https://b.example/")!.resolve(page("https://b.example/", "Page B"));
  gates.get("https://c.example/")!.resolve(page("https://c.example/", "Page C"));
  await Promise.all([run, update]);
  const live = [...fixture.messages.values()].filter((entry) => entry.id !== fixture.source.id);
  assert.equal(live.length, 1);
  assert.match(JSON.stringify(live[0]!.components), /Page E/);
  assert.equal(JSON.stringify(live[0]!.components).includes("Page A"), false);
});
