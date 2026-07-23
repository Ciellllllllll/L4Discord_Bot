import Fastify from "fastify";
import { describe, expect, test } from "vitest";
import {
  registerAdminRoutes,
  type AdminAccessGrant,
  type AdminStore,
} from "./admin.js";

class MemoryAdminStore implements AdminStore {
  grants = new Map<string, AdminAccessGrant>();
  suspended = new Map<string, boolean>();
  characterActions: string[] = [];
  reports = [{ id: "report", status: "open" as const }];
  reportUpdates: Array<{ id: string; status: string; reason: string }> = [];

  async dashboard() {
    return { pendingUploads: 1, openReports: 1, suspendedUsers: 0, activeSessions: 2 };
  }
  async listUsers() {
    return [{ discordUserId: "target", username: "target", displayName: "Target", suspendedAt: null }];
  }
  async setUserSuspension(value: {
    targetDiscordUserId: string;
    suspended: boolean;
  }) {
    this.suspended.set(value.targetDiscordUserId, value.suspended);
    return true;
  }
  async listCharacters() {
    return [{ id: "character", ownerDiscordUserId: "target", name: "夜凪", status: "published" }];
  }
  async moderateCharacter(value: { id: string; action: string }) {
    this.characterActions.push(`${value.id}:${value.action}`);
    return true;
  }
  async listRooms() {
    return [{ id: "room", ownerDiscordUserId: "target", title: "会話", characterName: "夜凪" }];
  }
  async createConversationGrant(value: AdminAccessGrant) {
    this.grants.set(value.id, value);
    return value;
  }
  async consumeConversationGrant(value: {
    grantId: string;
    actorDiscordUserId: string;
    roomId: string;
    now: Date;
  }) {
    const grant = this.grants.get(value.grantId);
    if (
      !grant
      || grant.actorDiscordUserId !== value.actorDiscordUserId
      || grant.roomId !== value.roomId
      || grant.expiresAt <= value.now
      || grant.usedAt
    ) return null;
    grant.usedAt = value.now;
    return {
      room: { id: "room", ownerDiscordUserId: "target", title: "会話" },
      messages: [{ id: "message", role: "user", content: "本文", status: "completed" }],
    };
  }
  async listReports() {
    return this.reports;
  }
  async updateReport(value: { id: string; status: "open" | "resolved" | "dismissed"; reason: string }) {
    this.reportUpdates.push(value);
    return true;
  }
  async listAuditLogs() {
    return [{ id: "audit", action: "room.view", reason: "調査", createdAt: new Date() }];
  }
}

async function adminApp(store: AdminStore, owner: boolean) {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    request.zetaSessionUser = {
      discordUserId: owner ? "owner" : "user",
      displayName: owner ? "OWNER" : "User",
      avatar: null,
      owner,
      consented: true,
    };
  });
  await registerAdminRoutes(app, { store, now: () => new Date("2026-07-17T00:00:00Z") });
  return app;
}

describe("OWNER admin API", () => {
  test("非OWNERを拒否し、OWNERだけdashboardを取得できる", async () => {
    const store = new MemoryAdminStore();
    const userApp = await adminApp(store, false);
    expect((await userApp.inject({ method: "GET", url: "/api/admin/dashboard" })).statusCode).toBe(403);
    await userApp.close();
    const ownerApp = await adminApp(store, true);
    expect((await ownerApp.inject({ method: "GET", url: "/api/admin/dashboard" })).json()).toMatchObject({
      openReports: 1,
    });
    await ownerApp.close();
  });

  test("user suspendは理由必須でsession失効をstoreへ委譲する", async () => {
    const store = new MemoryAdminStore();
    const app = await adminApp(store, true);
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/users/target/suspend",
      payload: { suspended: true, reason: "" },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/users/target/suspend",
      payload: { suspended: true, reason: "規約違反" },
    })).statusCode).toBe(200);
    expect(store.suspended.get("target")).toBe(true);
    await app.close();
  });

  test("OWNER自身の停止を拒否する", async () => {
    const store = new MemoryAdminStore();
    const app = await adminApp(store, true);
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/users/owner/suspend",
      payload: { suspended: true, reason: "self" },
    })).statusCode).toBe(400);
    expect(store.suspended.has("owner")).toBe(false);
    await app.close();
  });

  test("conversation閲覧は理由付きgrantを一回だけ利用でき、期限切れを拒否する", async () => {
    const store = new MemoryAdminStore();
    const app = await adminApp(store, true);
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/rooms/room/access",
      payload: { reason: "" },
    })).statusCode).toBe(400);
    const grantResponse = await app.inject({
      method: "POST",
      url: "/api/admin/rooms/room/access",
      payload: { reason: "通報内容の確認" },
    });
    expect(grantResponse.statusCode).toBe(201);
    const grantId = grantResponse.json().grantId as string;
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/rooms/room/conversation",
      payload: { grant: grantId },
    })).json().messages[0].content).toBe("本文");
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/rooms/room/conversation",
      payload: { grant: grantId },
    })).statusCode).toBe(403);

    store.grants.set("expired", {
      id: "expired",
      actorDiscordUserId: "owner",
      roomId: "room",
      reason: "調査",
      expiresAt: new Date("2026-07-16T23:59:59Z"),
      usedAt: null,
      createdAt: new Date("2026-07-16T23:49:59Z"),
    });
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/rooms/room/conversation",
      payload: { grant: "expired" },
    })).statusCode).toBe(403);
    await app.close();
  });

  test("report state transitionとcharacter公開停止を理由付きで実行する", async () => {
    const store = new MemoryAdminStore();
    const app = await adminApp(store, true);
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/reports/report",
      payload: { status: "resolved", reason: "確認済み" },
    })).statusCode).toBe(200);
    expect(store.reportUpdates[0]).toMatchObject({ status: "resolved", reason: "確認済み" });
    expect((await app.inject({
      method: "POST",
      url: "/api/admin/characters/character/moderate",
      payload: { action: "suspend", reason: "公開停止" },
    })).statusCode).toBe(200);
    expect(store.characterActions).toEqual(["character:suspend"]);
    await app.close();
  });
});
