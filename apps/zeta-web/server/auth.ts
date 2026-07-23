import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import type { ZetaConfig } from "./config.js";

export const CONSENT_POLICY_VERSION = "2026-07-16";
export const CONSENT_NOTICES = [
  "18歳以上であることの自己申告であり、実年齢を検証するものではありません。",
  "安全管理と監査のため、OWNERが会話を閲覧できる場合があります。",
  "削除後のデータは監査目的で最大90日間保持されます。",
  "会話内容は応答生成のためDeepSeekへ送信されます。",
] as const;

const OAUTH_TTL_MS = 10 * 60 * 1_000;
const SESSION_ABSOLUTE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1_000;
const MEMBERSHIP_CACHE_MS = 5 * 60 * 1_000;
const SESSION_COOKIE = "zeta_session";
const OAUTH_NONCE_COOKIE = "zeta_oauth_nonce";

export interface OAuthTransaction {
  id: string;
  stateHash: string;
  nonceHash: string;
  pkceVerifier: string;
  redirectUri: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface StoredUser {
  discordUserId: string;
  username: string;
  displayName: string;
  avatar: string | null;
  suspendedAt: Date | null;
}

export interface StoredSession {
  id: string;
  sessionHash: string;
  discordUserId: string;
  membershipCheckedAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface AuthStore {
  createOAuthTransaction(transaction: OAuthTransaction): Promise<void>;
  consumeOAuthTransaction(stateHash: string, nonceHash: string, now: Date): Promise<OAuthTransaction | null>;
  findUser(discordUserId: string): Promise<StoredUser | null>;
  upsertUser(user: StoredUser): Promise<void>;
  replaceUserSession(session: StoredSession, now: Date): Promise<void>;
  findSession(sessionHash: string): Promise<StoredSession | null>;
  touchSession(sessionHash: string, now: Date): Promise<void>;
  markMembershipChecked(sessionHash: string, now: Date): Promise<void>;
  revokeSession(sessionHash: string, now: Date): Promise<void>;
  getConsent(discordUserId: string): Promise<string | null>;
  saveConsent(discordUserId: string, policyVersion: string, now: Date): Promise<void>;
  revokeConsent(discordUserId: string, now: Date): Promise<void>;
  requestAccountDeletion(discordUserId: string, now: Date): Promise<void>;
}

export interface DiscordUser {
  id: string;
  username: string;
  globalName: string | null;
  avatar: string | null;
}

export interface DiscordGuildMember {
  userId: string;
  roles: string[];
}

export interface DiscordApi {
  exchangeCode(code: string, pkceVerifier: string, redirectUri: string): Promise<string>;
  getCurrentUser(accessToken: string): Promise<DiscordUser>;
  getGuildMember(userId: string): Promise<DiscordGuildMember>;
}

export interface SessionUser {
  discordUserId: string;
  displayName: string;
  avatar: string | null;
  owner: boolean;
  consented: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    zetaSessionUser?: SessionUser;
    zetaSessionHash?: string;
  }
}

export class DiscordApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

interface AuthConfig extends Pick<
  ZetaConfig,
  | "publicUrl"
  | "discordOauthClientId"
  | "discordOauthClientSecret"
  | "discordToken"
  | "guildId"
  | "ownerId"
  | "accessRoleId"
  | "sessionSecret"
  | "postgresSchema"
> {}

export interface ZetaAuthOptions {
  config: AuthConfig;
  store: AuthStore;
  discordApi: DiscordApi;
  now?: () => Date;
}

function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function equalHash(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function cookieOptions(config: AuthConfig) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: new URL(config.publicUrl).protocol === "https:",
    signed: true,
  };
}

function readSignedCookie(request: FastifyRequest, name: string): string | null {
  const signedValue = request.cookies[name];
  if (!signedValue) return null;
  const result = request.unsignCookie(signedValue);
  return result.valid ? result.value ?? null : null;
}

function hasAccess(userId: string, roles: string[], config: AuthConfig): boolean {
  return userId === config.ownerId || roles.includes(config.accessRoleId);
}

export function requireSession(request: FastifyRequest): SessionUser {
  if (!request.zetaSessionUser) throw httpError(401, "Authentication required");
  return request.zetaSessionUser;
}

export function requireConsentedSession(request: FastifyRequest): SessionUser {
  const user = requireSession(request);
  if (!user.consented) throw httpError(403, "Consent required");
  return user;
}

export function requireOwner(request: FastifyRequest): SessionUser {
  const user = requireConsentedSession(request);
  if (!user.owner) throw httpError(403, "Owner access required");
  return user;
}

export function createDiscordApi(config: AuthConfig): DiscordApi {
  async function checkedFetch(url: string, init: RequestInit): Promise<Response> {
    const response = await fetch(url, init);
    if (!response.ok) throw new DiscordApiError(response.status, `Discord API request failed (${response.status})`);
    return response;
  }

  return {
    async exchangeCode(code, pkceVerifier, redirectUri) {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: config.discordOauthClientId,
        client_secret: config.discordOauthClientSecret,
        redirect_uri: redirectUri,
        code_verifier: pkceVerifier,
      });
      const response = await checkedFetch("https://discord.com/api/v10/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      const parsed = z.object({ access_token: z.string().min(1) }).parse(await response.json());
      return parsed.access_token;
    },
    async getCurrentUser(accessToken) {
      const response = await checkedFetch("https://discord.com/api/v10/users/@me", {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      const parsed = z.object({
        id: z.string(),
        username: z.string(),
        global_name: z.string().nullable().optional(),
        avatar: z.string().nullable().optional(),
      }).parse(await response.json());
      return {
        id: parsed.id,
        username: parsed.username,
        globalName: parsed.global_name ?? null,
        avatar: parsed.avatar ?? null,
      };
    },
    async getGuildMember(userId) {
      const response = await checkedFetch(
        `https://discord.com/api/v10/guilds/${encodeURIComponent(config.guildId)}/members/${encodeURIComponent(userId)}`,
        { headers: { authorization: `Bot ${config.discordToken}` } },
      );
      const parsed = z.object({
        user: z.object({ id: z.string() }),
        roles: z.array(z.string()),
      }).parse(await response.json());
      return { userId: parsed.user.id, roles: parsed.roles };
    },
  };
}

async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ZetaAuthOptions,
): Promise<SessionUser | null> {
  const rawSession = readSignedCookie(request, SESSION_COOKIE);
  if (!rawSession) return null;
  const now = (options.now ?? (() => new Date()))();
  const sessionHash = hashSecret(rawSession);
  const session = await options.store.findSession(sessionHash);
  if (
    !session
    || session.revokedAt
    || session.expiresAt <= now
    || now.getTime() - session.lastSeenAt.getTime() >= SESSION_IDLE_TTL_MS
  ) {
    reply.clearCookie(SESSION_COOKIE, cookieOptions(options.config));
    if (session && !session.revokedAt) await options.store.revokeSession(sessionHash, now);
    return null;
  }
  const user = await options.store.findUser(session.discordUserId);
  if (!user || user.suspendedAt) {
    await options.store.revokeSession(sessionHash, now);
    reply.clearCookie(SESSION_COOKIE, cookieOptions(options.config));
    return null;
  }

  if (now.getTime() - session.membershipCheckedAt.getTime() >= MEMBERSHIP_CACHE_MS) {
    try {
      const member = await options.discordApi.getGuildMember(user.discordUserId);
      if (!hasAccess(user.discordUserId, member.roles, options.config)) {
        await options.store.revokeSession(sessionHash, now);
        reply.clearCookie(SESSION_COOKIE, cookieOptions(options.config));
        return null;
      }
      await options.store.markMembershipChecked(sessionHash, now);
    } catch (error) {
      if (error instanceof DiscordApiError && (error.status === 403 || error.status === 404)) {
        await options.store.revokeSession(sessionHash, now);
        reply.clearCookie(SESSION_COOKIE, cookieOptions(options.config));
        return null;
      }
      throw httpError(503, "Discord membership check failed");
    }
  }

  await options.store.touchSession(sessionHash, now);
  const consented = (await options.store.getConsent(user.discordUserId)) === CONSENT_POLICY_VERSION;
  const sessionUser: SessionUser = {
    discordUserId: user.discordUserId,
    displayName: user.displayName,
    avatar: user.avatar,
    owner: user.discordUserId === options.config.ownerId,
    consented,
  };
  request.zetaSessionHash = sessionHash;
  request.zetaSessionUser = sessionUser;
  return sessionUser;
}

export async function registerAuthRoutes(app: FastifyInstance, options: ZetaAuthOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  const publicUrl = new URL(options.config.publicUrl);
  const redirectUri = new URL("/auth/discord/callback", publicUrl).toString();
  const cookies = cookieOptions(options.config);

  app.addHook("onRequest", async (request, reply) => {
    const path = new URL(request.url, publicUrl).pathname;
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      if (request.headers.origin !== publicUrl.origin) throw httpError(403, "Invalid Origin");
    }
    if (path === "/api" || path.startsWith("/api/")) {
      const user = await authenticate(request, reply, options);
      if (!user) throw httpError(401, "Authentication required");
      if (path !== "/api/me" && path !== "/api/consent" && !user.consented) {
        throw httpError(403, "Consent required");
      }
    }
  });

  app.get("/auth/discord", async (_request, reply) => {
    const createdAt = now();
    const state = randomBytes(32).toString("hex");
    const nonce = randomBytes(32).toString("hex");
    const pkceVerifier = randomBytes(48).toString("base64url");
    const codeChallenge = createHash("sha256").update(pkceVerifier).digest("base64url");
    await options.store.createOAuthTransaction({
      id: ulid(),
      stateHash: hashSecret(state),
      nonceHash: hashSecret(nonce),
      pkceVerifier,
      redirectUri,
      expiresAt: new Date(createdAt.getTime() + OAUTH_TTL_MS),
      usedAt: null,
      createdAt,
    });
    reply.setCookie(OAUTH_NONCE_COOKIE, nonce, { ...cookies, maxAge: OAUTH_TTL_MS / 1_000 });
    const authorizeUrl = new URL("https://discord.com/oauth2/authorize");
    authorizeUrl.search = new URLSearchParams({
      client_id: options.config.discordOauthClientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "identify",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    }).toString();
    return reply.redirect(authorizeUrl.toString());
  });

  app.get("/auth/discord/callback", async (request, reply) => {
    const query = z.object({ code: z.string().min(1), state: z.string().length(64) }).safeParse(request.query);
    const nonce = readSignedCookie(request, OAUTH_NONCE_COOKIE);
    if (!query.success || !nonce) throw httpError(400, "Invalid OAuth callback");
    const stateHash = hashSecret(query.data.state);
    const nonceHash = hashSecret(nonce);
    const transaction = await options.store.consumeOAuthTransaction(stateHash, nonceHash, now());
    if (!transaction || !equalHash(transaction.stateHash, stateHash) || !equalHash(transaction.nonceHash, nonceHash)) {
      throw httpError(400, "Invalid or expired OAuth state");
    }

    const accessToken = await options.discordApi.exchangeCode(
      query.data.code,
      transaction.pkceVerifier,
      transaction.redirectUri,
    );
    const discordUser = await options.discordApi.getCurrentUser(accessToken);
    const existing = await options.store.findUser(discordUser.id);
    if (existing?.suspendedAt) throw httpError(403, "User suspended");
    let member: DiscordGuildMember;
    try {
      member = await options.discordApi.getGuildMember(discordUser.id);
    } catch (error) {
      if (error instanceof DiscordApiError && (error.status === 403 || error.status === 404)) {
        throw httpError(403, "Guild membership required");
      }
      throw error;
    }
    if (!hasAccess(discordUser.id, member.roles, options.config)) throw httpError(403, "Access role required");

    const callbackTime = now();
    await options.store.upsertUser({
      discordUserId: discordUser.id,
      username: discordUser.username,
      displayName: discordUser.globalName ?? discordUser.username,
      avatar: discordUser.avatar,
      suspendedAt: null,
    });
    const rawSession = randomBytes(32).toString("base64url");
    await options.store.replaceUserSession({
      id: ulid(),
      sessionHash: hashSecret(rawSession),
      discordUserId: discordUser.id,
      membershipCheckedAt: callbackTime,
      lastSeenAt: callbackTime,
      expiresAt: new Date(callbackTime.getTime() + SESSION_ABSOLUTE_TTL_MS),
      revokedAt: null,
      createdAt: callbackTime,
    }, callbackTime);
    reply.clearCookie(OAUTH_NONCE_COOKIE, cookies);
    reply.setCookie(SESSION_COOKIE, rawSession, {
      ...cookies,
      maxAge: SESSION_ABSOLUTE_TTL_MS / 1_000,
    });
    return reply.redirect(new URL("/app", publicUrl).toString());
  });

  app.post("/auth/logout", async (request, reply) => {
    const rawSession = readSignedCookie(request, SESSION_COOKIE);
    if (rawSession) await options.store.revokeSession(hashSecret(rawSession), now());
    reply.clearCookie(SESSION_COOKIE, cookies);
    return reply.code(204).send();
  });

  app.get("/api/me", async (request) => requireSession(request));

  app.get("/api/consent", async (request) => {
    requireSession(request);
    return {
      policyVersion: CONSENT_POLICY_VERSION,
      notices: CONSENT_NOTICES,
    };
  });

  app.post("/api/consent", async (request, reply) => {
    const user = requireSession(request);
    const parsed = z.object({
      adultConfirmed: z.literal(true),
      termsAccepted: z.literal(true),
      policyVersion: z.literal(CONSENT_POLICY_VERSION),
    }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Consent requirements not satisfied",
        policyVersion: CONSENT_POLICY_VERSION,
        notices: CONSENT_NOTICES,
      });
    }
    await options.store.saveConsent(user.discordUserId, CONSENT_POLICY_VERSION, now());
    request.zetaSessionUser = { ...user, consented: true };
    return { consented: true, policyVersion: CONSENT_POLICY_VERSION, notices: CONSENT_NOTICES };
  });

  app.delete("/api/consent", async (request, reply) => {
    const user = requireSession(request);
    await options.store.revokeConsent(user.discordUserId, now());
    request.zetaSessionUser = { ...user, consented: false };
    return reply.code(204).send();
  });

  app.delete("/api/me", async (request, reply) => {
    const user = requireSession(request);
    if (user.owner) throw httpError(400, "OWNER account cannot be deleted");
    await options.store.requestAccountDeletion(user.discordUserId, now());
    reply.clearCookie(SESSION_COOKIE, cookies);
    return reply.code(204).send();
  });
}
