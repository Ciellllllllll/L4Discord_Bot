import type { FastifyInstance } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import { requireOwner } from "./auth.js";

export interface AdminAccessGrant {
  id: string;
  actorDiscordUserId: string;
  roomId: string;
  reason: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface AdminStore {
  dashboard(): Promise<Record<string, number>>;
  listUsers(options: { query: string | null; limit: number }): Promise<unknown[]>;
  setUserSuspension(value: {
    actorDiscordUserId: string;
    targetDiscordUserId: string;
    suspended: boolean;
    reason: string;
    now: Date;
  }): Promise<boolean>;
  listCharacters(options: { query: string | null; limit: number }): Promise<unknown[]>;
  moderateCharacter(value: {
    actorDiscordUserId: string;
    id: string;
    action: "suspend" | "unpublish" | "delete";
    reason: string;
    now: Date;
  }): Promise<boolean>;
  listRooms(options: { query: string | null; limit: number }): Promise<unknown[]>;
  createConversationGrant(value: AdminAccessGrant): Promise<AdminAccessGrant>;
  consumeConversationGrant(value: {
    grantId: string;
    actorDiscordUserId: string;
    roomId: string;
    now: Date;
  }): Promise<{ room: unknown; messages: unknown[] } | null>;
  listReports(options: { status: "open" | "resolved" | "dismissed" | null; limit: number }): Promise<unknown[]>;
  updateReport(value: {
    id: string;
    actorDiscordUserId: string;
    status: "open" | "resolved" | "dismissed";
    reason: string;
    moderationAction?: {
      type: "suspend_character" | "suspend_user";
    };
    now: Date;
  }): Promise<boolean>;
  listAuditLogs(options: { query: string | null; limit: number }): Promise<unknown[]>;
}

export interface AdminRouteOptions {
  store: AdminStore;
  now?: () => Date;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function parse<Schema extends z.ZodTypeAny>(schema: Schema, value: unknown): z.output<Schema> {
  const result = schema.safeParse(value);
  if (!result.success) throw httpError(400, "Invalid request");
  return result.data as z.output<Schema>;
}

const idParams = z.object({ id: z.string().min(1).max(64) });
const reason = z.string().trim().min(1).max(500);
const listQuery = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function registerAdminRoutes(app: FastifyInstance, options: AdminRouteOptions): Promise<void> {
  const now = options.now ?? (() => new Date());

  app.get("/api/admin/dashboard", async (request) => {
    requireOwner(request);
    return options.store.dashboard();
  });

  app.get("/api/admin/users", async (request) => {
    requireOwner(request);
    const query = parse(listQuery, request.query);
    return { items: await options.store.listUsers({ query: query.q || null, limit: query.limit }) };
  });

  app.post("/api/admin/users/:id/suspend", async (request) => {
    const owner = requireOwner(request);
    const { id } = parse(idParams, request.params);
    const body = parse(z.object({ suspended: z.boolean().default(true), reason }), request.body);
    if (id === owner.discordUserId) throw httpError(400, "OWNER cannot suspend self");
    if (!await options.store.setUserSuspension({
      actorDiscordUserId: owner.discordUserId,
      targetDiscordUserId: id,
      suspended: body.suspended,
      reason: body.reason,
      now: now(),
    })) throw httpError(404, "User not found");
    return { suspended: body.suspended };
  });

  app.get("/api/admin/characters", async (request) => {
    requireOwner(request);
    const query = parse(listQuery, request.query);
    return { items: await options.store.listCharacters({ query: query.q || null, limit: query.limit }) };
  });

  app.post("/api/admin/characters/:id/moderate", async (request) => {
    const owner = requireOwner(request);
    const { id } = parse(idParams, request.params);
    const body = parse(z.object({
      action: z.enum(["suspend", "unpublish", "delete"]),
      reason,
    }), request.body);
    if (!await options.store.moderateCharacter({
      actorDiscordUserId: owner.discordUserId,
      id,
      action: body.action,
      reason: body.reason,
      now: now(),
    })) throw httpError(404, "Character not found");
    return { action: body.action };
  });

  app.get("/api/admin/rooms", async (request) => {
    requireOwner(request);
    const query = parse(listQuery, request.query);
    return { items: await options.store.listRooms({ query: query.q || null, limit: query.limit }) };
  });

  app.post("/api/admin/rooms/:id/access", async (request, reply) => {
    const owner = requireOwner(request);
    const { id } = parse(idParams, request.params);
    const body = parse(z.object({ reason }), request.body);
    const createdAt = now();
    const grant = await options.store.createConversationGrant({
      id: ulid(),
      actorDiscordUserId: owner.discordUserId,
      roomId: id,
      reason: body.reason,
      expiresAt: new Date(createdAt.getTime() + 10 * 60 * 1_000),
      usedAt: null,
      createdAt,
    });
    return reply.code(201).send({ grantId: grant.id, expiresAt: grant.expiresAt });
  });

  app.post("/api/admin/rooms/:id/conversation", async (request) => {
    const owner = requireOwner(request);
    const { id } = parse(idParams, request.params);
    const { grant } = parse(z.object({ grant: z.string().min(1).max(64) }), request.body);
    const conversation = await options.store.consumeConversationGrant({
      grantId: grant,
      actorDiscordUserId: owner.discordUserId,
      roomId: id,
      now: now(),
    });
    if (!conversation) throw httpError(403, "Conversation access grant invalid");
    return conversation;
  });

  app.get("/api/admin/reports", async (request) => {
    requireOwner(request);
    const query = parse(z.object({
      status: z.enum(["open", "resolved", "dismissed"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }), request.query);
    return { items: await options.store.listReports({ status: query.status ?? null, limit: query.limit }) };
  });

  app.post("/api/admin/reports/:id", async (request) => {
    const owner = requireOwner(request);
    const { id } = parse(idParams, request.params);
    const body = parse(z.object({
      status: z.enum(["open", "resolved", "dismissed"]),
      reason,
      moderationAction: z.object({
        type: z.enum(["suspend_character", "suspend_user"]),
      }).strict().optional(),
    }), request.body);
    if (!await options.store.updateReport({
      id,
      actorDiscordUserId: owner.discordUserId,
      status: body.status,
      reason: body.reason,
      moderationAction: body.moderationAction,
      now: now(),
    })) throw httpError(404, "Report not found");
    return { status: body.status };
  });

  app.get("/api/admin/audit", async (request) => {
    requireOwner(request);
    const query = parse(listQuery, request.query);
    return { items: await options.store.listAuditLogs({ query: query.q || null, limit: query.limit }) };
  });
}
