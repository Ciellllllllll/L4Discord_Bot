import type { PgQueryable } from "../../core/db/postgres.js";
import type { OpenLeak } from "./modelTrackerReleases.js";
import type { TrackedModel } from "./modelTrackerTypes.js";

// サーバーごとの通知設定。vendorRoles は「会社 ID → メンションするロール ID」。
export type ModelTrackerSetting = {
  guildId: string;
  channelId: string;
  vendorRoles: Map<string, string>;
};

/**
 * AI モデル追跡のテーブルを作る。
 * - model_tracker_settings: サーバーごとの通知先チャンネル
 * - model_tracker_vendor_roles: サーバー・会社ごとのメンションするロール
 * - model_tracker_sources: 初回の取得（既存モデルの記録）を済ませた情報源
 * - model_tracker_models: 一度でも見つけたモデル。情報源をまたいで1モデル1行にし、通知を1回に限る
 */
export async function ensurePostgresModelTrackerSchema(pool: PgQueryable): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS model_tracker_settings (
      guild_id text PRIMARY KEY,
      channel_id text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS model_tracker_vendor_roles (
      guild_id text NOT NULL,
      vendor text NOT NULL,
      role_id text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (guild_id, vendor)
    );
    CREATE TABLE IF NOT EXISTS model_tracker_sources (
      source_id text PRIMARY KEY,
      baseline_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS model_tracker_models (
      model_key text PRIMARY KEY,
      vendor text NOT NULL,
      model_id text NOT NULL,
      source_id text NOT NULL,
      first_seen_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

/**
 * LEAK の後の「正式公開」を、LEAK の投稿への返信で知らせるための保存先を足す。
 * - model_tracker_models.released_at: LEAK で見つけたモデルの正式公開を知らせた時刻（まだなら NULL）
 * - model_tracker_leak_messages: LEAK を知らせた投稿。返信先に使う
 */
export async function migratePostgresModelTrackerReleases(pool: PgQueryable): Promise<void> {
  await pool.query(`
    ALTER TABLE model_tracker_models ADD COLUMN IF NOT EXISTS released_at timestamptz;
    CREATE TABLE IF NOT EXISTS model_tracker_leak_messages (
      guild_id text NOT NULL,
      model_key text NOT NULL,
      channel_id text NOT NULL,
      message_id text NOT NULL,
      PRIMARY KEY (guild_id, model_key)
    );
  `);
}

export class PostgresModelTrackerRepository {
  constructor(private readonly pool: PgQueryable) {}

  /** 通知先チャンネルを設定する。設定済みなら置き換える。 */
  async setChannel(guildId: string, channelId: string): Promise<void> {
    await this.pool.query(`
      INSERT INTO model_tracker_settings (guild_id, channel_id) VALUES ($1, $2)
      ON CONFLICT (guild_id) DO UPDATE
      SET channel_id = EXCLUDED.channel_id, updated_at = CURRENT_TIMESTAMP
    `, [guildId, channelId]);
  }

  /** 通知を止める。ロールの設定は、再開したときのために残す。 */
  async disable(guildId: string): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM model_tracker_settings WHERE guild_id = $1",
      [guildId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** 会社ごとのロールを設定する。roleId が null なら解除する。 */
  async setVendorRole(guildId: string, vendor: string, roleId: string | null): Promise<void> {
    if (roleId === null) {
      await this.pool.query(
        "DELETE FROM model_tracker_vendor_roles WHERE guild_id = $1 AND vendor = $2",
        [guildId, vendor],
      );
      return;
    }
    await this.pool.query(`
      INSERT INTO model_tracker_vendor_roles (guild_id, vendor, role_id) VALUES ($1, $2, $3)
      ON CONFLICT (guild_id, vendor) DO UPDATE
      SET role_id = EXCLUDED.role_id, updated_at = CURRENT_TIMESTAMP
    `, [guildId, vendor, roleId]);
  }

  /** サーバーのロール設定。通知を止めていても見られるよう、通知先とは別に読む。 */
  async getVendorRoles(guildId: string): Promise<Map<string, string>> {
    const result = await this.pool.query<{ vendor: string; role_id: string }>(
      "SELECT vendor, role_id FROM model_tracker_vendor_roles WHERE guild_id = $1",
      [guildId],
    );
    return new Map(result.rows.map((row) => [row.vendor, row.role_id]));
  }

  async getChannelId(guildId: string): Promise<string | null> {
    const result = await this.pool.query<{ channel_id: string }>(
      "SELECT channel_id FROM model_tracker_settings WHERE guild_id = $1",
      [guildId],
    );
    return result.rows[0]?.channel_id ?? null;
  }

  /** 通知先を設定しているすべてのサーバーの設定。 */
  async listSettings(): Promise<ModelTrackerSetting[]> {
    const result = await this.pool.query<{ guild_id: string; channel_id: string }>(
      "SELECT guild_id, channel_id FROM model_tracker_settings ORDER BY guild_id",
    );
    const settings: ModelTrackerSetting[] = [];
    for (const row of result.rows) {
      settings.push({
        guildId: row.guild_id,
        channelId: row.channel_id,
        vendorRoles: await this.getVendorRoles(row.guild_id),
      });
    }
    return settings;
  }

  /**
   * 情報源から見えたモデルを記録し、どの情報源でもまだ見ていなかったモデルだけを返す。
   * その情報源の初回の取得では、既存のモデルがすべて新着扱いにならないよう、記録だけして空を返す。
   */
  async recordSourceModels(
    sourceId: string,
    models: readonly TrackedModel[],
  ): Promise<TrackedModel[]> {
    // 初回かどうかを確かめる
    const isFirstFetch = !(await this.hasBaseline(sourceId));

    // まだ記録の無いモデルだけが挿入され、RETURNING で返る（ON CONFLICT DO NOTHING）
    const inserted = await this.pool.query<{ model_key: string }>(`
      INSERT INTO model_tracker_models (model_key, vendor, model_id, source_id)
      SELECT model.key, model.vendor, model.model_id, $4::text
      FROM unnest($1::text[], $2::text[], $3::text[]) AS model(key, vendor, model_id)
      ON CONFLICT (model_key) DO NOTHING
      RETURNING model_key
    `, [
      models.map((model) => model.key),
      models.map((model) => model.vendor),
      models.map((model) => model.modelId),
      sourceId,
    ]);

    // 初回はモデルを記録し終えてから印を付ける（途中で失敗しても、次回もう一度初回として扱う）
    if (isFirstFetch) {
      await this.pool.query(
        `INSERT INTO model_tracker_sources (source_id) VALUES ($1)
         ON CONFLICT (source_id) DO NOTHING`,
        [sourceId],
      );
      return [];
    }

    const insertedKeys = new Set(inserted.rows.map((row) => row.model_key));
    return models.filter((model) => insertedKeys.has(model.key));
  }

  /** その情報源の初回の取得（既存モデルの記録）が済んでいるか。 */
  async hasBaseline(sourceId: string): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT 1 FROM model_tracker_sources WHERE source_id = $1",
      [sourceId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** LEAK の情報源で最初に見つけ、まだ正式公開を知らせていないモデル。 */
  async listOpenLeaks(leakSourceIds: readonly string[]): Promise<OpenLeak[]> {
    const result = await this.pool.query<{
      model_key: string;
      vendor: string;
      model_id: string;
      source_id: string;
    }>(
      `SELECT model_key, vendor, model_id, source_id FROM model_tracker_models
       WHERE released_at IS NULL AND source_id = ANY($1::text[])
       ORDER BY first_seen_at, model_key`,
      [leakSourceIds],
    );
    return result.rows.map((row) => ({
      key: row.model_key,
      vendor: row.vendor,
      modelId: row.model_id,
      sourceId: row.source_id,
    }));
  }

  async markReleased(modelKeys: readonly string[]): Promise<void> {
    await this.pool.query(
      `UPDATE model_tracker_models SET released_at = CURRENT_TIMESTAMP
       WHERE model_key = ANY($1::text[])`,
      [modelKeys],
    );
  }

  /** LEAK を知らせた投稿を覚える。送り直したときは、新しい投稿に置き換える。 */
  async saveLeakMessage(
    { guildId, channelId }: Pick<ModelTrackerSetting, "guildId" | "channelId">,
    messageId: string,
    modelKeys: readonly string[],
  ): Promise<void> {
    await this.pool.query(`
      INSERT INTO model_tracker_leak_messages (guild_id, model_key, channel_id, message_id)
      SELECT $1, model_key, $2, $3 FROM unnest($4::text[]) AS model_key
      ON CONFLICT (guild_id, model_key) DO UPDATE
      SET channel_id = EXCLUDED.channel_id, message_id = EXCLUDED.message_id
    `, [guildId, channelId, messageId, modelKeys]);
  }

  /** 返信先にする LEAK の投稿。別のチャンネルの投稿には返信できないため、今の通知先だけから探す。 */
  async findLeakMessageId(
    { guildId, channelId }: Pick<ModelTrackerSetting, "guildId" | "channelId">,
    modelKeys: readonly string[],
  ): Promise<string | null> {
    const result = await this.pool.query<{ message_id: string }>(
      `SELECT message_id FROM model_tracker_leak_messages
       WHERE guild_id = $1 AND channel_id = $2 AND model_key = ANY($3::text[])
       ORDER BY array_position($3::text[], model_key) LIMIT 1`,
      [guildId, channelId, modelKeys],
    );
    return result.rows[0]?.message_id ?? null;
  }

  /** 通知を送れなかったモデルの記録を消す。次の確認で、もう一度新着として扱われる。 */
  async forgetModels(modelKeys: readonly string[]): Promise<void> {
    await this.pool.query(
      "DELETE FROM model_tracker_models WHERE model_key = ANY($1::text[])",
      [modelKeys],
    );
  }
}
