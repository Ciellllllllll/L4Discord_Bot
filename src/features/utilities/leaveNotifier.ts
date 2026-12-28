import { CyclicQuoteError, type ExpansionReply } from "../linkPreviews/shared/linkExpansionTracker.js";
import { MARKDOWN_TRIM_TAIL_CHARS, stripUrlTail } from "../linkPreviews/shared/urlUtils.js";
import { ComponentCardBuilder, componentCardsPayload, type ComponentCardsPayload } from "../../core/componentCard.js";
import {
  AttachmentFlags,
  ChannelType,
  ComponentType,
  EmbedType,
  MessageFlags,
  PermissionFlagsBits,
  type APIEmbed,
  type APIMediaGalleryComponent,
  type APIMessageComponent,
  type APIMessageTopLevelComponent,
  type APIUnfurledMediaItem,
  type Attachment,
  type GuildMember,
  type Message,
  type PartialGuildMember,
} from "discord.js";
import type { CoreDeps } from "../../core/deps.js";
import { getGuildSettingsData } from "../../core/guildSettings.js";
import { looksLikePrefixCommandLine } from "../../core/commandLike.js";
import { SPOILER_TEXT_RE, truncateKeepingSpoiler } from "../../core/spoilerText.js";

// LeaveNotifier が使う依存。
type LeaveNotifierDeps = Pick<CoreDeps, "config" | "db" | "log" | "client">;

/** 引用カードに写す中身。通常の投稿と、転送された投稿の両方が持つ項目だけを使う。 */
type QuoteContent = Pick<Message, "content" | "embeds" | "attachments" | "components" | "flags">;

const MESSAGE_LINK_RE =
  /https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/g;
const MAX_EXPANDED_EMBEDS = 10;
const MAX_GALLERY_ITEMS = 10;
/**
 * 動画ファイルそのもの。
 * YouTube などの Embed の video は再生ページの URL なので、メディアとして表示できない。
 */
const VIDEO_FILE_URL_RE = /^https:\/\/[^?#]+\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i;
const SPOILER_FILE_PREFIX = "SPOILER_";
const FORWARDED_LABEL = "-# ↪ 転送されたメッセージ";
const MEDIA_FILE_NAME_RE = /\.(?:png|jpe?g|gif|webp|avif|mp4|webm|mov|m4v)$/i;

function isMissingQuoteResource(error: unknown): boolean {
  return [10003, 10004, 10007, 10008, 10013].includes(Number((error as { code?: unknown })?.code));
}

function ignoreMissingQuoteResource(error: unknown): null {
  if (isMissingQuoteResource(error)) return null;
  throw error;
}

// メンバー退出通知は `MOD_LOG_CHANNEL_ID`（.env）だけへ送信する。
// 共通の代替順（LOG_CHANNEL_ID → LOGGER_CHANNEL_ID）へフォールバックすると、
// MOD_LOG_CHANNEL_ID が未設定の環境で今まで送られていなかった通知が送られ始めるため、代替は見ない。

type MessageLinkExpansionPayload = ComponentCardsPayload & {
  allowedMentions: { parse: []; repliedUser: false };
};

function truncateText(value: string | null | undefined, max: number): string | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  return truncateKeepingSpoiler(text, max, "…");
}

function quoteMediaUrl(media: APIUnfurledMediaItem, message: QuoteContent): string | null {
  const attachment = media.url.startsWith("attachment://")
    ? message.attachments.get(media.attachment_id ?? "") ??
      message.attachments.find((item) => item.name === media.url.slice("attachment://".length))
    : null;
  try {
    const url = new URL(attachment?.url ?? (media.url.startsWith("attachment://") ? media.proxy_url ?? "" : media.url));
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function copyQuoteComponents(
  components: readonly APIMessageComponent[],
  message: QuoteContent,
  budget = { components: 40, text: 4000 },
): APIMessageTopLevelComponent[] {
  const copied: APIMessageTopLevelComponent[] = [];
  for (const component of components) {
    if (budget.components <= 0) break;
    switch (component.type) {
      case ComponentType.TextDisplay: {
        const content = budget.text > 0 ? truncateText(component.content, budget.text) : null;
        if (!content) break;
        budget.components--;
        budget.text -= content.length;
        copied.push({ type: ComponentType.TextDisplay, content });
        break;
      }
      case ComponentType.Container: {
        budget.components--;
        const children = copyQuoteComponents(component.components, message, budget)
          .filter((child) => child.type !== ComponentType.Container);
        if (children.length) {
          copied.push({ type: ComponentType.Container, spoiler: component.spoiler, components: children });
        } else {
          budget.components++;
        }
        break;
      }
      case ComponentType.Section: {
        const thumbnail = component.accessory.type === ComponentType.Thumbnail ? component.accessory : null;
        const url = thumbnail ? quoteMediaUrl(thumbnail.media, message) : null;
        const withThumbnail = url && budget.components >= 3;
        if (withThumbnail) budget.components -= 2;
        const children = copyQuoteComponents(component.components, message, budget)
          .filter((child) => child.type === ComponentType.TextDisplay);
        if (withThumbnail && children.length) {
          copied.push({
            type: ComponentType.Section,
            components: children,
            accessory: { type: ComponentType.Thumbnail, media: { url }, description: thumbnail?.description, spoiler: thumbnail?.spoiler },
          });
        } else {
          if (withThumbnail) budget.components += 2;
          copied.push(...children);
        }
        break;
      }
      case ComponentType.MediaGallery: {
        const items = component.items.flatMap((item) => {
          const url = quoteMediaUrl(item.media, message);
          return url ? [{ media: { url }, description: item.description, spoiler: item.spoiler }] : [];
        });
        if (items.length) {
          budget.components--;
          copied.push({ type: ComponentType.MediaGallery, items });
        }
        break;
      }
      case ComponentType.File: {
        const url = quoteMediaUrl(component.file, message);
        if (!url) break;
        // File components require a new upload; quote the original attachment URL instead.
        const content = component.spoiler ? `||<${url}>||` : `<${url}>`;
        if (content.length > budget.text) break;
        budget.components--;
        budget.text -= content.length;
        copied.push({ type: ComponentType.TextDisplay, content });
        break;
      }
      case ComponentType.Separator:
        budget.components--;
        copied.push({ type: ComponentType.Separator, divider: component.divider, spacing: component.spacing });
        break;
    }
  }
  return copied;
}

function copyMessageEmbed(raw: APIEmbed): ComponentCardBuilder | null {
  const embed = new ComponentCardBuilder();
  let used = false;

  const title = truncateText(raw.title, 256);
  if (title) {
    embed.setTitle(title);
    used = true;
  }
  if (raw.url) embed.setURL(raw.url);

  const description = truncateText(raw.description, 4096);
  if (description) {
    embed.setDescription(description);
    used = true;
  }

  if (raw.timestamp) embed.setTimestamp(new Date(raw.timestamp));
  // 画像や動画への直リンクは、本体が image ではなく thumbnail や video に入っている。
  // 記事や投稿のカードは外部サイトの動画を読み込めないことがあるので、画像があれば画像を使う。
  const hasText = Boolean(title || description);
  const hasImage = Boolean(raw.thumbnail?.url || raw.image?.url);
  const prefersImage = raw.type !== EmbedType.GIFV && hasText && hasImage;
  const isVideoFile = Boolean(raw.video?.url && VIDEO_FILE_URL_RE.test(raw.video.url));
  const videoUrl = isVideoFile && !prefersImage ? raw.video?.url : undefined;
  const linkedImageUrl = raw.type === EmbedType.Image ? raw.thumbnail?.url : undefined;
  const mediaUrl = videoUrl ?? raw.image?.url ?? linkedImageUrl;

  if (mediaUrl) {
    embed.setImage(mediaUrl);
    used = true;
  }
  if (raw.thumbnail?.url && raw.thumbnail.url !== mediaUrl && !videoUrl) {
    embed.setThumbnail(raw.thumbnail.url);
    used = true;
  }
  if (raw.author?.name) {
    embed.setAuthor({
      name: truncateText(raw.author.name, 256) ?? raw.author.name,
      iconURL: raw.author.icon_url,
      url: raw.author.url,
    });
    used = true;
  }
  if (raw.footer?.text) {
    embed.setFooter({
      text: truncateText(raw.footer.text, 2048) ?? raw.footer.text,
      iconURL: raw.footer.icon_url,
    });
    used = true;
  }
  if (Array.isArray(raw.fields) && raw.fields.length > 0) {
    embed.addFields(raw.fields.slice(0, 25).map((field) => ({
      name: truncateText(field.name, 256) ?? "-",
      value: truncateText(field.value, 1024) ?? "-",
      inline: field.inline,
    })));
    used = true;
  }

  return used ? embed : null;
}

function buildMessageLinkHeaderEmbed(
  targetMessage: Message,
  forwarded: QuoteContent | undefined,
  channelName: string,
): ComponentCardBuilder {
  const content = truncateText((forwarded ?? targetMessage).content, 4096);
  const embed = new ComponentCardBuilder()
    .setURL(targetMessage.url)
    .setTimestamp(targetMessage.createdAt)
    .setAuthor({
      name:
        targetMessage.member?.displayName ??
        targetMessage.author?.username ??
        "Unknown",
      iconURL: targetMessage.author?.displayAvatarURL() ?? undefined,
    })
    .setFooter({ text: `${channelName || "channel"} による引用` });

  if (forwarded) {
    // 転送した人の発言に見えないように、転送であることを本文の前に示す。
    embed.setDescription([FORWARDED_LABEL, content].filter(Boolean).join("\n"));
  } else if (content) {
    embed.setDescription(content);
  } else if (targetMessage.embeds.length === 0 && targetMessage.attachments.size === 0 && targetMessage.components.length === 0) {
    embed.setDescription("(本文なし)");
  }

  return embed;
}

/** 書き方の違う同じ URL を比べられるように、表記を揃える。 */
function normalizeUrl(value: string): string {
  return URL.parse(value)?.href ?? value;
}

/** 本文に書かれた URL を、末尾の括弧や句読点を除いて取り出す。 */
function extractUrls(text: string): string[] {
  return (text.match(/https?:\/\/[^\s<>|]+/gi) ?? [])
    .map((url) => normalizeUrl(stripUrlTail(url, MARKDOWN_TRIM_TAIL_CHARS)));
}

/** Embed が指す URL（リンク先・動画・画像）をすべて取り出す。 */
function collectEmbedUrls(raw: APIEmbed): string[] {
  return [raw.url, raw.video?.url, raw.image?.url, raw.thumbnail?.url]
    .flatMap((url) => url ? [normalizeUrl(url)] : []);
}

/**
 * 本文で || に囲まれたリンクの Embed。Discord は Embed ごと隠して表示する。
 * Embed の URL は本文と書き方が変わることがある（youtu.be など）。対応する Embed が見つからない
 * 隠しリンクがあれば、どのリンクのものか分からない Embed も隠す。
 */
function findSpoilerEmbeds(content: string, sourceEmbeds: readonly APIEmbed[]): Set<APIEmbed> {
  // 本文のリンクを、隠されたものと見えているものに分ける。
  const spoilerTexts = [...content.matchAll(SPOILER_TEXT_RE)].map((match) => match[1]!);
  const hiddenUrls = new Set(spoilerTexts.flatMap(extractUrls));
  const visibleUrls = new Set(extractUrls(content.replace(SPOILER_TEXT_RE, " ")));

  // 対応する Embed が見つからない隠しリンクがあるか調べる。
  const knownUrls = new Set(sourceEmbeds.flatMap(collectEmbedUrls));
  const hasUnmatchedLink = [...hiddenUrls].some((url) => !knownUrls.has(url));

  // 隠す Embed を選ぶ。
  return new Set(sourceEmbeds.filter((raw) => {
    const urls = collectEmbedUrls(raw);
    const isHidden = urls.some((url) => hiddenUrls.has(url));
    const isVisible = urls.some((url) => visibleUrls.has(url));
    return isHidden || (hasUnmatchedLink && !isVisible);
  }));
}

/** 写真か動画として表示できる添付か。 */
function isMediaAttachment({ contentType, name, flags }: Attachment): boolean {
  // スレッド一覧用のサムネイルは、元の投稿には表示されない。
  if (flags.has(AttachmentFlags.IsThumbnail)) {
    return false;
  }

  // 種類が届かない添付は、拡張子で判断する。
  return contentType
    ? /^(?:image\/(?!svg)|video\/)/i.test(contentType)
    : MEDIA_FILE_NAME_RE.test(name);
}

/**
 * 投稿に直接添付された写真と動画。
 * Components V2 の投稿では添付をコンポーネントが表示するので、重ねて出さない。
 */
function buildAttachmentGallery(message: QuoteContent): APIMediaGalleryComponent | null {
  if (message.flags.has(MessageFlags.IsComponentsV2)) {
    return null;
  }

  const items = [...message.attachments.values()]
    .filter(isMediaAttachment)
    .slice(0, MAX_GALLERY_ITEMS)
    .map((attachment) => ({
      media: { url: attachment.url },
      description: attachment.description ?? undefined,
      spoiler: attachment.spoiler || attachment.name.startsWith(SPOILER_FILE_PREFIX),
    }));
  return items.length > 0 ? { type: ComponentType.MediaGallery, items } : null;
}

export function buildMessageLinkExpansionPayload(
  targetMessage: Message,
  channelName: string,
): MessageLinkExpansionPayload {
  // 転送の投稿は自身の本文や添付が空で、中身は messageSnapshots に入っている。
  const forwarded = targetMessage.messageSnapshots.first();
  const source: QuoteContent = forwarded ?? targetMessage;

  const cards: ComponentCardBuilder[] = [];
  const spoilerCards = new Set<number>();
  cards.push(buildMessageLinkHeaderEmbed(targetMessage, forwarded, channelName));

  // Embed をカードに写し、隠すカードの位置を覚える。
  const sourceEmbeds = source.embeds.map((embed) => embed.toJSON());
  const spoilerEmbeds = findSpoilerEmbeds(source.content, sourceEmbeds);
  for (const raw of sourceEmbeds) {
    if (cards.length >= MAX_EXPANDED_EMBEDS) break;
    const copied = copyMessageEmbed(raw);
    if (!copied) {
      continue;
    }
    if (spoilerEmbeds.has(raw)) {
      spoilerCards.add(cards.length);
    }
    cards.push(copied);
  }

  const payload = componentCardsPayload(cards);
  for (const [index, component] of payload.components.entries()) {
    if (component.type === ComponentType.Container && spoilerCards.has(index)) {
      component.spoiler = true;
    }
  }

  // 添付の写真と動画は、本文のカードに入れる。
  const gallery = buildAttachmentGallery(source);
  const header = payload.components[0];
  if (gallery && header?.type === ComponentType.Container) {
    header.components.push(gallery);
  }

  return {
    ...payload,
    components: copyQuoteComponents([
      ...payload.components,
      ...source.components.map((component) => component.toJSON()),
    ], source),
    allowedMentions: { parse: [], repliedUser: false },
  };
}

export async function sendMemberLeaveEmbed(
  ctx: LeaveNotifierDeps,
  member: GuildMember | PartialGuildMember,
): Promise<void> {
  if (member.partial) {
    const loaded = await member.fetch().catch(() => null);
    if (!loaded) return;
    return sendMemberLeaveEmbed(ctx, loaded);
  }

  const chId = ctx.config.MOD_LOG_CHANNEL_ID?.trim();
  if (!chId) {
    return;
  }

  let channel = ctx.client.channels.cache.get(chId);
  if (channel === undefined) {
    const fetched = await ctx.client.channels.fetch(chId).catch(() => null);
    channel = fetched ?? undefined;
  }

  if (!channel?.isTextBased() || channel.isDMBased()) {
    return;
  }

  const embed = new ComponentCardBuilder()
    .setTitle("メンバーが退出しました")
    .setDescription(
      `${member} (${member.user?.username ?? member.displayName}) がサーバーを抜けました。`,
    )
    .setThumbnail(member.displayAvatarURL());

  await channel.send({ ...componentCardsPayload([embed]) }).catch((err: unknown) => {
    ctx.log.warn({ err: String(err) }, "leave notifier channel.send failed");
  });
}

export class LeaveNotifierMessageHandler {
  constructor(private readonly ctx: LeaveNotifierDeps, private readonly replyExpansion?: ExpansionReply) {}

  hasLinks(message: Message): boolean {
    return Boolean(message.guildId && !message.author?.bot && !looksLikePrefixCommandLine(message.content)
      && message.content.match(MESSAGE_LINK_RE)?.length);
  }

  async onMessage(message: Message): Promise<void> {
    if (message.author?.bot) {
      return;
    }
    if (!message.guild) {
      return;
    }
    if (looksLikePrefixCommandLine(message.content)) {
      return;
    }
    const matches = [...String(message.content || "").matchAll(MESSAGE_LINK_RE)];
    if (matches.length === 0) return;

    const s = await getGuildSettingsData(this.ctx.db, message.guild.id);
    if (s.auto_reply_excluded_channel_ids?.includes(message.channelId)) {
      return;
    }

    for (const [index, m] of matches.entries()) {
      const guildId = m[1]!;
      const channelId = m[2]!;
      const messageId = m[3]!;
      const sourceGuild = this.ctx.client.guilds.cache.get(guildId);
      if (!sourceGuild) continue;
      try {
        const fetchedChannel = await this.ctx.client.channels.fetch(channelId);
        if (!fetchedChannel?.isTextBased() || fetchedChannel.isDMBased() || fetchedChannel.guildId !== guildId) {
          continue;
        }
        const sourceMember = await sourceGuild.members.fetch(message.author.id).catch(ignoreMissingQuoteResource);
        if (!sourceMember) continue;
        const sourcePerms = fetchedChannel.permissionsFor(sourceMember);
        if (!sourcePerms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
          continue;
        }
        if (fetchedChannel.type === ChannelType.PrivateThread && !sourcePerms.has(PermissionFlagsBits.ManageThreads)) {
          const threadMember = await fetchedChannel.members.fetch(sourceMember.id).catch(ignoreMissingQuoteResource);
          if (!threadMember) continue;
        }
        const botMember = sourceGuild.members.me ?? await sourceGuild.members.fetchMe();
        if (!fetchedChannel.permissionsFor(botMember)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
          continue;
        }

        // 添付ファイルの URL には期限があるので、キャッシュを使わず取り直す。
        const targetMessage = await fetchedChannel.messages.fetch({
          message: messageId,
          force: true,
        });

        const payload = buildMessageLinkExpansionPayload(
          targetMessage,
          "name" in fetchedChannel ? fetchedChannel.name : "channel",
        );

        const replyCh = message.channel;
        if (!replyCh.isTextBased() || replyCh.isDMBased()) {
          continue;
        }
        if (this.replyExpansion) await this.replyExpansion(message, `discord:${index}`, payload, targetMessage);
        else await replyCh.send(payload);
      } catch (err) {
        this.ctx.log.warn({ err: String(err) }, "message link fetch failed");
        if (this.replyExpansion && !(err instanceof CyclicQuoteError) && !isMissingQuoteResource(err)) throw err;
      }
    }
  }
}
