import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ComponentType, MessageFlags, type Message, type MessageCreateOptions, type MessageEditOptions } from "discord.js";
import type { CoreDeps } from "../../../core/deps.js";
import { LinkExpansionRepository, type ExpansionRecord, type ExpansionSource } from "./linkExpansionRepository.js";
import { LinkExpansionTracker } from "./linkExpansionTracker.js";

class MemoryRepository extends LinkExpansionRepository {
  readonly sources = new Map<string, ExpansionSource>();
  readonly responses = new Map<string, ExpansionRecord>();
  failSave = false;
  constructor() { super({} as never, () => "bot"); }
  override async source(id: string) {
    const row = this.sources.get(id);
    return row && row.expires_at.getTime() > Date.now() ? row : undefined;
  }
  override async register(message: Message) {
    if (!this.sources.has(message.id)) this.sources.set(message.id, {
      bot_id: "bot", message_id: message.id, channel_id: message.channelId, guild_id: message.guildId!,
      content_hash: null, expires_at: new Date(Date.now() + 7 * 86_400_000),
    });
    return this.source(message.id);
  }
  override async records(id: string) { return [...this.responses.values()].filter((row) => row.source_message_id === id); }
  override async save(record: ExpansionRecord) {
    if (this.failSave) throw new Error("database unavailable");
    for (const row of await this.records(record.source_message_id)) {
      if (row.expansion_key === record.expansion_key) this.responses.delete(row.response_message_id);
    }
    this.responses.set(record.response_message_id, record);
  }
  override async wouldCycle(responseId: string, quotedId: string) {
    const seen = new Set<string>();
    let id: string | null = quotedId;
    while (id && !seen.has(id)) {
      if (id === responseId) return true;
      seen.add(id);
      id = this.responses.get(id)?.quoted_message_id ?? null;
    }
    return false;
  }
  override async markRendered(id: string, hash: string) { this.sources.get(id)!.content_hash = hash; }
  override async markIncomplete(id: string) { const row = this.sources.get(id); if (row) row.content_hash = null; }
  override async forgetResponse(id: string) { this.responses.delete(id); }
  override async forgetSource(id: string) {
    this.sources.delete(id);
    for (const row of await this.records(id)) this.responses.delete(row.response_message_id);
  }
  override async affected(id: string, includeResponses = false) {
    const ids = new Set([...this.responses.values()].filter((row) => row.quoted_message_id === id || (includeResponses && row.response_message_id === id))
      .map((row) => row.source_message_id));
    ids.add(id);
    return [...this.sources.values()].filter((row) => ids.has(row.message_id) && row.expires_at.getTime() > Date.now());
  }
  override async page(after = "") { return [...this.sources.values()].filter((row) => row.message_id > after && row.expires_at.getTime() > Date.now()); }
  override async incompletePage(after = "") {
    return [...this.sources.values()].filter((row) => row.message_id > after
      && row.expires_at.getTime() > Date.now() && row.content_hash === null);
  }
  override async cleanup() {
    for (const [id, row] of this.sources) if (row.expires_at.getTime() <= Date.now()) await this.forgetSource(id);
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const repository = new MemoryRepository();
  const messages = new Map<string, Message>();
  const edits: Array<{ id: string; payload: MessageEditOptions }> = [];
  const deleted: string[] = [];
  const warnings: unknown[] = [];
  const fetchErrors = new Map<string, number>();
  let count = 0;
  let renders = 0;
  let gate: ReturnType<typeof deferred> | undefined;
  let overridePayload: MessageCreateOptions | undefined;
  let lookupFailure = false;
  let retryReplies = false;
  let failSends = 0;
  let fetches = 0;
  const payloads: MessageCreateOptions[] = [];
  const entered = deferred();
  const channel = {
    isTextBased: () => true, isDMBased: () => false,
    messages: { fetch: async (input: string | { message: string }) => {
      fetches += 1;
      const id = typeof input === "string" ? input : input.message;
      const message = messages.get(id);
      if (fetchErrors.has(id) || !message) throw Object.assign(new Error("fetch error"), { code: fetchErrors.get(id) ?? 10008 });
      return message;
    } },
    send: async (payload: MessageCreateOptions) => {
      payloads.push(payload);
      if (failSends > 0) { failSends--; throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" }); }
      return makeMessage(`response-${++count}`, payload);
    },
  };
  function makeMessage(id: string, payload: MessageCreateOptions = {}): Message {
    let flag = Number(payload.flags ?? 0);
    const message = {
      id, guildId: "other-guild", channelId: "channel", content: payload.content ?? "",
      author: { id: "reader", bot: false }, embeds: [], components: payload.components ?? [], attachments: new Map(),
      channel, flags: { has: (value: number) => Boolean(flag & value) },
      reply: channel.send,
      delete: async () => { deleted.push(id); messages.delete(id); },
      edit: async (update: MessageEditOptions) => {
        edits.push({ id, payload: update });
        Object.assign(message, { content: update.content ?? "", components: update.components ?? [] });
        flag = Number(update.flags ?? flag);
        return message;
      },
    } as unknown as Message;
    messages.set(id, message);
    return message;
  }
  const ctx = { client: { channels: { fetch: async () => channel } }, log: { warn: (entry: unknown) => warnings.push(entry) } } as unknown as Pick<CoreDeps, "client" | "log">;
  const quote = makeMessage("quote", { content: "引用本文" });
  const source = makeMessage("source", { content: "https://example.com/one https://example.com/two" });
  const render = async (message: Message) => {
    renders++;
    entered.resolve();
    if (gate) await gate.promise;
    if (lookupFailure) throw new Error("temporary lookup failure before reply");
    const urls = message.content.match(/https:\/\/\S+/g) ?? [];
    for (const [index, url] of urls.entries()) {
      const quoteId = url.includes("/self") ? "response-1" : "quote";
      const quoted = url.includes("discord.com") ? messages.get(quoteId) : undefined;
      if (url.includes("discord.com") && !quoted) continue;
      const sent = tracker.reply(message, `${quoted ? "discord" : "web"}:${index}`, overridePayload ?? {
        components: [{ type: ComponentType.TextDisplay, content: quoted?.content ?? url }],
        flags: MessageFlags.IsComponentsV2,
      }, quoted, { retry: retryReplies });
      if (url.includes("/self")) await sent.catch(() => undefined);
      else await sent;
    }
  };
  const released: string[] = [];
  const release = async (message: Message) => { released.push(message.id); };
  let tracker = new LinkExpansionTracker(ctx, repository, render, release);
  return {
    ctx, source, quote, repository, messages, edits, deleted, warnings, fetchErrors, entered, released, payloads,
    failSends(value: number) { failSends = value; },
    get tracker() { return tracker; },
    restart() { tracker = new LinkExpansionTracker(ctx, repository, render, release); },
    block() { gate = deferred(); return gate; },
    payload(value: MessageCreateOptions) { overridePayload = value; },
    failLookup(value: boolean) { lookupFailure = value; },
    retryReplies(value: boolean) { retryReplies = value; },
    renders: () => renders, sent: () => count, fetches: () => fetches,
  };
}

const card = (text: string): MessageCreateOptions => ({
  components: [{ type: ComponentType.TextDisplay, content: text }], flags: MessageFlags.IsComponentsV2,
});

void test("created expansions carry an enforced nonce that is unique per expansion key", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  assert.equal(f.payloads.length, 2);
  for (const payload of f.payloads) {
    assert.equal(payload.enforceNonce, true);
    assert.equal(typeof payload.nonce, "string");
    assert.ok(String(payload.nonce).length > 0 && String(payload.nonce).length <= 25, "Discord accepts nonces up to 25 characters");
  }
  assert.notEqual(f.payloads[0]!.nonce, f.payloads[1]!.nonce);
});

void test("resending the same expansion after a failed send reuses the nonce so Discord returns the reply it already created", async () => {
  const f = fixture();
  f.failSends(1);
  const tracker: LinkExpansionTracker = new LinkExpansionTracker(f.ctx, f.repository, async (message) => {
    await tracker.reply(message, "youtube:0", card("with media")).catch(() => undefined);
    await tracker.reply(message, "youtube:0", card("without media"));
  });
  await tracker.onCreate(f.source);
  assert.equal(f.payloads.length, 2);
  assert.equal(f.payloads[0]!.nonce, f.payloads[1]!.nonce);
  assert.equal(f.repository.responses.size, 1);
});

void test("a reply deleted after a failed save is resent with a fresh nonce", async () => {
  const f = fixture();
  f.repository.failSave = true;
  const tracker: LinkExpansionTracker = new LinkExpansionTracker(f.ctx, f.repository, async (message) => {
    await tracker.reply(message, "web:0", card("first")).catch(() => undefined);
    f.repository.failSave = false;
    await tracker.reply(message, "web:0", card("second"));
  });
  await tracker.onCreate(f.source);
  assert.deepEqual(f.deleted, ["response-1"]);
  assert.equal(f.payloads.length, 2);
  assert.notEqual(f.payloads[0]!.nonce, f.payloads[1]!.nonce, "the deleted reply must not be returned for the retry");
});

void test("a reply deleted after a failed save is not reused by a later reconciliation", async () => {
  const f = fixture();
  f.repository.failSave = true;
  await assert.rejects(f.tracker.onCreate(f.source), /database unavailable/);
  assert.deepEqual(f.deleted, ["response-1"]);
  f.repository.failSave = false;
  await f.tracker.reconcile();
  assert.equal(f.payloads.length, 3, "reconciliation resends both cards");
  assert.notEqual(f.payloads[1]!.nonce, f.payloads[0]!.nonce, "the deleted reply's nonce must not be reused across sessions");
});

void test("initial lookup failures leave a retryable source without saving its content hash", async () => {
  const f = fixture();
  f.failLookup(true);
  await assert.rejects(f.tracker.onCreate(f.source), /temporary lookup/);
  assert.equal(f.repository.sources.size, 1);
  assert.equal(f.repository.sources.get("source")?.content_hash, null);
  assert.equal(f.sent(), 0);
  f.failLookup(false);
  await f.tracker.reconcile();
  assert.equal(f.repository.responses.size, 2);
});

void test("lookup failures preserve existing cards and retry the changed source on reconciliation", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.source.content = "https://example.com/edited";
  f.failLookup(true);
  await assert.rejects(f.tracker.onUpdate(f.source), /temporary lookup/);
  assert.equal(f.repository.sources.get("source")!.content_hash, hash, "a failed update keeps the hash and requests a full check");
  assert.deepEqual(f.deleted, []);
  assert.equal(f.repository.responses.size, 2);
  f.failLookup(false);
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits[0]?.id, "response-1");
  assert.deepEqual(f.deleted, ["response-2"]);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
  assert.notEqual(f.repository.sources.get("source")!.content_hash, hash);
});

void test("retryable fallback replies keep the source unrendered until reconciliation restores the preview", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/edited https://example.com/two";
  f.retryReplies(true);
  await f.tracker.onUpdate(f.source);
  assert.equal(f.edits.length, 2, "the fallback still replaces the stale cards");
  assert.equal(f.repository.sources.get("source")!.content_hash, null, "the incomplete render is retried by reconciliation");
  assert.equal(f.repository.responses.size, 2);
  f.retryReplies(false);
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 4, "reconciliation rebuilds the cards after the upstream recovers");
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 4, "a completed render is not rebuilt again");
});

void test("a quote edit with a current source hash still leaves retryable failures incomplete", async () => {
  const f = fixture();
  f.source.content = "https://discord.com/channels/1/2/3 https://example.com/other";
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  assert.notEqual(hash, null);
  f.quote.content = "編集された引用本文";
  f.retryReplies(true);
  await f.tracker.onUpdate(f.quote);
  assert.equal(f.repository.sources.get("source")!.content_hash, null, "the unchanged source hash must not hide the pending retry");
  f.retryReplies(false);
  await f.tracker.reconcileIncomplete();
  assert.equal(f.repository.sources.get("source")!.content_hash, hash);
});

void test("removing the last external expansion restores the suppressed embeds exactly once", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/changed https://example.com/two";
  await f.tracker.onUpdate(f.source);
  assert.deepEqual(f.released, [], "cards remain, so the embeds stay suppressed");
  f.source.content = "リンクを取り消しました";
  await f.tracker.onUpdate(f.source);
  assert.deepEqual(f.released, ["source"]);
  assert.equal(f.repository.responses.size, 0);

  const quoteOnly = fixture();
  quoteOnly.source.content = "https://discord.com/channels/1/2/3";
  await quoteOnly.tracker.onCreate(quoteOnly.source);
  quoteOnly.source.content = "引用を取り消しました";
  await quoteOnly.tracker.onUpdate(quoteOnly.source);
  assert.equal(quoteOnly.repository.responses.size, 0);
  assert.deepEqual(quoteOnly.released, [], "a quote card never suppressed the native embeds");
});

void test("deferred renders register the source without finishing so reconciliation retries them", async () => {
  const f = fixture();
  // 描画が何も送らずに defer だけを呼ぶ追跡を用意する
  const deferring = new LinkExpansionTracker(
    { client: { channels: { fetch: async () => ({}) } }, log: { warn: () => undefined } } as never,
    f.repository,
    async (message) => { await deferring.defer(message, "github:retry"); },
  );
  await deferring.onCreate(f.source);
  assert.equal(f.repository.sources.get("source")?.content_hash, null, "the source is registered but not marked rendered");
  assert.equal(f.repository.responses.size, 0);
  await f.tracker.reconcileIncomplete();
  assert.equal(f.sent(), 2, "reconciliation renders the deferred source again");
  assert.notEqual(f.repository.sources.get("source")?.content_hash, null);
});

void test("edits that add links to untracked recent messages render once and ignore expired or plain ones", async () => {
  const f = fixture();
  Object.assign(f.source, { createdTimestamp: Date.now() - 1_000 });
  await f.tracker.onUntrackedUpdate(f.source);
  assert.equal(f.repository.responses.size, 2);
  assert.equal(f.repository.sources.has("source"), true);
  await f.tracker.onUntrackedUpdate(f.source);
  assert.equal(f.renders(), 1, "a tracked source is refreshed by onUpdate instead");

  const old = fixture();
  Object.assign(old.source, { createdTimestamp: Date.now() - 8 * 86_400_000 });
  await old.tracker.onUntrackedUpdate(old.source);
  assert.equal(old.renders(), 0);
  assert.equal(old.repository.sources.size, 0);

  const plain = fixture();
  Object.assign(plain.source, { content: "リンクなし", createdTimestamp: Date.now() });
  await plain.tracker.onUntrackedUpdate(plain.source);
  assert.equal(plain.repository.sources.size, 0, "a message that renders nothing stays untracked");
});

void test("updates registered responses in place and deletes removed links without extending expiry", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const expires = f.repository.sources.get("source")!.expires_at.getTime();
  f.source.content = "https://example.com/changed";
  await f.tracker.onUpdate(f.source);
  assert.equal(f.sent(), 2);
  assert.equal(f.edits[0]?.id, "response-1");
  assert.deepEqual(f.deleted, ["response-2"]);
  assert.equal(f.repository.sources.get("source")!.expires_at.getTime(), expires);
  f.source.content = "リンクを取り消しました";
  await f.tracker.onUpdate(f.source);
  assert.equal(f.repository.responses.size, 0);
  assert.equal(f.repository.sources.size, 1, "remember the original expiry even with no remaining links");
  f.source.content = "https://example.com/again";
  await f.tracker.onUpdate(f.source);
  assert.equal(f.sent(), 3);
  assert.equal(f.repository.sources.get("source")!.expires_at.getTime(), expires);
});

void test("source deletion removes all registered responses even without cached content", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.messages.delete(f.source.id);
  await f.tracker.onDelete({ id: f.source.id });
  assert.deepEqual(f.deleted, ["response-1", "response-2"]);
  assert.equal(f.repository.sources.size, 0);
});

void test("quoted message edits update existing cards and deletion removes only affected cards", async () => {
  const f = fixture();
  f.source.content = "https://discord.com/channels/1/2/3 https://example.com/other";
  await f.tracker.onCreate(f.source);
  f.quote.content = "編集された引用本文";
  await f.tracker.onUpdate(f.quote);
  assert.equal(f.sent(), 2);
  assert.equal(JSON.stringify(f.edits[0]?.payload).includes("編集された引用本文"), true);
  f.messages.delete("quote");
  await f.tracker.onDelete({ id: "quote" });
  assert.deepEqual(f.deleted, ["response-1"]);
  assert.equal(f.repository.responses.size, 1);
});

void test("bot response updates do not trigger rendering loops", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  await f.tracker.onUpdate({ id: "response-1" });
  await f.tracker.onUpdate(f.source);
  assert.equal(f.renders(), 1);
});

void test("restart reconciles offline source edits, source deletions and quoted deletions", async () => {
  for (const change of ["edit", "delete", "quote-delete", "quote-edit"] as const) {
    const f = fixture();
    f.source.content = "https://discord.com/channels/1/2/3";
    await f.tracker.onCreate(f.source);
    f.restart();
    if (change === "edit") f.source.content = "https://example.com/new";
    if (change === "delete") f.messages.delete("source");
    if (change === "quote-delete") f.messages.delete("quote");
    if (change === "quote-edit") f.quote.content = "停止中の編集";
    await f.tracker.reconcile();
    if (change.endsWith("delete")) assert.deepEqual(f.deleted, ["response-1"]);
    else if (change === "quote-edit") assert.ok(JSON.stringify(f.edits).includes("停止中の編集"));
    else assert.ok(f.messages.get("response-2"), "new link category gets its own response");
  }
});

void test("expiry removes only database associations and ignores later updates or deletions", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.repository.sources.get("source")!.expires_at = new Date(Date.now() - 1);
  f.source.content = "https://example.com/changed";
  await f.tracker.onUpdate(f.source);
  await f.tracker.onDelete(f.source);
  await f.tracker.reconcile();
  assert.equal(f.edits.length, 0);
  assert.deepEqual(f.deleted, []);
  assert.equal(f.repository.sources.size, 0);
});

void test("temporary permission or API failures keep associations for reconciliation retry", async () => {
  for (const code of [50001, 50013, 503]) {
    const f = fixture();
    await f.tracker.onCreate(f.source);
    const hash = f.repository.sources.get("source")!.content_hash;
    f.fetchErrors.set("source", code);
    await f.tracker.reconcile();
    assert.equal(f.repository.responses.size, 2);
    assert.deepEqual(f.deleted, []);
    assert.equal(f.repository.sources.get("source")?.content_hash, hash);
    assert.equal(f.warnings.length, 1);
  }
});

void test("deletion during a queued render prevents a late response", async () => {
  const f = fixture();
  const gate = f.block();
  const create = f.tracker.onCreate(f.source);
  await f.entered.promise;
  f.messages.delete("source");
  const deletion = f.tracker.onDelete({ id: "source" });
  gate.resolve();
  await assert.rejects(create, /deleted|fetch error/);
  await deletion;
  assert.equal(f.sent(), 0);
  assert.equal(f.repository.sources.size, 0);
});

void test("edit during a queued render prevents stale output and processes the latest source", async () => {
  const f = fixture();
  const gate = f.block();
  const create = f.tracker.onCreate(f.source);
  await f.entered.promise;
  // Discord update objects are different from the snapshot used by an in-flight renderer.
  const updated = { ...f.source, content: "https://example.com/latest" } as Message;
  f.messages.set("source", updated);
  const update = f.tracker.onUpdate(updated);
  gate.resolve();
  await assert.rejects(create, /changed/);
  await update;
  assert.equal(f.sent(), 1);
  assert.ok(JSON.stringify(f.messages.get("response-1")?.components).includes("latest"));
});

void test("a failed persistence write removes the newly sent untracked response", async () => {
  const f = fixture();
  f.repository.failSave = true;
  await assert.rejects(f.tracker.onCreate(f.source), /database unavailable/);
  assert.deepEqual(f.deleted, ["response-1"]);
  assert.equal(f.repository.responses.size, 0);
  f.repository.failSave = false;
  await f.tracker.reconcile();
  assert.equal(f.repository.responses.size, 2);
});

void test("deleting a response manually removes its association without deleting sibling responses", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.messages.delete("response-1");
  await f.tracker.onDelete({ id: "response-1" });
  assert.equal(f.repository.responses.size, 1);
  assert.deepEqual(f.deleted, []);
});

void test("unexpanded messages and bot-authored links are never registered", async () => {
  const f = fixture();
  f.source.content = "通常の会話";
  await f.tracker.onCreate(f.source);
  assert.equal(f.repository.sources.size, 0);
  f.source.content = "https://example.com/";
  f.source.author.bot = true;
  await f.tracker.onCreate(f.source);
  assert.equal(f.repository.sources.size, 0);
});

void test("a text-only provider fallback edits an existing V2 response and clears previous attachments", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/new";
  f.payload({ content: "<https://example.com/fallback>", flags: MessageFlags.SuppressEmbeds });
  await f.tracker.onUpdate(f.source);
  assert.equal(f.edits[0]?.id, "response-1");
  assert.equal(f.edits[0]?.payload.content, null);
  assert.equal(f.edits[0]?.payload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(f.edits[0]?.payload.attachments, []);
  assert.ok(JSON.stringify(f.edits[0]?.payload.components).includes("fallback"));
  assert.equal(f.sent(), 2);
});

void test("an edited response is removed if saving its new source mapping fails", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/new";
  f.repository.failSave = true;
  await assert.rejects(f.tracker.onUpdate(f.source), /database unavailable/);
  assert.deepEqual(f.deleted, ["response-1"]);
  f.repository.failSave = false;
  await f.tracker.reconcile();
  assert.equal(f.repository.responses.size, 1);
  assert.equal(f.sent(), 3);
});

void test("shutdown drains queued renders without sending further responses", async () => {
  const f = fixture();
  const gate = f.block();
  const create = f.tracker.onCreate(f.source);
  await f.entered.promise;
  const stopped = f.tracker.stop();
  gate.resolve();
  await assert.rejects(create, /deleted/);
  await stopped;
  await f.tracker.onCreate(f.source);
  await f.tracker.onUpdate(f.source);
  await f.tracker.reconcile();
  assert.equal(f.sent(), 0);
});

void test("hourly reconciliation visits only incomplete sources while full reconciliation catches completed edits and cleanup", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.source.content = "https://example.com/edited";
  await f.tracker.reconcileIncomplete();
  assert.equal(f.renders(), 1, "completed sources are not fetched again hourly");
  assert.equal(f.edits.length, 0);
  assert.equal(f.repository.sources.get("source")!.content_hash, hash);
  await f.tracker.reconcile();
  assert.equal(f.edits.length, 1);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));

  const expired = fixture();
  expired.repository.sources.set("expired", {
    bot_id: "bot", message_id: "expired", channel_id: "channel", guild_id: "other-guild",
    content_hash: null, expires_at: new Date(Date.now() - 1),
  });
  await expired.tracker.reconcileIncomplete();
  assert.equal(expired.repository.sources.size, 0, "hourly cleanup still removes expired sources");
});

void test("a full reconciliation requested during hourly reconciliation runs on the next hourly check", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/queued";
  const entered = deferred();
  const gate = deferred();
  const incompletePage = f.repository.incompletePage.bind(f.repository);
  f.repository.incompletePage = async (after = "") => {
    entered.resolve();
    await gate.promise;
    return incompletePage(after);
  };
  const hourly = f.tracker.reconcileIncomplete();
  await entered.promise;
  const full = f.tracker.reconcile();
  gate.resolve();
  await Promise.all([hourly, full]);
  assert.equal(f.edits.length, 0, "the request waits for the next hourly check instead of restarting immediately");
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 1);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
});

void test("a failed source fetch during full reconciliation is rechecked later without changing the hash", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.source.content = "https://example.com/edited";
  f.fetchErrors.set("source", 503);
  await f.tracker.reconcile();
  assert.equal(f.repository.sources.get("source")?.content_hash, hash);
  assert.equal(f.edits.length, 0);
  assert.equal(f.warnings.length, 1);
  f.fetchErrors.delete("source");
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 1);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
});

void test("a transient reconciliation failure rechecks an unchanged source without rebuilding its card", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  const rendersBefore = f.renders();
  f.fetchErrors.set("source", 503);
  await f.tracker.reconcile();
  f.fetchErrors.delete("source");
  const fetchesBefore = f.fetches();
  await f.tracker.reconcileIncomplete();
  assert.ok(f.fetches() > fetchesBefore, "the source is fetched again on the hourly check");
  assert.equal(f.renders(), rendersBefore);
  assert.equal(f.edits.length, 0);
  assert.equal(f.repository.sources.get("source")!.content_hash, hash);
});

void test("a transient reconciliation failure keeps healthy cards when the external site is unavailable", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const original = { ...f.messages.get("response-1")!.components[0] } as { content: string };
  f.fetchErrors.set("source", 503);
  await f.tracker.reconcile();
  f.fetchErrors.delete("source");
  f.payload({ components: [{ type: ComponentType.TextDisplay, content: "代替表示" }], flags: MessageFlags.IsComponentsV2 });
  f.retryReplies(true);
  await f.tracker.reconcileIncomplete();
  assert.equal(f.renders(), 1);
  assert.equal(f.edits.length, 0);
  assert.deepEqual(f.messages.get("response-1")!.components[0], original);
  assert.equal(original.content, "https://example.com/one");
});

void test("a source that keeps failing stays hourly without repeating full scans", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.source.content = "https://example.com/edited";
  f.fetchErrors.set("source", 503);
  await f.tracker.reconcile();
  const page = f.repository.page.bind(f.repository);
  let pageCalls = 0;
  f.repository.page = async (after = "") => {
    pageCalls += 1;
    return page(after);
  };
  await f.tracker.reconcileIncomplete();
  assert.equal(pageCalls, 0, "the next hourly check reads only incomplete sources");
  assert.equal(f.warnings.length, 2, "the failing source is rechecked without a full scan");
  assert.equal(f.repository.sources.get("source")?.content_hash, hash);
});

void test("a quoted deletion during render schedules a recheck that removes stale cards", async () => {
  const f = fixture();
  const entered = deferred();
  const gate = deferred();
  let hold = false;
  const card = (text: string): MessageCreateOptions => ({
    components: [{ type: ComponentType.TextDisplay, content: text }],
    flags: MessageFlags.IsComponentsV2,
  });
  const tracker = new LinkExpansionTracker(f.ctx, f.repository, async (message) => {
    if (message.content.includes("removed")) {
      await tracker.reply(message, "web:9", card("removed"));
    }
    const quote = f.messages.get("quote");
    if (quote) {
      await tracker.reply(message, "discord:0", card("quote"), quote);
    }
    if (hold) {
      entered.resolve();
      await gate.promise;
    }
  });
  f.source.content = "https://example.com/removed 引用";
  await tracker.onCreate(f.source);
  f.source.content = "引用だけ";
  hold = true;
  const update = tracker.onUpdate(f.source);
  await entered.promise;
  f.messages.delete("quote");
  const removal = tracker.onDelete({ id: "quote" });
  gate.resolve();
  await Promise.all([update, removal]);
  hold = false;
  await tracker.reconcileIncomplete();
  assert.deepEqual([...f.repository.responses.values()], []);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
});

void test("a full reconciliation requested during a failing hourly check runs next hour", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/after-db-recovery";
  const cleanup = f.repository.cleanup.bind(f.repository);
  let failCleanup = true;
  f.repository.cleanup = async () => {
    if (failCleanup) {
      throw new Error("database unavailable");
    }
    return cleanup();
  };
  const hourly = f.tracker.reconcileIncomplete().catch(() => undefined);
  const full = f.tracker.reconcile().catch(() => undefined);
  await Promise.all([hourly, full]);
  assert.equal(f.edits.length, 0);
  failCleanup = false;
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 1);
});

void test("a failed update runs a full hourly check and then hourly checks return to incomplete only", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.source.content = "https://example.com/fetch-retry";
  f.fetchErrors.set("source", 503);
  await assert.rejects(f.tracker.onUpdate(f.source), /fetch error/);
  assert.equal(f.repository.sources.get("source")!.content_hash, hash, "the failure keeps the hash and requests a full check");
  f.fetchErrors.delete("source");
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 1);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
  f.source.content = "https://example.com/next-hour";
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 1, "the full request was cleared so the next hourly check visits only incomplete sources");
  await f.tracker.reconcile();
  assert.equal(f.edits.length, 2);
});

void test("a failed update lookup schedules a full hourly check", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  f.source.content = "https://example.com/lookup-retry";
  const affected = f.repository.affected.bind(f.repository);
  let fail = true;
  f.repository.affected = async (id, includeResponses = false) => {
    if (fail) throw new Error("database unavailable");
    return affected(id, includeResponses);
  };
  await assert.rejects(f.tracker.onUpdate(f.source), /database unavailable/);
  assert.equal(f.edits.length, 0);
  fail = false;
  await f.tracker.reconcileIncomplete();
  assert.equal(f.edits.length, 1);
  assert.equal(f.repository.sources.get("source")!.content_hash, createHash("sha256").update(f.source.content).digest("hex"));
});

void test("a transient delete failure schedules a full check that finishes the deletion", async () => {
  const f = fixture();
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.fetchErrors.set("response-1", 503);
  await assert.rejects(f.tracker.onDelete({ id: f.source.id }), /fetch error/);
  assert.equal(f.repository.sources.get("source")!.content_hash, hash);
  assert.equal(f.repository.responses.size, 2);
  f.fetchErrors.delete("response-1");
  f.messages.delete("source");
  await f.tracker.reconcileIncomplete();
  assert.deepEqual(f.deleted.sort(), ["response-1", "response-2"]);
  assert.equal(f.repository.sources.size, 0);
});

void test("a transient quoted-message delete failure schedules a full check that removes the card", async () => {
  const f = fixture();
  f.source.content = "https://discord.com/channels/1/2/quote https://example.com/other";
  await f.tracker.onCreate(f.source);
  const hash = f.repository.sources.get("source")!.content_hash;
  f.fetchErrors.set("response-1", 503);
  await assert.rejects(f.tracker.onDelete({ id: "quote" }), /fetch error/);
  assert.equal(f.repository.sources.get("source")!.content_hash, hash);
  f.fetchErrors.delete("response-1");
  f.messages.delete("quote");
  await f.tracker.reconcileIncomplete();
  assert.deepEqual(f.deleted, ["response-1"]);
  assert.equal(f.repository.responses.size, 1);
});

void test("self-referential quotes are removed instead of repeatedly editing their own response", async () => {
  const f = fixture();
  f.source.content = "https://discord.com/channels/1/2/quote";
  await f.tracker.onCreate(f.source);
  f.source.content = "https://discord.com/channels/1/2/self";
  await f.tracker.onUpdate(f.source);
  assert.deepEqual(f.deleted, ["response-1"]);
  assert.equal(f.edits.length, 0);
  assert.equal(f.repository.responses.size, 0);
  await f.tracker.onUpdate({ id: "response-1" });
  assert.equal(f.renders(), 2);
});

function stagedTracker(f: ReturnType<typeof fixture>, render: (tracker: LinkExpansionTracker, message: Message) => Promise<void>) {
  const tracker: LinkExpansionTracker = new LinkExpansionTracker(f.ctx, f.repository, (message) => render(tracker, message));
  return tracker;
}

void test("an initial card is replaced in place by the completed card", async () => {
  const f = fixture();
  const tracker = stagedTracker(f, async (t, message) => {
    assert.equal(await t.replyInitial(message, "x:0", card("original")), true);
    await t.reply(message, "x:0", card("translated"));
  });
  await tracker.onCreate(f.source);
  assert.equal(f.sent(), 1, "only one card is posted");
  assert.deepEqual(f.edits.map((edit) => edit.id), ["response-1"]);
  assert.deepEqual(f.edits[0]!.payload.components, card("translated").components);
  assert.notEqual(f.repository.sources.get("source")!.content_hash, null);
  assert.equal(f.repository.responses.size, 1);
});

void test("an unchanged completed card finishes without an edit", async () => {
  const f = fixture();
  const tracker = stagedTracker(f, async (t, message) => {
    await t.replyInitial(message, "x:0", card("same"));
    await t.reply(message, "x:0", card("same"));
  });
  await tracker.onCreate(f.source);
  assert.equal(f.sent(), 1);
  assert.equal(f.edits.length, 0);
  assert.notEqual(f.repository.sources.get("source")!.content_hash, null);
});

void test("an unchanged retryable card stays incomplete and later renders never regress to the initial card", async () => {
  const f = fixture();
  let retry = true;
  const initialResults: boolean[] = [];
  const tracker = stagedTracker(f, async (t, message) => {
    initialResults.push(await t.replyInitial(message, "x:0", card("original")));
    await t.reply(message, "x:0", card(retry ? "original" : "recovered"), undefined, { retry });
  });
  await tracker.onCreate(f.source);
  assert.equal(f.repository.sources.get("source")!.content_hash, null);
  retry = false;
  await tracker.reconcile();
  assert.deepEqual(initialResults, [true, false]);
  assert.equal(f.sent(), 1);
  assert.deepEqual(f.edits.map((edit) => edit.payload.components), [card("recovered").components]);
  assert.notEqual(f.repository.sources.get("source")!.content_hash, null);
});

void test("a render that stops after the initial card is completed by reconciliation", async () => {
  const f = fixture();
  let stop = true;
  const tracker = stagedTracker(f, async (t, message) => {
    await t.replyInitial(message, "x:0", card("original"));
    if (!stop) await t.reply(message, "x:0", card("translated"));
  });
  await tracker.onCreate(f.source);
  assert.equal(f.repository.sources.get("source")!.content_hash, null);
  stop = false;
  await tracker.reconcile();
  assert.equal(f.sent(), 1);
  assert.equal(f.edits.length, 1);
  assert.notEqual(f.repository.sources.get("source")!.content_hash, null);
});

void test("a failed initial card never blocks the completed card or leaves stale content", async () => {
  const f = fixture();
  f.failSends(1);
  const tracker = stagedTracker(f, async (t, message) => {
    assert.equal(await t.replyInitial(message, "x:0", card("original")), false);
    await t.reply(message, "x:0", card("translated"));
  });
  await tracker.onCreate(f.source);
  assert.equal(f.payloads[0]!.nonce, f.payloads[1]!.nonce);
  assert.deepEqual(f.messages.get("response-1")!.components, card("translated").components);
  assert.equal(f.edits.length, 1, "Discord may return the initial card for the same nonce, so the content is written again");
  assert.notEqual(f.repository.sources.get("source")!.content_hash, null);
});

void test("an initial card deleted by a user is not posted again", async () => {
  const f = fixture();
  const tracker = stagedTracker(f, async (t, message) => {
    await t.replyInitial(message, "x:0", card("original"));
    f.messages.delete("response-1");
    await t.reply(message, "x:0", card("translated"));
  });
  await tracker.onCreate(f.source);
  assert.equal(f.sent(), 1);
  assert.equal(f.edits.length, 0);
});

void test("deleting or editing the source between the two stages removes or rebuilds the initial card", async () => {
  const f = fixture();
  const gate = deferred();
  const initial = deferred();
  const tracker = stagedTracker(f, async (t, message) => {
    await t.replyInitial(message, "x:0", card("original"));
    initial.resolve();
    await gate.promise;
    await t.reply(message, "x:0", card(`translated ${message.content}`)).catch(() => undefined);
  });
  const created = tracker.onCreate(f.source);
  await initial.promise;
  f.source.content = "https://example.com/edited";
  const updated = tracker.onUpdate(f.source);
  gate.resolve();
  await Promise.all([created, updated]);
  assert.equal(f.sent(), 1);
  assert.deepEqual(f.messages.get("response-1")!.components, card("translated https://example.com/edited").components);

  const g = fixture();
  const deleteGate = deferred();
  const deleteInitial = deferred();
  const deleteTracker = stagedTracker(g, async (t, message) => {
    await t.replyInitial(message, "x:0", card("original"));
    deleteInitial.resolve();
    await deleteGate.promise;
    await t.reply(message, "x:0", card("translated")).catch(() => undefined);
  });
  const pending = deleteTracker.onCreate(g.source);
  await deleteInitial.promise;
  g.messages.delete("source");
  const removed = deleteTracker.onDelete(g.source);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(g.deleted, ["response-1"], "the card disappears without waiting for completion");
  deleteGate.resolve();
  await Promise.all([pending, removed]);
  assert.deepEqual(g.deleted, ["response-1"]);
  assert.equal(g.repository.sources.size, 0);
});

void test("a card whose source is deleted while it is being saved does not stay", async () => {
  const f = fixture();
  const gate = deferred();
  const save = f.repository.save.bind(f.repository);
  const saving = deferred();
  f.repository.save = async (record) => { saving.resolve(); await gate.promise; await save(record); };
  const tracker = stagedTracker(f, async (t, message) => { await t.replyInitial(message, "x:0", card("original")); });
  const created = tracker.onCreate(f.source);
  await saving.promise;
  f.messages.delete("source");
  const removed = tracker.onDelete(f.source);
  gate.resolve();
  await Promise.all([created, removed]);
  assert.deepEqual(f.deleted, ["response-1"]);
  assert.equal(f.repository.sources.size, 0);
  assert.equal(f.repository.responses.size, 0);
});

void test("replyInitial updates an existing draft before final completion and refuses after completion", async () => {
  const f = fixture();
  const results: boolean[] = [];
  const tracker = stagedTracker(f, async (t, message) => {
    results.push(await t.replyInitial(message, "youtube:0", card("draft")));
    results.push(await t.replyInitial(message, "youtube:0", card("draft with video")));
    await t.reply(message, "youtube:0", card("translated with video"));
    results.push(await t.replyInitial(message, "youtube:0", card("stale draft")));
  });
  await tracker.onCreate(f.source);
  assert.deepEqual(results, [true, true, false]);
  assert.equal(f.sent(), 1);
  assert.equal(f.edits.length, 2);
  assert.deepEqual(f.edits[0]!.payload.components, card("draft with video").components);
  assert.deepEqual(f.edits[1]!.payload.components, card("translated with video").components);
});
