import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { buildZetaApp } from "./app.js";
import {
  CONSENT_NOTICES,
  CONSENT_POLICY_VERSION,
  DiscordApiError,
  type AuthStore,
  type OAuthTransaction,
  type StoredSession,
  type StoredUser,
} from "./auth.js";

class MemoryAuthStore implements AuthStore {
  oauth = new Map<string, OAuthTransaction>();
  users = new Map<string, StoredUser>();
  sessions = new Map<string, StoredSession>();
  consents = new Map<string, string>();
  deletedUsers = new Set<string>();

  async createOAuthTransaction(transaction: OAuthTransaction) {
    this.oauth.set(transaction.stateHash, transaction);
  }
  async consumeOAuthTransaction(stateHash: string, nonceHash: string, now: Date) {
    const transaction = this.oauth.get(stateHash);
    if (!transaction || transaction.nonceHash !== nonceHash || transaction.usedAt || transaction.expiresAt <= now) return null;
    transaction.usedAt = now;
    return transaction;
  }
  async findUser(discordUserId: string) {
    return this.users.get(discordUserId) ?? null;
  }
  async upsertUser(user: StoredUser) {
    const old = this.users.get(user.discordUserId);
    this.users.set(user.discordUserId, { ...user, suspendedAt: old?.suspendedAt ?? null });
  }
  async replaceUserSession(nextSession: StoredSession, now: Date) {
    for (const session of this.sessions.values()) {
      if (session.discordUserId === nextSession.discordUserId) session.revokedAt = now;
    }
    this.sessions.set(nextSession.sessionHash, nextSession);
  }
  async findSession(sessionHash: string) {
    return this.sessions.get(sessionHash) ?? null;
  }
  async touchSession(sessionHash: string, now: Date) {
    const session = this.sessions.get(sessionHash);
    if (session) session.lastSeenAt = now;
  }
  async markMembershipChecked(sessionHash: string, now: Date) {
    const session = this.sessions.get(sessionHash);
    if (session) session.membershipCheckedAt = now;
  }
  async revokeSession(sessionHash: string, now: Date) {
    const session = this.sessions.get(sessionHash);
    if (session) session.revokedAt = now;
  }
  async getConsent(discordUserId: string) {
    return this.consents.get(discordUserId) ?? null;
  }
  async saveConsent(discordUserId: string, policyVersion: string) {
    this.consents.set(discordUserId, policyVersion);
  }
  async revokeConsent(discordUserId: string) {
    this.consents.delete(discordUserId);
  }
  async requestAccountDeletion(discordUserId: string, now: Date) {
    this.deletedUsers.add(discordUserId);
    for (const session of this.sessions.values()) {
      if (session.discordUserId === discordUserId) session.revokedAt = now;
    }
  }
}

function cookieValue(setCookie: string | string[] | undefined, name: string): string {
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie ?? ""];
  const line = lines.find((value) => value.startsWith(`${name}=`));
  if (!line) throw new Error(`cookie not found: ${name}`);
  return line.split(";")[0]!;
}

function authOptions(store: MemoryAuthStore, now: () => Date, roles = ["role"]) {
  return {
    config: {
      publicUrl: "http://localhost:8790",
      discordOauthClientId: "client",
      discordOauthClientSecret: "secret",
      discordToken: "bot-token",
      guildId: "guild",
      ownerId: "owner",
      accessRoleId: "role",
      sessionSecret: "01234567890123456789012345678901",
      postgresSchema: "zeta",
    },
    store,
    now,
    discordApi: {
      exchangeCode: async () => "oauth-user-token",
      getCurrentUser: async () => ({ id: "user", username: "tester", globalName: "表示名", avatar: "avatar" }),
      getGuildMember: async () => ({ userId: "user", roles }),
    },
  };
}

describe("Discord OAuth", () => {
  test("identify scopeとPKCEを使い、一回限りのtransactionを作る", async () => {
    const store = new MemoryAuthStore();
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => new Date("2026-07-16T00:00:00Z")),
    });
    const response = await app.inject({ method: "GET", url: "/auth/discord" });
    await app.close();

    expect(response.statusCode).toBe(302);
    const url = new URL(response.headers.location!);
    expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(url.searchParams.get("scope")).toBe("identify");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toHaveLength(64);
    expect(store.oauth.size).toBe(1);
    const transaction = [...store.oauth.values()][0]!;
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(transaction.pkceVerifier).digest("base64url"),
    );
    expect(response.headers["set-cookie"]?.toString()).toContain("zeta_oauth_nonce=");
  });

  test("callback成功時はraw sessionをDBへ保存せず、stateを再利用できない", async () => {
    const store = new MemoryAuthStore();
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => new Date("2026-07-16T00:00:00Z")),
    });
    const begin = await app.inject({ method: "GET", url: "/auth/discord" });
    const state = new URL(begin.headers.location!).searchParams.get("state")!;
    const nonceCookie = cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce");
    const callback = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=code&state=${state}`,
      headers: { cookie: nonceCookie },
    });
    const sessionCookie = cookieValue(callback.headers["set-cookie"], "zeta_session");
    const rawCookieValue = decodeURIComponent(sessionCookie.split("=")[1]!);

    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe("http://localhost:8790/app");
    expect(store.sessions.size).toBe(1);
    expect([...store.sessions.keys()][0]).not.toContain(rawCookieValue);

    const replay = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=code&state=${state}`,
      headers: { cookie: nonceCookie },
    });
    await app.close();
    expect(replay.statusCode).toBe(400);
  });

  test("同一ユーザーのcallbackが競合してもactive sessionは1件だけ残す", async () => {
    const store = new MemoryAuthStore();
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => new Date("2026-07-16T00:00:00Z")),
    });
    const begins = await Promise.all([
      app.inject({ method: "GET", url: "/auth/discord" }),
      app.inject({ method: "GET", url: "/auth/discord" }),
    ]);
    const callbacks = begins.map((begin) => app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    }));
    await Promise.all(callbacks);
    await app.close();

    expect([...store.sessions.values()].filter((session) => !session.revokedAt)).toHaveLength(1);
  });

  test("state不一致・期限切れ・suspended userを拒否する", async () => {
    const store = new MemoryAuthStore();
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => new Date("2026-07-16T00:00:00Z")),
    });
    const mismatchBegin = await app.inject({ method: "GET", url: "/auth/discord" });
    const mismatch = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${"0".repeat(64)}`,
      headers: { cookie: cookieValue(mismatchBegin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    expect(mismatch.statusCode).toBe(400);

    const expiredBegin = await app.inject({ method: "GET", url: "/auth/discord" });
    const expiredTransaction = [...store.oauth.values()].at(-1)!;
    expiredTransaction.expiresAt = new Date("2026-07-15T23:59:59Z");
    const expired = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(expiredBegin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(expiredBegin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    expect(expired.statusCode).toBe(400);

    store.users.set("user", {
      discordUserId: "user", username: "user", displayName: "user", avatar: null,
      suspendedAt: new Date("2026-07-15T00:00:00Z"),
    });
    const suspendedBegin = await app.inject({ method: "GET", url: "/auth/discord" });
    const suspended = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(suspendedBegin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(suspendedBegin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    await app.close();
    expect(suspended.statusCode).toBe(403);
  });

  test("ロールなしを拒否し、OWNERはロールなしでも許可する", async () => {
    const store = new MemoryAuthStore();
    const now = () => new Date("2026-07-16T00:00:00Z");
    const deniedApp = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, now, []),
    });
    const begin = await deniedApp.inject({ method: "GET", url: "/auth/discord" });
    const denied = await deniedApp.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    await deniedApp.close();
    expect(denied.statusCode).toBe(403);

    const ownerStore = new MemoryAuthStore();
    const ownerOptions = authOptions(ownerStore, now, []);
    ownerOptions.discordApi.getCurrentUser = async () => ({ id: "owner", username: "owner", globalName: null, avatar: null });
    ownerOptions.discordApi.getGuildMember = async () => ({ userId: "owner", roles: [] });
    const ownerApp = await buildZetaApp({ readiness: { query: async () => undefined }, auth: ownerOptions });
    const ownerBegin = await ownerApp.inject({ method: "GET", url: "/auth/discord" });
    const ownerResponse = await ownerApp.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(ownerBegin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(ownerBegin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    await ownerApp.close();
    expect(ownerResponse.statusCode).toBe(302);
  });

  test.each([403, 404])("Discord %sを非ギルドとして拒否する", async (status) => {
    const store = new MemoryAuthStore();
    const options = authOptions(store, () => new Date("2026-07-16T00:00:00Z"));
    options.discordApi.getGuildMember = async () => { throw new DiscordApiError(status, "membership denied"); };
    const app = await buildZetaApp({ readiness: { query: async () => undefined }, auth: options });
    const begin = await app.inject({ method: "GET", url: "/auth/discord" });
    const response = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    await app.close();
    expect(response.statusCode).toBe(403);
  });
});

describe("session・CSRF・同意", () => {
  test("me、Origin検査、policy同意、logoutを適用する", async () => {
    const store = new MemoryAuthStore();
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => new Date("2026-07-16T00:00:00Z")),
    });
    app.get("/api/private", async () => ({ ok: true }));
    app.get("/api", async () => ({ ok: true }));
    const begin = await app.inject({ method: "GET", url: "/auth/discord" });
    const callback = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    const sessionCookie = cookieValue(callback.headers["set-cookie"], "zeta_session");
    const callbackCookies = callback.headers["set-cookie"]?.toString() ?? "";
    expect(callbackCookies).toContain("HttpOnly");
    expect(callbackCookies).toContain("SameSite=Lax");
    expect(callbackCookies).toContain("Path=/");
    expect(callbackCookies).toContain("Max-Age=604800");
    const storedSession = [...store.sessions.values()][0]!;
    expect(storedSession.expiresAt.toISOString()).toBe("2026-07-23T00:00:00.000Z");

    expect((await app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: sessionCookie } });
    expect(me.json()).toMatchObject({ discordUserId: "user", displayName: "表示名", owner: false, consented: false });
    expect((await app.inject({
      method: "GET",
      url: "/api/private",
      headers: { cookie: sessionCookie },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: "GET",
      url: "/api",
      headers: { cookie: sessionCookie },
    })).statusCode).toBe(403);

    const policy = await app.inject({
      method: "GET",
      url: "/api/consent",
      headers: { cookie: sessionCookie },
    });
    expect(policy.statusCode).toBe(200);
    expect(policy.json()).toEqual({
      policyVersion: CONSENT_POLICY_VERSION,
      notices: CONSENT_NOTICES,
    });

    const badOrigin = await app.inject({
      method: "POST",
      url: "/api/consent",
      headers: { cookie: sessionCookie, origin: "https://evil.invalid" },
      payload: { adultConfirmed: true, termsAccepted: true, policyVersion: CONSENT_POLICY_VERSION },
    });
    expect(badOrigin.statusCode).toBe(403);

    const oldPolicy = await app.inject({
      method: "POST",
      url: "/api/consent",
      headers: { cookie: sessionCookie, origin: "http://localhost:8790" },
      payload: { adultConfirmed: true, termsAccepted: true, policyVersion: "old-policy" },
    });
    expect(oldPolicy.statusCode).toBe(400);

    const consent = await app.inject({
      method: "POST",
      url: "/api/consent",
      headers: { cookie: sessionCookie, origin: "http://localhost:8790" },
      payload: { adultConfirmed: true, termsAccepted: true, policyVersion: CONSENT_POLICY_VERSION },
    });
    expect(consent.statusCode).toBe(200);
    expect(consent.json()).toEqual({ consented: true, policyVersion: CONSENT_POLICY_VERSION, notices: CONSENT_NOTICES });
    expect((await app.inject({
      method: "GET",
      url: "/api/private",
      headers: { cookie: sessionCookie },
    })).statusCode).toBe(200);

    const logout = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie: sessionCookie, origin: "http://localhost:8790" },
    });
    await app.close();
    expect(logout.statusCode).toBe(204);
    expect(logout.headers["set-cookie"]?.toString()).toContain("zeta_session=;");
  });

  test("5分後のrole再検証で剥奪を検出しsessionを失効する", async () => {
    const store = new MemoryAuthStore();
    const roles = ["role"];
    let current = new Date("2026-07-16T00:00:00Z");
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => current, roles),
    });
    const begin = await app.inject({ method: "GET", url: "/auth/discord" });
    const callback = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    const sessionCookie = cookieValue(callback.headers["set-cookie"], "zeta_session");
    roles.splice(0);
    current = new Date("2026-07-16T00:05:00Z");
    const denied = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: sessionCookie } });
    await app.close();

    expect(denied.statusCode).toBe(401);
    expect([...store.sessions.values()][0]?.revokedAt).toEqual(current);
  });

  test("24時間idleと旧sessionを失効し、httpsではSecure cookieを使う", async () => {
    const store = new MemoryAuthStore();
    let current = new Date("2026-07-16T00:00:00Z");
    const options = authOptions(store, () => current);
    options.config.publicUrl = "https://chat.example.test";
    const app = await buildZetaApp({ readiness: { query: async () => undefined }, auth: options });
    const login = async () => {
      const begin = await app.inject({ method: "GET", url: "/auth/discord" });
      expect(begin.headers["set-cookie"]?.toString()).toContain("Secure");
      return app.inject({
        method: "GET",
        url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
        headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
      });
    };
    const first = await login();
    const firstCookie = cookieValue(first.headers["set-cookie"], "zeta_session");
    expect(first.headers["set-cookie"]?.toString()).toContain("Secure");
    const second = await login();
    const secondCookie = cookieValue(second.headers["set-cookie"], "zeta_session");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: firstCookie } })).statusCode).toBe(401);
    current = new Date("2026-07-17T00:00:00Z");
    const idle = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: secondCookie } });
    await app.close();
    expect(idle.statusCode).toBe(401);
  });

  test("同意撤回でcontent accessを停止し、本人削除は即時session失効する", async () => {
    const store = new MemoryAuthStore();
    const now = new Date("2026-07-16T00:00:00Z");
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      auth: authOptions(store, () => now),
    });
    const begin = await app.inject({ method: "GET", url: "/auth/discord" });
    const callback = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    const sessionCookie = cookieValue(callback.headers["set-cookie"], "zeta_session");
    await app.inject({
      method: "POST",
      url: "/api/consent",
      headers: { cookie: sessionCookie, origin: "http://localhost:8790" },
      payload: { adultConfirmed: true, termsAccepted: true, policyVersion: CONSENT_POLICY_VERSION },
    });
    expect((await app.inject({
      method: "DELETE",
      url: "/api/consent",
      headers: { cookie: sessionCookie, origin: "http://localhost:8790" },
    })).statusCode).toBe(204);
    expect(store.consents.has("user")).toBe(false);
    expect((await app.inject({
      method: "DELETE",
      url: "/api/me",
      headers: { cookie: sessionCookie, origin: "http://localhost:8790" },
    })).statusCode).toBe(204);
    expect(store.deletedUsers.has("user")).toBe(true);
    expect([...store.sessions.values()][0]?.revokedAt).toEqual(now);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: sessionCookie } })).statusCode).toBe(401);
    await app.close();
  });

  test("OWNER本人のアカウント削除を拒否する", async () => {
    const store = new MemoryAuthStore();
    const options = authOptions(store, () => new Date("2026-07-16T00:00:00Z"));
    options.discordApi.getCurrentUser = async () => ({
      id: "owner", username: "owner", globalName: "OWNER", avatar: null,
    });
    options.discordApi.getGuildMember = async () => ({ userId: "owner", roles: [] });
    const app = await buildZetaApp({ readiness: { query: async () => undefined }, auth: options });
    const begin = await app.inject({ method: "GET", url: "/auth/discord" });
    const callback = await app.inject({
      method: "GET",
      url: `/auth/discord/callback?code=x&state=${new URL(begin.headers.location!).searchParams.get("state")}`,
      headers: { cookie: cookieValue(begin.headers["set-cookie"], "zeta_oauth_nonce") },
    });
    const response = await app.inject({
      method: "DELETE",
      url: "/api/me",
      headers: {
        cookie: cookieValue(callback.headers["set-cookie"], "zeta_session"),
        origin: "http://localhost:8790",
      },
    });
    expect(response.statusCode).toBe(400);
    expect(store.deletedUsers.size).toBe(0);
    await app.close();
  });
});
