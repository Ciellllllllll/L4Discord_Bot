import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PgQueryable } from "../../core/db/postgres.js";
import type { YouTubeFeedEntry } from "./youtubeRss.js";

export type YouTubeWatchSubscription = {
  id: string;
  guildId: string;
  youtubeChannelId: string;
  sourceUrl: string;
  discordChannelId: string;
  enabled: boolean;
  lastError: string | null;
  updatedAt: string;
};

export type YouTubeVideoCacheReferenceRecoveryCandidate = {
  subscriptionId: string;
  guildId: string;
  discordChannelId: string;
  discordMessageId: string;
  entry: YouTubeFeedEntry;
};

// 公開待ち・送信失敗の動画。createdAt は最初に保存した時刻。
export type YouTubeWatcherRetryablePost = YouTubeFeedEntry & { createdAt: string };

export function toUnnotifiedEntries<T extends { videoId: string; publishedAt: string }>(entries: T[], sentVideoIds: Set<string>): T[] {
  return entries.filter((entry) => !sentVideoIds.has(entry.videoId)).sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
}

export async function ensurePostgresYouTubeWatcherSchema(pool: PgQueryable): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS youtube_watch_subscriptions (
      id text PRIMARY KEY, guild_id text NOT NULL, youtube_channel_id text NOT NULL, source_url text NOT NULL,
      discord_channel_id text NOT NULL, enabled boolean NOT NULL DEFAULT true, last_error text,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (guild_id, youtube_channel_id, discord_channel_id)
    );
    CREATE INDEX IF NOT EXISTS idx_youtube_watch_subscriptions_enabled ON youtube_watch_subscriptions (enabled, guild_id);
    CREATE TABLE IF NOT EXISTS youtube_watch_posts (
      subscription_id text NOT NULL REFERENCES youtube_watch_subscriptions(id) ON DELETE CASCADE,
      video_id text NOT NULL, title text NOT NULL, channel_title text NOT NULL, published_at timestamptz NOT NULL,
      video_url text NOT NULL, thumbnail_url text, discord_message_id text, status text NOT NULL, error_message text,
      durable_media_url text, media_finalized_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (subscription_id, video_id)
    );
  `);
}

export async function migratePostgresYouTubeWatcherDurableMedia(pool: PgQueryable): Promise<void> {
  await ensurePostgresYouTubeWatcherSchema(pool);
  await pool.query(`
    ALTER TABLE youtube_watch_posts ADD COLUMN IF NOT EXISTS durable_media_url text;
    ALTER TABLE youtube_watch_posts ADD COLUMN IF NOT EXISTS media_finalized_at timestamptz;
  `);
}

// youtube_watch_subscriptions から読み込む行のうち、変換に使う列。
type YouTubeWatchSubscriptionRow = {
  id: string;
  guild_id: string;
  youtube_channel_id: string;
  source_url: string;
  discord_channel_id: string;
  enabled: boolean;
  last_error: string | null;
  updated_at: Date;
};

function mapSubscription(row: YouTubeWatchSubscriptionRow): YouTubeWatchSubscription {
  return { id: row.id, guildId: row.guild_id, youtubeChannelId: row.youtube_channel_id, sourceUrl: row.source_url, discordChannelId: row.discord_channel_id, enabled: row.enabled, lastError: row.last_error, updatedAt: new Date(row.updated_at).toISOString() };
}

type YouTubeWatchPostRow = {
  subscription_id: string;
  video_id: string;
  title: string;
  channel_title: string;
  published_at: Date | string;
  video_url: string;
  thumbnail_url: string | null;
  status: string;
  created_at: Date | string;
};

export type YouTubeWatcherSubscriptionPostState = {
  history: { sent: Set<string>; failed: Set<string> };
  retryablePosts: YouTubeWatcherRetryablePost[];
};

function mapRetryablePost(row: YouTubeWatchPostRow): YouTubeWatcherRetryablePost {
  return {
    videoId: row.video_id,
    title: row.title,
    channelTitle: row.channel_title,
    publishedAt: new Date(row.published_at).toISOString(),
    videoUrl: row.video_url,
    thumbnailUrl: row.thumbnail_url,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export class PostgresYouTubeWatcherRepository {
  constructor(private readonly pool: Pool | PoolClient) {}

  async add(input: Omit<YouTubeWatchSubscription, "id" | "enabled" | "lastError" | "updatedAt">): Promise<YouTubeWatchSubscription> {
    const id = randomUUID();
    const result = await this.pool.query(`
      INSERT INTO youtube_watch_subscriptions (id, guild_id, youtube_channel_id, source_url, discord_channel_id, enabled)
      VALUES ($1, $2, $3, $4, $5, true)
      ON CONFLICT (guild_id, youtube_channel_id, discord_channel_id) DO UPDATE
      SET source_url = EXCLUDED.source_url, enabled = true, last_error = NULL, updated_at = CURRENT_TIMESTAMP
      RETURNING *`, [id, input.guildId, input.youtubeChannelId, input.sourceUrl, input.discordChannelId]);
    return mapSubscription(result.rows[0]);
  }

  async disable(guildId: string, youtubeChannelId: string, discordChannelId: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE youtube_watch_subscriptions SET enabled = false, updated_at = CURRENT_TIMESTAMP WHERE guild_id = $1 AND youtube_channel_id = $2 AND discord_channel_id = $3 AND enabled = true", [guildId, youtubeChannelId, discordChannelId]);
    return (result.rowCount ?? 0) > 0;
  }

  // 有効な監視を先に並べる。updated_at は毎分の監視では動かないため、有効・無効の並びには使えない
  async list(guildId: string, enabledOnly = false): Promise<YouTubeWatchSubscription[]> {
    const result = await this.pool.query(`SELECT * FROM youtube_watch_subscriptions WHERE guild_id = $1 ${enabledOnly ? "AND enabled = true" : ""} ORDER BY enabled DESC, updated_at DESC`, [guildId]);
    return result.rows.map(mapSubscription);
  }

  /**
   * 購読ごとの投稿状態をまとめて1回の SELECT で読み込む。
   * pending / sent は通知済み、failed は通知失敗、failed / deferred は再試行対象として返す。
   * 送信中（pending）は二重送信を避けるため通知済みとして扱う。
   * 投稿が0件の購読にも空の状態を返す。
   */
  async loadSubscriptionPostStates(
    subscriptionIds: readonly string[],
  ): Promise<Map<string, YouTubeWatcherSubscriptionPostState>> {
    // 投稿が0件の購読でも参照できるよう、全購読分の空の状態を先に用意する
    const states = new Map<string, YouTubeWatcherSubscriptionPostState>();
    for (const subscriptionId of subscriptionIds) {
      states.set(subscriptionId, {
        history: { sent: new Set(), failed: new Set() },
        retryablePosts: [],
      });
    }
    if (subscriptionIds.length === 0) {
      return states;
    }

    const result = await this.pool.query<YouTubeWatchPostRow>(
      `SELECT subscription_id, video_id, title, channel_title, published_at, video_url, thumbnail_url, status, created_at
      FROM youtube_watch_posts WHERE subscription_id = ANY($1::text[])
      ORDER BY subscription_id ASC, published_at ASC`,
      [subscriptionIds],
    );
    // DB の行を、購読ごとの状態へ振り分ける
    for (const row of result.rows) {
      const state = states.get(row.subscription_id);
      if (!state) {
        continue;
      }
      if (row.status === "pending" || row.status === "sent") {
        state.history.sent.add(row.video_id);
      } else if (row.status === "failed") {
        state.history.failed.add(row.video_id);
        state.retryablePosts.push(mapRetryablePost(row));
      } else if (row.status === "deferred") {
        state.retryablePosts.push(mapRetryablePost(row));
      }
    }
    return states;
  }

  async savePost(subscriptionId: string, entry: YouTubeFeedEntry, input: { status: "pending" | "sent" | "failed" | "deferred"; messageId?: string | null; error?: string | null; durableMediaUrl?: string | null }): Promise<void> {
    await this.pool.query(`INSERT INTO youtube_watch_posts (subscription_id, video_id, title, channel_title, published_at, video_url, thumbnail_url, discord_message_id, status, error_message, durable_media_url, media_finalized_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $11::text IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END)
      ON CONFLICT (subscription_id, video_id) DO UPDATE SET title = EXCLUDED.title, channel_title = EXCLUDED.channel_title, published_at = EXCLUDED.published_at, video_url = EXCLUDED.video_url, thumbnail_url = EXCLUDED.thumbnail_url, discord_message_id = COALESCE(EXCLUDED.discord_message_id, youtube_watch_posts.discord_message_id), status = EXCLUDED.status, error_message = EXCLUDED.error_message, durable_media_url = COALESCE(EXCLUDED.durable_media_url, youtube_watch_posts.durable_media_url), media_finalized_at = COALESCE(EXCLUDED.media_finalized_at, youtube_watch_posts.media_finalized_at), updated_at = CURRENT_TIMESTAMP`,
      [subscriptionId, entry.videoId, entry.title, entry.channelTitle, entry.publishedAt, entry.videoUrl, entry.thumbnailUrl, input.messageId ?? null, input.status, input.error ?? null, input.durableMediaUrl ?? null]);
  }

  async listVideoCacheReferenceRecoveryCandidates(limit: number): Promise<YouTubeVideoCacheReferenceRecoveryCandidate[]> {
    const result = await this.pool.query(`
      SELECT p.subscription_id, s.guild_id, s.discord_channel_id, p.discord_message_id, p.video_id, p.title,
        p.channel_title, p.published_at, p.video_url, p.thumbnail_url
      FROM youtube_watch_posts p
      JOIN youtube_watch_subscriptions s ON s.id = p.subscription_id
      WHERE p.status = 'pending' AND p.discord_message_id IS NOT NULL
        AND p.error_message = 'youtube_video_cache_reference_recovery_pending'
      ORDER BY p.updated_at ASC
      LIMIT $1
    `, [limit]);
    return result.rows.map((row) => ({
      subscriptionId: row.subscription_id as string,
      guildId: row.guild_id as string,
      discordChannelId: row.discord_channel_id as string,
      discordMessageId: row.discord_message_id as string,
      entry: {
        videoId: row.video_id as string,
        title: row.title as string,
        channelTitle: row.channel_title as string,
        publishedAt: new Date(row.published_at).toISOString(),
        videoUrl: row.video_url as string,
        thumbnailUrl: row.thumbnail_url as string | null,
      },
    }));
  }

  // 毎分の監視で同じ値を書き直さないよう、エラー内容が変わったときだけ行を更新する。
  // 監視中に add() が last_error を消すこともあるため、読み込み済みの値ではなくDB上の値と比べる
  async setError(subscriptionId: string, error: string | null): Promise<void> {
    await this.pool.query("UPDATE youtube_watch_subscriptions SET last_error = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND last_error IS DISTINCT FROM $1", [error, subscriptionId]);
  }

}
