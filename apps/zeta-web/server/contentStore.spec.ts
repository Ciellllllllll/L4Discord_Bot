import { describe, expect, test } from "vitest";
import { PgContentStore } from "./contentStore.js";

describe("PgContentStore ownership boundaries", () => {
  test("tag insertでPostgreSQL予約語をtable aliasに使わない", async () => {
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("SELECT c.*")) {
          return {
            rowCount: 1,
            rows: [{
              id: "character",
              owner_discord_user_id: "user",
              name: "name",
              description: "",
              system_prompt: "prompt",
              first_message: "hello",
              visibility: "private",
              publication_status: "draft",
              tags: ["物語"],
              portrait_asset_id: null,
              portrait_status: null,
              created_at: new Date(),
              updated_at: new Date(),
            }],
          };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined,
    };
    const store = new PgContentStore({ connect: async () => client } as never, "zeta");
    await store.createCharacter({
      id: "character",
      ownerDiscordUserId: "user",
      name: "name",
      summary: "",
      systemPrompt: "prompt",
      firstMessage: "hello",
      visibility: "private",
      status: "draft",
      tags: ["物語"],
      portraitAssetId: null,
      portraitStatus: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const tagInsert = queries.find((sql) => sql.includes("unnest(")) ?? "";
    expect(tagInsert).toContain("AS tag_values(id,tag)");
    expect(tagInsert).not.toContain("AS values(id,tag)");
  });

  test("rejected/他人portraitはrow lock下で拒否し、既存参照を消さずrollbackする", async () => {
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM \"zeta\".upload_assets") && sql.includes("FOR UPDATE")) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined,
    };
    const store = new PgContentStore({ connect: async () => client } as never, "zeta");

    await expect(store.updateOwnedCharacter("character", "user", {
      id: "character",
      ownerDiscordUserId: "user",
      name: "name",
      summary: "",
      systemPrompt: "prompt",
      firstMessage: "hello",
      visibility: "private",
      status: "draft",
      tags: [],
      portraitAssetId: "rejected-asset",
      portraitStatus: "rejected",
      createdAt: new Date(),
      updatedAt: new Date(),
    })).rejects.toMatchObject({ statusCode: 400 });

    const eligibilitySql = queries.find((sql) => sql.includes("FOR UPDATE")) ?? "";
    expect(eligibilitySql).toContain("review_status IN ('pending','approved')");
    expect(queries.some((sql) => sql.includes("DELETE FROM \"zeta\".character_assets"))).toBe(false);
    expect(queries.at(-1)).toBe("ROLLBACK");
  });

  test("character更新と削除のSQL条件にowner_discord_user_idを含める", async () => {
    const queries: string[] = [];
    const row = {
      id: "character",
      owner_discord_user_id: "user",
      name: "name",
      description: "",
      system_prompt: "prompt",
      first_message: "hello",
      visibility: "private",
      publication_status: "draft",
      tags: [],
      portrait_asset_id: null,
      portrait_status: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const query = async (sql: string) => {
      queries.push(sql);
      if (sql.includes("SELECT c.*")) return { rows: [row], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    };
    const client = { query, release: () => undefined };
    const pool = {
      query,
      connect: async () => client,
    };
    const store = new PgContentStore(pool as never, "zeta");
    await store.updateOwnedCharacter("character", "user", {
      id: "character",
      ownerDiscordUserId: "user",
      name: "name",
      summary: "",
      systemPrompt: "prompt",
      firstMessage: "hello",
      visibility: "private",
      status: "draft",
      tags: [],
      portraitAssetId: null,
      portraitStatus: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await store.softDeleteOwnedCharacter("character", "user", new Date());

    const ownershipQueries = queries.filter((sql) => (
      sql.includes("UPDATE \"zeta\".characters")
    ));
    expect(ownershipQueries).toHaveLength(2);
    for (const sql of ownershipQueries) {
      expect(sql).toContain("owner_discord_user_id=$2");
      expect(sql).toContain("deleted_at IS NULL");
    }
  });

  test("private取得とupload取得の認可をSQL境界で制限する", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [], rowCount: 0 };
      },
    };
    const store = new PgContentStore(pool as never, "zeta");
    await store.getVisibleCharacter("character", "user", false);
    await store.getAccessibleUpload("asset", "user", false);
    await store.listOwnedUploads("user");

    expect(queries[0]).toContain("owner_discord_user_id=$2");
    expect(queries[0]).toContain("visibility='guild'");
    expect(queries[0]).toContain("publication_status='published'");
    expect(queries[1]).toContain("owner_discord_user_id=$2");
    expect(queries[1]).toContain("review_status='approved'");
    expect(queries[2]).toContain("owner_discord_user_id=$1");
    expect(queries[2]).toContain("deleted_at IS NULL");
  });

  test("公開探索へquery/tag/cursor条件とlimit+1を適用してnext cursorを返す", async () => {
    let capturedSql = "";
    let capturedValues: unknown[] = [];
    const rows = [0, 1, 2].map((index) => ({
      id: `character-${index}`,
      owner_discord_user_id: "other",
      name: `name-${index}`,
      description: "summary",
      system_prompt: "prompt",
      first_message: "hello",
      visibility: "guild",
      publication_status: "published",
      tags: ["物語"],
      portrait_asset_id: null,
      portrait_status: null,
      created_at: new Date(`2026-07-1${6 - index}T00:00:00Z`),
      updated_at: new Date(),
    }));
    const pool = {
      query: async (sql: string, values: unknown[]) => {
        capturedSql = sql;
        capturedValues = values;
        return { rows, rowCount: rows.length };
      },
    };
    const store = new PgContentStore(pool as never, "zeta");
    const result = await store.listCharacters({
      requesterDiscordUserId: "user",
      isOwner: false,
      scope: "explore",
      query: "夜",
      tag: "物語",
      cursor: { createdAt: new Date("2026-07-17T00:00:00Z"), id: "cursor-id" },
      limit: 2,
    });

    expect(capturedSql).toContain("c.visibility='guild'");
    expect(capturedSql).toContain("c.publication_status='published'");
    expect(capturedSql).toContain("ILIKE $4");
    expect(capturedSql).toContain("exact_tag.tag=$5");
    expect(capturedSql).toContain("(c.created_at,c.id)<($6,$7)");
    expect(capturedSql).toContain("LIMIT $3");
    expect(capturedValues[2]).toBe(3);
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).toEqual(expect.any(String));
  });

  test("reject/deleteはcharacter参照解除とaudit logを同一transactionで記録する", async () => {
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("RETURNING *")) {
          return {
            rowCount: 1,
            rows: [{
              id: "asset",
              owner_discord_user_id: "uploader",
              storage_key: "01K0ABCDEFGHJKMNPQRSTVWXYZ.webp",
              original_filename: "portrait.png",
              mime_type: "image/webp",
              byte_size: 10,
              width: 8,
              height: 8,
              review_status: "rejected",
              review_reason: "reason",
              created_at: new Date(),
            }],
          };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client };
    const store = new PgContentStore(pool as never, "zeta");
    await store.reviewUpload({
      id: "asset",
      actorDiscordUserId: "owner",
      action: "reject",
      reason: "reason",
      now: new Date(),
    });

    expect(queries.some((sql) => sql.includes("DELETE FROM \"zeta\".character_assets"))).toBe(true);
    expect(queries.some((sql) => sql.includes("INSERT INTO \"zeta\".audit_logs"))).toBe(true);
    expect(queries.at(-2)).toContain("audit_logs");
    expect(queries.at(-1)).toBe("COMMIT");
  });
});
