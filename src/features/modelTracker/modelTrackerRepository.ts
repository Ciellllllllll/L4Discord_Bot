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
  constructor(
    private readonly pool: PgQueryable,
    // 初回の記録が済んだ情報源。model_tracker_sources の行は消えないので、一覧確認のたびに DB へ聞かない
    private readonly baselinedSourceIds: Set<string> = new Set(),
  ) {}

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

  /** サーバーの通知設定（通知先とロール）。通知先が未設定なら null。 */
  async getSetting(guildId: string): Promise<ModelTrackerSetting | null> {
    const channelId = await this.getChannelId(guildId);
    if (channelId === null) {
      return null;
    }
    return { guildId, channelId, vendorRoles: await this.getVendorRoles(guildId) };
  }

  /**
   * 情報源から見えたモデルを記録し、どの情報源でもまだ見ていなかったモデルだけを返す。
   * その情報源の初回の取得では、既存のモデルがすべて新着扱いにならないよう、記録だけして空を返す。
   * isBaselineDone には、呼び出し側が先に調べた hasBaseline の結果を渡す（初回なら false）。
   */
  async recordSourceModels(
    sourceId: string,
    models: readonly TrackedModel[],
    isBaselineDone: boolean,
    releasedKeysOnBaseline: readonly string[] = [],
  ): Promise<TrackedModel[]> {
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

    // 初回はモデルの記録と公開済みの印付けが両方済んでから初回完了を保存する
    // （途中で失敗しても、次回もう一度初回としてやり直せるように）
    if (!isBaselineDone) {
      if (releasedKeysOnBaseline.length > 0) {
        await this.markReleased(releasedKeysOnBaseline);
      }
      await this.pool.query(
        `INSERT INTO model_tracker_sources (source_id) VALUES ($1)
         ON CONFLICT (source_id) DO NOTHING`,
        [sourceId],
      );
      this.baselinedSourceIds.add(sourceId);
      return [];
    }

    const insertedKeys = new Set(inserted.rows.map((row) => row.model_key));
    return models.filter((model) => insertedKeys.has(model.key));
  }

  /**
   * ベースライン済みの複数情報源のモデルを、1回の INSERT でまとめて記録する。
   * 同じモデルが複数の情報源にある場合は、entries の先頭の情報源を優先する。
   * 返り値は、情報源 ID ごとに新しく記録したモデルの一覧。
   */
  async recordBaselinedSourceModelsBatch(
    entries: readonly {
      sourceId: string;
      models: readonly TrackedModel[];
    }[],
  ): Promise<Map<string, TrackedModel[]>> {
    // 入力の順（情報源の優先順位）で model_key の先勝ちにする。
    // 先に重複を除くので、1回の INSERT 文の中でも同じ model_key が重ならない
    const seenKeys = new Set<string>();
    const candidates: { sourceId: string; model: TrackedModel }[] = [];
    for (const { sourceId, models } of entries) {
      for (const model of models) {
        if (seenKeys.has(model.key)) {
          continue;
        }
        seenKeys.add(model.key);
        candidates.push({ sourceId, model });
      }
    }
    const insertedBySource = new Map<string, TrackedModel[]>();
    if (candidates.length === 0) {
      return insertedBySource;
    }

    // まだ記録の無いモデルだけが挿入され、RETURNING で情報源 ID とともに返る
    const inserted = await this.pool.query<{ model_key: string; source_id: string }>(`
      INSERT INTO model_tracker_models (model_key, vendor, model_id, source_id)
      SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
        AS model(model_key, vendor, model_id, source_id)
      ON CONFLICT (model_key) DO NOTHING
      RETURNING model_key, source_id
    `, [
      candidates.map(({ model }) => model.key),
      candidates.map(({ model }) => model.vendor),
      candidates.map(({ model }) => model.modelId),
      candidates.map(({ sourceId }) => sourceId),
    ]);

    // RETURNING の行を情報源ごとに戻し、元のモデルの並び順のまま返す
    const insertedKeysBySource = new Map<string, Set<string>>();
    for (const row of inserted.rows) {
      const keys = insertedKeysBySource.get(row.source_id) ?? new Set<string>();
      keys.add(row.model_key);
      insertedKeysBySource.set(row.source_id, keys);
    }
    for (const { sourceId, model } of candidates) {
      if (!insertedKeysBySource.get(sourceId)?.has(model.key)) {
        continue;
      }
      const models = insertedBySource.get(sourceId) ?? [];
      models.push(model);
      insertedBySource.set(sourceId, models);
    }
    return insertedBySource;
  }

  /** その情報源の初回の取得（既存モデルの記録）が済んでいるか。 */
  async hasBaseline(sourceId: string): Promise<boolean> {
    if (this.baselinedSourceIds.has(sourceId)) {
      return true;
    }
    const result = await this.pool.query(
      "SELECT 1 FROM model_tracker_sources WHERE source_id = $1",
      [sourceId],
    );
    if ((result.rowCount ?? 0) > 0) {
      this.baselinedSourceIds.add(sourceId);
      return true;
    }
    return false;
  }

  /**
   * 会社不明（other）のモデルのうち、同じ ID が別会社として既に記録されているもののキーを返す。
   * OpenCode Zen のように会社名が付かない情報源での二重通知を防ぐために使う。
   */
  async findOtherKeysKnownByVendor(otherKeys: readonly string[]): Promise<Set<string>> {
    if (otherKeys.length === 0) {
      return new Set();
    }
    const suffixes = otherKeys.map((key) => key.slice(key.indexOf(":") + 1));
    const result = await this.pool.query<{ suffix: string }>(`
      SELECT DISTINCT substring(model_key FROM position(':' IN model_key) + 1) AS suffix
      FROM model_tracker_models
      WHERE vendor <> 'other'
        AND substring(model_key FROM position(':' IN model_key) + 1) = ANY($1::text[])
    `, [suffixes]);
    const knownSuffixes = new Set(result.rows.map((row) => row.suffix));
    return new Set(otherKeys.filter((key) => knownSuffixes.has(key.slice(key.indexOf(":") + 1))));
  }

  /** 指定した会社で既に記録されているモデルのキーと ID を返す（PR 候補の重複通知防止に使う）。 */
  async listRecordedModelsByVendors(
    vendors: readonly string[],
  ): Promise<{ key: string; vendor: string; modelId: string }[]> {
    if (vendors.length === 0) {
      return [];
    }
    const result = await this.pool.query<{ model_key: string; vendor: string; model_id: string }>(
      `SELECT model_key, vendor, model_id
       FROM model_tracker_models
       WHERE vendor = ANY($1::text[])`,
      [vendors],
    );
    return result.rows.map((row) => ({
      key: row.model_key,
      vendor: row.vendor,
      modelId: row.model_id,
    }));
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
    // 印を付けるモデルが無いときは、空の更新を送らない
    if (modelKeys.length === 0) {
      return;
    }
    await this.pool.query(
      `UPDATE model_tracker_models SET released_at = CURRENT_TIMESTAMP
       WHERE model_key = ANY($1::text[]) AND released_at IS NULL`,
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
