import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { describe, expect, test } from "vitest";
import {
  characterInputSchema,
  decodeCharacterCursor,
  encodeCharacterCursor,
  registerContentRoutes,
  type CharacterRecord,
  type CharacterListOptions,
  type ContentStore,
  type UploadRecord,
  type UserChatProfile,
} from "./content.js";

class MemoryContentStore implements ContentStore {
  characters = new Map<string, CharacterRecord>();
  profiles = new Map<string, UserChatProfile>();
  uploads = new Map<string, UploadRecord>();
  reports: Array<{ reporterDiscordUserId: string; characterId: string }> = [];
  audit: string[] = [];

  async createCharacter(value: CharacterRecord) {
    this.characters.set(value.id, value);
    return value;
  }
  async updateOwnedCharacter(id: string, ownerDiscordUserId: string, value: CharacterRecord) {
    const current = this.characters.get(id);
    if (!current || current.ownerDiscordUserId !== ownerDiscordUserId) return null;
    const next = { ...value, id, ownerDiscordUserId };
    this.characters.set(id, next);
    return next;
  }
  async softDeleteOwnedCharacter(id: string, ownerDiscordUserId: string) {
    const current = this.characters.get(id);
    if (!current || current.ownerDiscordUserId !== ownerDiscordUserId) return false;
    current.status = "deleted";
    return true;
  }
  async getVisibleCharacter(id: string, requesterDiscordUserId: string, isOwner: boolean) {
    const value = this.characters.get(id);
    if (!value || value.status === "deleted") return null;
    if (
      value.ownerDiscordUserId !== requesterDiscordUserId
      && !isOwner
      && !(value.visibility === "guild" && value.status === "published")
    ) return null;
    return value;
  }
  async listCharacters(options: CharacterListOptions) {
    let values = [...this.characters.values()].filter((value) => value.status !== "deleted");
    if (options.scope === "mine") {
      values = values.filter((value) => value.ownerDiscordUserId === options.requesterDiscordUserId);
    } else if (options.scope === "explore") {
      values = values.filter((value) => value.visibility === "guild" && value.status === "published");
    }
    if (options.query) {
      const query = options.query.toLocaleLowerCase();
      values = values.filter((value) => (
        value.name.toLocaleLowerCase().includes(query)
        || value.summary.toLocaleLowerCase().includes(query)
        || value.tags.some((tag) => tag.toLocaleLowerCase().includes(query))
      ));
    }
    if (options.tag) values = values.filter((value) => value.tags.includes(options.tag!));
    values.sort((left, right) => (
      right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id)
    ));
    if (options.cursor) {
      values = values.filter((value) => (
        value.createdAt < options.cursor!.createdAt
        || (value.createdAt.getTime() === options.cursor!.createdAt.getTime() && value.id < options.cursor!.id)
      ));
    }
    const hasMore = values.length > options.limit;
    const items = values.slice(0, options.limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last
        ? encodeCharacterCursor({ createdAt: last.createdAt, id: last.id })
        : null,
    };
  }
  async getUserChatProfile(discordUserId: string) {
    return this.profiles.get(discordUserId) ?? null;
  }
  async upsertUserChatProfile(value: UserChatProfile) {
    this.profiles.set(value.discordUserId, value);
    return value;
  }
  async createReport(value: { reporterDiscordUserId: string; characterId: string }) {
    this.reports.push(value);
  }
  async createUpload(value: UploadRecord) {
    this.uploads.set(value.id, value);
    return value;
  }
  async getAccessibleUpload(id: string, requesterDiscordUserId: string, isOwner: boolean) {
    const value = this.uploads.get(id);
    if (!value || value.status === "deleted") return null;
    return value.ownerDiscordUserId === requesterDiscordUserId || isOwner || value.status === "approved"
      ? value
      : null;
  }
  async listOwnedUploads(ownerDiscordUserId: string) {
    return [...this.uploads.values()].filter((value) => (
      value.ownerDiscordUserId === ownerDiscordUserId && value.status !== "deleted"
    ));
  }
  async listPendingUploads() {
    return [...this.uploads.values()].filter((value) => value.status === "pending");
  }
  async reviewUpload(value: {
    id: string;
    action: "approve" | "reject" | "delete";
    reason: string;
  }) {
    const current = this.uploads.get(value.id);
    if (!current || current.status === "deleted") return null;
    current.status = value.action === "approve"
      ? "approved"
      : value.action === "reject"
        ? "rejected"
        : "deleted";
    current.reviewReason = value.reason;
    this.audit.push(`upload.${value.action}`);
    return current;
  }
}

async function sessionApp(store: ContentStore, userId = "user", owner = false) {
  const app = Fastify();
  await app.register(multipart);
  app.addHook("onRequest", async (request) => {
    request.zetaSessionUser = {
      discordUserId: userId,
      displayName: userId,
      avatar: null,
      owner,
      consented: true,
    };
  });
  await registerContentRoutes(app, {
    store,
    uploadService: {
      accept: async () => {
        throw new Error("not used");
      },
      read: async () => Buffer.from("image"),
      remove: async () => undefined,
    },
  });
  return app;
}

function character(overrides: Partial<CharacterRecord> = {}): CharacterRecord {
  return {
    id: "character-1",
    ownerDiscordUserId: "user",
    name: "夜凪",
    summary: "静かな案内人",
    systemPrompt: "成人の架空人物として会話する",
    firstMessage: "こんばんは。",
    visibility: "private",
    status: "draft",
    tags: ["物語"],
    portraitAssetId: null,
    portraitStatus: null,
    createdAt: new Date("2026-07-16T00:00:00Z"),
    updatedAt: new Date("2026-07-16T00:00:00Z"),
    ...overrides,
  };
}

describe("character validation and cursor", () => {
  test("field長、visibility/status、tags最大10を検証する", () => {
    expect(characterInputSchema.safeParse({
      name: "a",
      summary: "",
      systemPrompt: "prompt",
      firstMessage: "hello",
      visibility: "private",
      tags: Array.from({ length: 10 }, (_, index) => `tag${index}`),
    }).success).toBe(true);
    expect(characterInputSchema.safeParse({
      name: "",
      summary: "x".repeat(501),
      systemPrompt: "",
      firstMessage: "",
      visibility: "public",
      tags: Array.from({ length: 11 }, (_, index) => `tag${index}`),
    }).success).toBe(false);
  });

  test("cursorは日時とIDをopaqueに往復する", () => {
    const encoded = encodeCharacterCursor({
      createdAt: new Date("2026-07-16T00:00:00Z"),
      id: "01K0ABC",
    });
    expect(encoded).not.toContain("01K0ABC");
    expect(decodeCharacterCursor(encoded)).toEqual({
      createdAt: new Date("2026-07-16T00:00:00.000Z"),
      id: "01K0ABC",
    });
    expect(() => decodeCharacterCursor("broken")).toThrow();
  });
});

describe("character/profile/report API", () => {
  test("invalid params/queryを500ではなく400で拒否する", async () => {
    const store = new MemoryContentStore();
    const app = await sessionApp(store);
    expect((await app.inject({
      method: "GET",
      url: `/api/characters/${"x".repeat(65)}`,
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: "GET",
      url: "/api/characters?limit=999",
    })).statusCode).toBe(400);
    await app.close();
  });

  test("作成・更新・soft deleteはsession ownerを使う", async () => {
    const store = new MemoryContentStore();
    const app = await sessionApp(store);
    const payload = {
      name: "夜凪",
      summary: "静かな案内人",
      systemPrompt: "成人の架空人物として会話する",
      firstMessage: "こんばんは。",
      visibility: "private",
      tags: ["物語"],
    };
    const created = await app.inject({ method: "POST", url: "/api/characters", payload });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    expect(store.characters.get(id)?.ownerDiscordUserId).toBe("user");

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/characters/${id}`,
      payload: { name: "更新", visibility: "guild" },
    });
    expect(updated.statusCode).toBe(200);
    expect(store.characters.get(id)?.name).toBe("更新");

    expect((await app.inject({ method: "DELETE", url: `/api/characters/${id}` })).statusCode).toBe(204);
    expect(store.characters.get(id)?.status).toBe("deleted");
    await app.close();
  });

  test("他人のprivate characterを404にし、公開キャラだけ通報できる", async () => {
    const store = new MemoryContentStore();
    store.characters.set("private", character({ id: "private", ownerDiscordUserId: "other" }));
    store.characters.set("public", character({
      id: "public",
      ownerDiscordUserId: "other",
      visibility: "guild",
      status: "published",
    }));
    const app = await sessionApp(store);
    expect((await app.inject({ method: "GET", url: "/api/characters/private" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/characters/public" })).statusCode).toBe(200);
    const explore = await app.inject({ method: "GET", url: "/api/characters?scope=explore" });
    expect(explore.json().items.map((item: CharacterRecord) => item.id)).toEqual(["public"]);
    expect((await app.inject({
      method: "PATCH",
      url: "/api/characters/public",
      payload: { name: "IDOR" },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: "DELETE",
      url: "/api/characters/public",
    })).statusCode).toBe(404);
    const report = await app.inject({
      method: "POST",
      url: "/api/characters/public/report",
      payload: { category: "other", reason: "確認が必要です" },
    });
    expect(report.statusCode).toBe(201);
    expect(store.reports).toHaveLength(1);
    await app.close();
  });

  test("自分自身のcharacterへの通報を拒否する", async () => {
    const store = new MemoryContentStore();
    store.characters.set("mine", character({
      id: "mine",
      visibility: "guild",
      status: "published",
    }));
    const app = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/characters/mine/report",
      payload: { category: "other", reason: "self report" },
    });
    await app.close();
    expect(response.statusCode).toBe(400);
  });

  test("user chat profileを本人単位で保存する", async () => {
    const store = new MemoryContentStore();
    const app = await sessionApp(store);
    const response = await app.inject({
      method: "PATCH",
      url: "/api/chat-profile",
      payload: {
        displayName: "旅人",
        description: "物語の参加者",
        pronouns: "they/them",
        pinnedNotes: "成人の架空設定",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(store.profiles.get("user")?.displayName).toBe("旅人");
    await app.close();
  });
});

describe("upload access and OWNER review API", () => {
  test("pendingは本人とOWNERだけ取得でき、非所有者には404を返す", async () => {
    const store = new MemoryContentStore();
    store.uploads.set("asset", {
      id: "asset",
      ownerDiscordUserId: "uploader",
      storageKey: "01K0ABCDEFGHJKMNPQRSTVWXYZ.webp",
      originalFilename: "portrait.png",
      mimeType: "image/webp",
      byteSize: 10,
      width: 8,
      height: 8,
      status: "pending",
      reviewReason: null,
      createdAt: new Date(),
    });
    const otherApp = await sessionApp(store, "other");
    expect((await otherApp.inject({ method: "GET", url: "/api/assets/asset" })).statusCode).toBe(404);
    await otherApp.close();

    const uploaderApp = await sessionApp(store, "uploader");
    expect((await uploaderApp.inject({ method: "GET", url: "/api/assets/asset" })).statusCode).toBe(200);
    const ownUploads = await uploaderApp.inject({ method: "GET", url: "/api/uploads" });
    expect(ownUploads.statusCode).toBe(200);
    expect(ownUploads.json().items).toHaveLength(1);
    await uploaderApp.close();

    const ownerApp = await sessionApp(store, "owner", true);
    expect((await ownerApp.inject({ method: "GET", url: "/api/assets/asset" })).statusCode).toBe(200);
    await ownerApp.close();
  });

  test("OWNER reviewはreason必須でauditを記録し、reject後もdeleteできる", async () => {
    const store = new MemoryContentStore();
    store.uploads.set("asset", {
      id: "asset",
      ownerDiscordUserId: "uploader",
      storageKey: "01K0ABCDEFGHJKMNPQRSTVWXYZ.webp",
      originalFilename: "portrait.png",
      mimeType: "image/webp",
      byteSize: 10,
      width: 8,
      height: 8,
      status: "pending",
      reviewReason: null,
      createdAt: new Date(),
    });
    const app = await sessionApp(store, "owner", true);
    expect((await app.inject({
      method: "POST",
      url: "/api/assets/asset/review",
      payload: { action: "reject", reason: "" },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: "POST",
      url: "/api/assets/asset/review",
      payload: { action: "reject", reason: "不適切な画像" },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST",
      url: "/api/assets/asset/review",
      payload: { action: "delete", reason: "削除依頼" },
    })).statusCode).toBe(200);
    expect(store.audit).toEqual(["upload.reject", "upload.delete"]);
    await app.close();
  });
});
