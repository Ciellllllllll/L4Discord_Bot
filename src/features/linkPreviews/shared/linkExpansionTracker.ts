import { createHash } from "node:crypto";
import { ComponentType, MessageFlags, type Message, type MessageCreateOptions } from "discord.js";
import type { CoreDeps } from "../../../core/deps.js";
import { isDiscordMissingResourceError } from "../../../core/discordErrors.js";
import { LinkExpansionRepository, type ExpansionRecord, type ExpansionSource } from "./linkExpansionRepository.js";
import { payloadSignature, type ExpansionInitialReply } from "./stagedPreview.js";

/** retry: 一時的な失敗による代替表示。送信後も未完了として扱い、定期確認で再構築する。 */
export type ExpansionReplyOptions = { retry?: boolean };

export type ExpansionReply = (
  message: Message, key: string, payload: MessageCreateOptions, quoted?: Message, options?: ExpansionReplyOptions,
) => Promise<Message>;

/** 追跡期間。DB の既定値（7日）と揃える。 */
const EXPANSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sourceHash(message: Pick<Message, "content">): string {
  return createHash("sha256").update(message.content ?? "").digest("hex");
}

/**
 * 展開カードを作るときの nonce。enforceNonce と一緒に送ると、同じ nonce の投稿がすでにあれば
 * Discord は新しく作らずにその投稿を返す。送信のタイムアウト後に discord.js が自動で送り直したときや、
 * 展開側が失敗とみなして作り直したときに、同じカードが重複しないようにする（Discord の上限は25文字）。
 */
function expansionNonce(sourceId: string, key: string, hash: string, generation: number): string {
  return createHash("sha256").update(JSON.stringify([sourceId, key, hash, generation])).digest("base64url").slice(0, 25);
}

function quotedHash(message: Message): string {
  return createHash("sha256").update(JSON.stringify([
    message.content, message.embeds, message.components, [...message.attachments.values()],
  ])).digest("hex");
}

const missingMessage = isDiscordMissingResourceError;

type RenderSession = {
  source?: ExpansionSource;
  hash: string;
  records: ExpansionRecord[];
  seen: Set<string>;
  deleted: Set<string>;
  references: Set<string>;
  failures: Set<string>;
  /** この描画で先出しした、完成前のカード */
  drafts: Map<string, { signature: string; response: Message }>;
  /** 先出しに失敗したキー。実際には届いていて、同じ nonce の完成形の送信で古い内容が返ることがある */
  failedDrafts: Set<string>;
};

function nonceGenerationKey(sourceId: string, key: string): string {
  return `${sourceId}\u0000${key}`;
}

export class CyclicQuoteError extends Error {}

export class LinkExpansionTracker {
  // shortcut: 更新の直列化は1プロセス内。同一BOTの複数稼働に対応する場合はDBロックへ移す。
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly sessions = new Map<string, RenderSession>();
  /**
   * 自分で削除した返信の nonce を使い回さないよう、元投稿と展開キーごとに nonce を作り直した回数を数える。
   * 定期確認などの後の描画でも同じ nonce に戻らないよう、描画セッションをまたいで保持する。
   * 増えるのは送信後の保存に失敗したときだけなので件数は少ない。元投稿が削除されて追跡をやめたときに消す。
   */
  private readonly nonceGenerations = new Map<string, number>();
  private reconciling: Promise<void> | undefined;
  private fullReconcileRequested = false;
  private readonly retryUpdates = new Set<string>();
  private readonly retryDeletes = new Set<string>();
  private stopped = false;

  constructor(
    private readonly ctx: Pick<CoreDeps, "client" | "log">,
    private readonly repository: LinkExpansionRepository,
    private readonly render: (message: Message) => Promise<void>,
    /** 外部リンクの展開がすべて無くなったときに、抑制していた元投稿の Embed を戻す */
    private readonly releaseEmbeds?: (message: Message) => Promise<void>,
  ) {}

  private async serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(id);
    const current = (async () => { await previous?.catch(() => undefined); return operation(); })();
    this.pending.set(id, current);
    try { return await current; }
    finally { if (this.pending.get(id) === current) this.pending.delete(id); }
  }

  private async fetchMessage(channelId: string, messageId: string): Promise<Message> {
    const channel = await this.ctx.client.channels.fetch(channelId);
    if (!channel?.isTextBased() || channel.isDMBased()) throw new Error("Expansion channel is unavailable");
    return channel.messages.fetch({ message: messageId, force: true });
  }

  private async remove(record: ExpansionRecord, channelId: string): Promise<void> {
    try {
      const response = await this.fetchMessage(channelId, record.response_message_id);
      await response.delete();
    } catch (error) { if (!missingMessage(error)) throw error; }
    await this.repository.forgetResponse(record.response_message_id);
  }

  private async removeSource(source: ExpansionSource): Promise<void> {
    for (const record of await this.repository.records(source.message_id)) await this.remove(record, source.channel_id);
    await this.repository.forgetSource(source.message_id);
    this.forgetNonceGenerations(source.message_id);
  }

  private forgetNonceGenerations(sourceId: string): void {
    const prefix = nonceGenerationKey(sourceId, "");
    for (const key of this.nonceGenerations.keys()) if (key.startsWith(prefix)) this.nonceGenerations.delete(key);
  }

  readonly reply: ExpansionReply = (message, key, payload, quoted, options) => quoted
    ? this.serial("quoted-replies", () => this.sendReply(message, key, payload, quoted, options))
    : this.sendReply(message, key, payload, undefined, options);

  /**
   * 翻訳や動画を待たずに、完成前のカードを送る。完成形は同じキーの reply で差し替える。
   * 完成するまでは未完了として扱うので、途中で止まっても定期確認で作り直される。
   * すでにカードがある投稿の作り直しでは、完成済みの表示を戻さないよう何もしない。
   */
  readonly replyInitial: ExpansionInitialReply = async (message, key, payload) => {
    const session = this.sessions.get(message.id);
    if (!session) {
      return false;
    }
    const isCompletedWithoutDraft = !session.drafts.has(key)
      && session.records.some((record) => record.expansion_key === key);
    if (isCompletedWithoutDraft) {
      return false;
    }
    try {
      const response = await this.sendReply(message, key, payload, undefined, { retry: true });
      session.drafts.set(key, { signature: payloadSignature(payload), response });
      return true;
    } catch (error) {
      session.failedDrafts.add(key);
      this.ctx.log.warn({ err: String(error), messageId: message.id, key }, "initial expansion reply failed");
      return false;
    }
  };

  /** 送信はせず未完了として扱う。失敗カードを出さない投稿も、定期確認で再試行できるようにする。 */
  readonly defer = async (message: Message, key: string): Promise<void> => {
    const session = this.sessions.get(message.id);
    if (!session) throw new Error("Expansion defer outside render session");
    session.failures.add(key);
    session.source ??= await this.repository.register(message);
  };

  private async sendReply(
    message: Message, key: string, payload: MessageCreateOptions, quoted?: Message, options?: ExpansionReplyOptions,
  ): Promise<Message> {
    const session = this.sessions.get(message.id);
    if (!session) throw new Error("Expansion reply outside render session");
    session.seen.add(key);
    if (quoted) session.references.add(quoted.id);
    let written: Message | undefined;
    const draft = session.drafts.get(key);
    if (draft && !payload.files?.length && draft.signature === payloadSignature(payload)) {
      // 先出しした内容のまま完成したので、編集しない
      if (!options?.retry) {
        session.failures.delete(key);
        session.drafts.delete(key);
      }
      return draft.response;
    }
    try {
      if (this.stopped || session.deleted.has(message.id) || (quoted && session.deleted.has(quoted.id))) {
        throw new Error("Expansion source was deleted");
      }
      if (!session.source) {
        const source = await this.repository.register(message);
        if (!source) throw new Error("Expansion tracking expired");
        session.source = source;
      }
      if (new Date(session.source.expires_at).getTime() <= Date.now()) throw new Error("Expansion tracking expired");
      // キュー待ちの間に削除・編集された投稿の古いカードを送らない。
      const latest = await this.fetchMessage(message.channelId, message.id);
      if (sourceHash(latest) !== session.hash) throw new Error("Expansion source changed during rendering");
      if (quoted) {
        const latestQuote = await this.fetchMessage(quoted.channelId, quoted.id);
        if (quotedHash(latestQuote) !== quotedHash(quoted)) throw new Error("Quoted message changed during rendering");
      }
      const existing = session.records.find((record) => record.expansion_key === key);
      // 展開先自身や循環する引用を編集すると、更新イベントが互いを再生成してしまう。
      if (quoted && existing && await this.repository.wouldCycle(existing.response_message_id, quoted.id)) {
        throw new CyclicQuoteError("Cyclic message quote ignored");
      }
      let response: Message | undefined;
      if (existing) {
        try { response = await this.fetchMessage(message.channelId, existing.response_message_id); }
        catch (error) { if (!missingMessage(error)) throw error; }
        if (!response && draft) {
          // 先出しのカードを利用者が消したので、完成形を出し直さない
          session.failures.delete(key);
          return draft.response;
        }
      }
      const edit = async (target: Message): Promise<Message> => {
        const components = payload.components ?? (target.flags.has(MessageFlags.IsComponentsV2) && payload.content
          ? [{ type: ComponentType.TextDisplay as const, content: payload.content }] : []);
        const v2 = components.length > 0;
        return target.edit({
          content: v2 ? null : payload.content ?? null,
          embeds: [], components,
          files: payload.files, attachments: [],
          flags: v2 ? MessageFlags.IsComponentsV2 : undefined,
          allowedMentions: { parse: [], repliedUser: false },
        });
      };
      if (response) {
        response = await edit(response);
      } else {
        const generation = this.nonceGenerations.get(nonceGenerationKey(message.id, key)) ?? 0;
        const nonce = expansionNonce(message.id, key, session.hash, generation);
        const createPayload: MessageCreateOptions = { ...payload, nonce, enforceNonce: true };
        if (quoted) {
          const channel = message.channel;
          if (!channel.isTextBased() || channel.isDMBased()) throw new Error("Expansion destination unavailable");
          response = await channel.send(createPayload);
        } else response = await message.reply(createPayload);
        if (session.failedDrafts.has(key)) {
          written = response;
          response = await edit(response);
        }
      }
      written = response;
      const record: ExpansionRecord = {
        source_message_id: message.id, expansion_key: key, response_message_id: response.id,
        quoted_channel_id: quoted?.channelId ?? null, quoted_message_id: quoted?.id ?? null,
        quoted_hash: quoted ? quotedHash(quoted) : null,
      };
      await this.repository.save(record);
      // 送信中に元投稿が消されたカードは残さない（下の catch で消す）
      if (session.deleted.has(message.id)) throw new Error("Expansion source was deleted");
      // 同じ描画での次の reply（完成形）が、新しいカードを作らずこのカードを編集するようにする
      session.records = [...session.records.filter((item) => item.expansion_key !== key), record];
      if (options?.retry) {
        session.failures.add(key);
      } else {
        session.failures.delete(key);
        session.drafts.delete(key);
      }
      return response;
    } catch (error) {
      if (error instanceof CyclicQuoteError) { session.seen.delete(key); throw error; }
      session.failures.add(key);
      if (written) {
        session.drafts.delete(key);
        // 削除した返信が同じ nonce で返されないよう、次の送信では別の nonce を使う
        const generationKey = nonceGenerationKey(message.id, key);
        this.nonceGenerations.set(generationKey, (this.nonceGenerations.get(generationKey) ?? 0) + 1);
        await written.delete().catch((cleanupError) => {
          this.ctx.log.warn({ err: String(cleanupError), messageId: written!.id }, "untracked expansion cleanup failed");
        });
      }
      throw error;
    }
  }

  async onCreate(message: Message): Promise<void> {
    if (this.stopped || !message.guildId || message.author?.bot) return;
    await this.serial(message.id, async () => {
      if (this.stopped) return;
      await this.renderSource(message, await this.repository.source(message.id));
    });
  }

  private async renderSource(message: Message, source?: ExpansionSource): Promise<void> {
    if (this.stopped || message.author?.bot) return;
    const records = source ? await this.repository.records(message.id) : [];
    const session: RenderSession = {
      source, hash: sourceHash(message), records,
      seen: new Set(), deleted: new Set(), failures: new Set(), drafts: new Map(), failedDrafts: new Set(),
      references: new Set(records.flatMap((record) => record.quoted_message_id ? [record.quoted_message_id] : [])),
    };
    this.sessions.set(message.id, session);
    try {
      await this.render(message);
      if (!session.source) return;
      // 引用だけが更新済みで本文のハッシュが最新でも、再試行が必要な失敗は未完了として残す。
      if (session.failures.size > 0) { await this.repository.markIncomplete(message.id); return; }
      if (session.deleted.size > 0 || new Date(session.source.expires_at).getTime() <= Date.now()) return;
      for (const record of session.records) {
        if (!session.seen.has(record.expansion_key)) await this.remove(record, session.source.channel_id);
      }
      await this.releaseEmbedsIfExternalRemoved(message, session);
      await this.repository.markRendered(message.id, session.hash);
    } catch (error) {
      // 最初の取得で失敗した引用も、期限内の定期確認で再試行する。
      if (!session.source) await this.repository.register(message);
      else if (session.failures.size > 0) await this.repository.markIncomplete(message.id).catch(() => undefined);
      throw error;
    } finally { this.sessions.delete(message.id); }
  }

  /** 外部リンクのカードを全て消した投稿は、抑制した公式 Embed を戻す（引用カードだけの場合は抑制していない）。 */
  private async releaseEmbedsIfExternalRemoved(message: Message, session: RenderSession): Promise<void> {
    const external = (key: string) => !key.startsWith("discord:");
    if (!this.releaseEmbeds || ![...session.records].some((record) => external(record.expansion_key))
      || [...session.seen].some(external)) return;
    try { await this.releaseEmbeds(message); }
    catch (error) { this.ctx.log.warn({ err: String(error), messageId: message.id }, "expansion embed restore failed"); }
  }

  private async refresh(source: ExpansionSource): Promise<void> {
    await this.serial(source.message_id, async () => {
      const active = await this.repository.source(source.message_id);
      if (this.stopped || !active) return;
      let message: Message;
      try { message = await this.fetchMessage(source.channel_id, source.message_id); }
      catch (error) {
        if (missingMessage(error)) { await this.removeSource(active); return; }
        throw error;
      }
      let changed = active.content_hash !== sourceHash(message);
      if (!changed) {
        for (const record of await this.repository.records(source.message_id)) {
          if (!record.quoted_message_id || !record.quoted_channel_id) continue;
          try {
            const quote = await this.fetchMessage(record.quoted_channel_id, record.quoted_message_id);
            if (quotedHash(quote) !== record.quoted_hash) changed = true;
          } catch (error) {
            if (!missingMessage(error)) throw error;
            await this.remove(record, source.channel_id);
          }
        }
      }
      if (changed) await this.renderSource(message, active);
    });
  }

  async onUpdate(message: { id: string }): Promise<void> {
    if (this.stopped) return;
    try {
      const rendering = [...this.sessions.entries()].filter(([, session]) => session.references.has(message.id));
      await this.pending.get(message.id)?.catch(() => undefined);
      for (const [id] of rendering) await this.pending.get(id)?.catch(() => undefined);
      const affected = new Map((await this.repository.affected(message.id)).map((source) => [source.message_id, source]));
      this.retryUpdates.delete(message.id);
      for (const [, session] of rendering) {
        if (session.source) affected.set(session.source.message_id, session.source);
      }
      const failures: unknown[] = [];
      for (const source of affected.values()) {
        try { await this.refresh(source); }
        catch (error) {
          failures.push(error);
          // 一時的な失敗は未完了にして毎時確認で取り戻す。循環引用は仕様上無視するので残さない。
          if (!(error instanceof CyclicQuoteError)) await this.repository.markIncomplete(source.message_id).catch(() => undefined);
        }
      }
      const failure = failures.find((error) => !(error instanceof CyclicQuoteError)) ?? failures[0];
      if (failure) throw failure;
    } catch (error) {
      if (!(error instanceof CyclicQuoteError)) this.retryUpdates.add(message.id);
      throw error;
    }
  }

  /** 追跡前の投稿が編集でリンクを得た場合に、新規投稿と同じ経路で展開する。 */
  async onUntrackedUpdate(message: Message): Promise<void> {
    if (this.stopped || !message.guildId || message.author?.bot) return;
    if (Date.now() - message.createdTimestamp >= EXPANSION_TTL_MS) return;
    await this.serial(message.id, async () => {
      if (this.stopped || await this.repository.source(message.id)) return;
      await this.renderSource(message);
    });
  }

  /** 描画中に元投稿が消されたら、完成（動画の順番待ちなど）を待たずに、出ているカードを消す。 */
  private async removeCardsOfDeletedSource(sourceId: string): Promise<void> {
    const session = this.sessions.get(sourceId);
    const channelId = session?.source?.channel_id;
    if (!session || !channelId) return;
    await Promise.all(session.records.map((record) => this.remove(record, channelId).catch((error: unknown) => {
      // 消せなかった分は、描画の完了後にもう一度消す
      this.ctx.log.warn({ err: String(error), messageId: record.response_message_id }, "expansion removal failed");
    })));
  }

  async onDelete(message: { id: string }): Promise<void> {
    if (this.stopped) return;
    try {
      await this.deleteMessage(message.id);
      this.retryDeletes.delete(message.id);
    } catch (error) {
      // 削除処理の一時的な失敗も、次の毎時確認でやり直す。
      this.retryDeletes.add(message.id);
      throw error;
    }
  }

  private async deleteMessage(messageId: string): Promise<void> {
    const inFlight = new Set<string>();
    if (this.pending.has(messageId)) inFlight.add(messageId);
    for (const [sourceId, session] of this.sessions) {
      if (sourceId === messageId || session.references.has(messageId)) {
        session.deleted.add(messageId);
        inFlight.add(sourceId);
      }
    }
    await this.removeCardsOfDeletedSource(messageId);
    const affected = await this.repository.affected(messageId, true);
    // register()/save() の完了前に届いた削除も、進行中の処理を待ってから探し直す。
    const ids = new Set([...affected.map((source) => source.message_id), ...inFlight]);
    const failures: unknown[] = [];
    for (const id of ids) {
      await this.serial(id, async () => {
        try {
          const source = await this.repository.source(id);
          if (!source) return;
          if (id === messageId) { await this.removeSource(source); return; }
          for (const record of await this.repository.records(id)) {
            if (record.quoted_message_id === messageId) await this.remove(record, source.channel_id);
            else if (record.response_message_id === messageId) await this.repository.forgetResponse(messageId);
          }
        } catch (error) {
          failures.push(error);
          await this.repository.markIncomplete(id).catch(() => undefined);
        }
      });
    }
    if (failures.length > 0) throw failures[0];
  }

  /** 起動時と、Discord の新しいセッションで全件を確認する。 */
  async reconcile(): Promise<void> {
    await this.requestReconcile(true);
  }

  /** 毎時の定期確認。期限切れの掃除と、未完了の投稿だけの確認を行う。 */
  async reconcileIncomplete(): Promise<void> {
    await this.requestReconcile(false);
  }

  private requestReconcile(full: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reconciling) {
      // 実行中の確認が終わったら、全件確認をもう一度実行する。
      if (full) this.fullReconcileRequested = true;
      return this.reconciling;
    }
    const run = (async () => {
      try {
        let runFull = full;
        do {
          this.fullReconcileRequested = false;
          await this.reconcileOnce(runFull);
          runFull = this.fullReconcileRequested;
        } while (!this.stopped && runFull);
      } finally {
        this.reconciling = undefined;
        this.fullReconcileRequested = false;
      }
    })();
    this.reconciling = run;
    return run;
  }

  private async reconcileOnce(full: boolean): Promise<void> {
    await this.repository.cleanup();
    await this.retryFailedEvents();
    let after = "";
    while (!this.stopped) {
      const sources = full ? await this.repository.page(after) : await this.repository.incompletePage(after);
      if (sources.length === 0) break;
      for (const source of sources) {
        if (this.stopped) return;
        try { await this.refresh(source); }
        catch (error) { this.ctx.log.warn({ err: String(error), messageId: source.message_id }, "expansion reconciliation failed"); }
      }
      after = sources[sources.length - 1]!.message_id;
    }
  }

  private async retryFailedEvents(): Promise<void> {
    for (const id of [...this.retryUpdates]) {
      if (this.stopped) return;
      this.retryUpdates.delete(id);
      try { await this.onUpdate({ id }); }
      catch (error) { this.ctx.log.warn({ err: String(error), messageId: id }, "expansion update retry failed"); }
    }
    for (const id of [...this.retryDeletes]) {
      if (this.stopped) return;
      this.retryDeletes.delete(id);
      try { await this.onDelete({ id }); }
      catch (error) { this.ctx.log.warn({ err: String(error), messageId: id }, "expansion delete retry failed"); }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.pending.values(), ...(this.reconciling ? [this.reconciling] : [])]);
  }
}
