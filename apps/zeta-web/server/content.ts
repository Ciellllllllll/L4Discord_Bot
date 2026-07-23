import type { FastifyInstance, FastifyRequest } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import { requireConsentedSession, requireOwner } from "./auth.js";

export type CharacterVisibility = "private" | "guild";
export type CharacterStatus = "draft" | "published" | "suspended" | "deleted";
export type UploadStatus = "pending" | "approved" | "rejected" | "deleted";

export interface CharacterRecord {
  id: string;
  ownerDiscordUserId: string;
  name: string;
  summary: string;
  systemPrompt: string;
  firstMessage: string;
  visibility: CharacterVisibility;
  status: CharacterStatus;
  tags: string[];
  portraitAssetId: string | null;
  portraitStatus: UploadStatus | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserChatProfile {
  discordUserId: string;
  displayName: string;
  description: string;
  pronouns: string;
  pinnedNotes: string;
  updatedAt: Date;
}

export interface UploadRecord {
  id: string;
  ownerDiscordUserId: string;
  storageKey: string;
  originalFilename: string;
  mimeType: "image/webp";
  byteSize: number;
  width: number;
  height: number;
  status: UploadStatus;
  reviewReason: string | null;
  createdAt: Date;
}

export interface CharacterListOptions {
  requesterDiscordUserId: string;
  isOwner: boolean;
  scope: "mine" | "explore" | "all";
  query: string | null;
  tag: string | null;
  cursor: CharacterCursor | null;
  limit: number;
}

export interface CharacterCursor {
  createdAt: Date;
  id: string;
}

export interface ContentStore {
  createCharacter(value: CharacterRecord): Promise<CharacterRecord>;
  updateOwnedCharacter(id: string, ownerDiscordUserId: string, value: CharacterRecord): Promise<CharacterRecord | null>;
  softDeleteOwnedCharacter(id: string, ownerDiscordUserId: string, now: Date): Promise<boolean>;
  getVisibleCharacter(id: string, requesterDiscordUserId: string, isOwner: boolean): Promise<CharacterRecord | null>;
  listCharacters(options: CharacterListOptions): Promise<{ items: CharacterRecord[]; nextCursor: string | null }>;
  getUserChatProfile(discordUserId: string): Promise<UserChatProfile | null>;
  upsertUserChatProfile(value: UserChatProfile): Promise<UserChatProfile>;
  createReport(value: {
    id: string;
    reporterDiscordUserId: string;
    characterId: string;
    category: string;
    reason: string;
    now: Date;
  }): Promise<boolean | void>;
  createUpload(value: UploadRecord): Promise<UploadRecord>;
  getAccessibleUpload(id: string, requesterDiscordUserId: string, isOwner: boolean): Promise<UploadRecord | null>;
  listOwnedUploads(ownerDiscordUserId: string): Promise<UploadRecord[]>;
  listPendingUploads(limit: number): Promise<UploadRecord[]>;
  reviewUpload(value: {
    id: string;
    actorDiscordUserId: string;
    action: "approve" | "reject" | "delete";
    reason: string;
    now: Date;
  }): Promise<UploadRecord | null>;
}

export interface AcceptedUpload {
  storageKey: string;
  originalFilename: string;
  mimeType: "image/webp";
  byteSize: number;
  width: number;
  height: number;
}

export interface UploadService {
  accept(value: { buffer: Buffer; originalFilename: string }): Promise<AcceptedUpload>;
  read(storageKey: string): Promise<Buffer>;
  remove(storageKey: string): Promise<void>;
}

export interface ContentRouteOptions {
  store: ContentStore;
  uploadService: UploadService;
  now?: () => Date;
}

const tagSchema = z.string().trim().min(1).max(40);
const characterFields = {
  name: z.string().trim().min(1).max(80),
  summary: z.string().trim().max(500),
  systemPrompt: z.string().trim().min(1).max(12_000),
  firstMessage: z.string().trim().min(1).max(4_000),
  visibility: z.enum(["private", "guild"]),
  tags: z.array(tagSchema).max(10),
  portraitAssetId: z.string().min(1).max(64).nullable(),
};

export const characterInputSchema = z.object({
  name: characterFields.name,
  summary: characterFields.summary.default(""),
  systemPrompt: characterFields.systemPrompt,
  firstMessage: characterFields.firstMessage,
  visibility: characterFields.visibility.default("private"),
  tags: characterFields.tags.default([]),
  portraitAssetId: characterFields.portraitAssetId.optional(),
}).transform((value) => ({
  ...value,
  tags: [...new Set(value.tags)],
  portraitAssetId: value.portraitAssetId ?? null,
}));

const characterPatchSchema = z.object({
  name: characterFields.name.optional(),
  summary: characterFields.summary.optional(),
  systemPrompt: characterFields.systemPrompt.optional(),
  firstMessage: characterFields.firstMessage.optional(),
  visibility: characterFields.visibility.optional(),
  tags: characterFields.tags.optional(),
  portraitAssetId: characterFields.portraitAssetId.optional(),
}).refine((value) => Object.keys(value).length > 0).transform((value) => ({
  ...value,
  tags: value.tags ? [...new Set(value.tags)] : undefined,
}));

const profileSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
  description: z.string().trim().max(1_000).default(""),
  pronouns: z.string().trim().max(80).default(""),
  pinnedNotes: z.string().trim().max(4_000).default(""),
});

const reportSchema = z.object({
  category: z.enum(["harassment", "sexual_minors", "non_consent", "real_person", "illegal", "other"]),
  reason: z.string().trim().min(1).max(1_000),
});

const reviewSchema = z.object({
  action: z.enum(["approve", "reject", "delete"]),
  reason: z.string().trim().min(1).max(1_000),
});

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function parseBody<Schema extends z.ZodTypeAny>(schema: Schema, body: unknown): z.output<Schema> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw httpError(400, "Invalid request");
  return parsed.data as z.output<Schema>;
}

function parseValue<Schema extends z.ZodTypeAny>(schema: Schema, value: unknown): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw httpError(400, "Invalid request");
  return parsed.data as z.output<Schema>;
}

export function encodeCharacterCursor(cursor: CharacterCursor): string {
  return Buffer.from(JSON.stringify({
    createdAt: cursor.createdAt.toISOString(),
    id: cursor.id,
  }), "utf8").toString("base64url");
}

export function decodeCharacterCursor(cursor: string): CharacterCursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    const parsed = z.object({
      createdAt: z.string().datetime(),
      id: z.string().min(1).max(64),
    }).parse(value);
    return { createdAt: new Date(parsed.createdAt), id: parsed.id };
  } catch {
    throw httpError(400, "Invalid cursor");
  }
}

function presentCharacter(value: CharacterRecord, requesterDiscordUserId: string, isOwner: boolean) {
  const canSeePendingPortrait = value.ownerDiscordUserId === requesterDiscordUserId || isOwner;
  const portraitVisible = value.portraitStatus === "approved" || canSeePendingPortrait;
  return {
    ...value,
    portraitAssetId: portraitVisible ? value.portraitAssetId : null,
    portraitUrl: value.portraitAssetId && value.portraitStatus === "approved"
      ? `/api/assets/${encodeURIComponent(value.portraitAssetId)}`
      : null,
    portraitPlaceholder: Boolean(value.portraitAssetId && value.portraitStatus !== "approved"),
  };
}

async function readMultipartFile(request: FastifyRequest): Promise<{ buffer: Buffer; filename: string }> {
  if (!request.isMultipart()) throw httpError(415, "multipart/form-data required");
  const file = await request.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  if (!file) throw httpError(400, "File required");
  try {
    return { buffer: await file.toBuffer(), filename: file.filename };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "FST_REQ_FILE_TOO_LARGE") {
      throw httpError(413, "Image exceeds 10MB");
    }
    throw error;
  }
}

export async function registerContentRoutes(app: FastifyInstance, options: ContentRouteOptions): Promise<void> {
  const now = options.now ?? (() => new Date());

  app.post("/api/characters", async (request, reply) => {
    const user = requireConsentedSession(request);
    const input = parseBody(characterInputSchema, request.body);
    const createdAt = now();
    const record = await options.store.createCharacter({
      id: ulid(),
      ownerDiscordUserId: user.discordUserId,
      ...input,
      status: input.visibility === "guild" ? "published" : "draft",
      portraitStatus: null,
      createdAt,
      updatedAt: createdAt,
    });
    return reply.code(201).send(presentCharacter(record, user.discordUserId, user.owner));
  });

  app.get("/api/characters", async (request) => {
    const user = requireConsentedSession(request);
    const query = z.object({
      scope: z.enum(["mine", "explore", "all"]).default("mine"),
      q: z.string().trim().max(200).optional(),
      tag: z.string().trim().max(40).optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }).safeParse(request.query);
    if (!query.success || (query.data.scope === "all" && !user.owner)) throw httpError(400, "Invalid query");
    const result = await options.store.listCharacters({
      requesterDiscordUserId: user.discordUserId,
      isOwner: user.owner,
      scope: query.data.scope,
      query: query.data.q || null,
      tag: query.data.tag || null,
      cursor: query.data.cursor ? decodeCharacterCursor(query.data.cursor) : null,
      limit: query.data.limit,
    });
    return {
      items: result.items.map((value) => presentCharacter(value, user.discordUserId, user.owner)),
      nextCursor: result.nextCursor,
    };
  });

  app.get("/api/characters/:id", async (request) => {
    const user = requireConsentedSession(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    const value = await options.store.getVisibleCharacter(id, user.discordUserId, user.owner);
    if (!value) throw httpError(404, "Character not found");
    return presentCharacter(value, user.discordUserId, user.owner);
  });

  app.patch("/api/characters/:id", async (request) => {
    const user = requireConsentedSession(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    const input = parseBody(characterPatchSchema, request.body);
    const current = await options.store.getVisibleCharacter(id, user.discordUserId, false);
    if (!current || current.ownerDiscordUserId !== user.discordUserId) throw httpError(404, "Character not found");
    const visibility = input.visibility ?? current.visibility;
    const value = await options.store.updateOwnedCharacter(id, user.discordUserId, {
      ...current,
      ...input,
      visibility,
      status: visibility === "guild" ? "published" : "draft",
      tags: input.tags ?? current.tags,
      portraitAssetId: input.portraitAssetId === undefined
        ? current.portraitAssetId
        : input.portraitAssetId,
      updatedAt: now(),
    });
    if (!value) throw httpError(404, "Character not found");
    return presentCharacter(value, user.discordUserId, user.owner);
  });

  app.post("/api/characters/:id/publish", async (request) => {
    const user = requireConsentedSession(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    const body = z.object({ published: z.boolean().default(true) }).safeParse(request.body ?? {});
    if (!body.success) throw httpError(400, "Invalid request");
    const current = await options.store.getVisibleCharacter(id, user.discordUserId, false);
    if (!current || current.ownerDiscordUserId !== user.discordUserId) throw httpError(404, "Character not found");
    const value = await options.store.updateOwnedCharacter(id, user.discordUserId, {
      ...current,
      visibility: body.data.published ? "guild" : "private",
      status: body.data.published ? "published" : "draft",
      updatedAt: now(),
    });
    if (!value) throw httpError(404, "Character not found");
    return presentCharacter(value, user.discordUserId, user.owner);
  });

  app.delete("/api/characters/:id", async (request, reply) => {
    const user = requireConsentedSession(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    if (!await options.store.softDeleteOwnedCharacter(id, user.discordUserId, now())) {
      throw httpError(404, "Character not found");
    }
    return reply.code(204).send();
  });

  app.get("/api/chat-profile", async (request) => {
    const user = requireConsentedSession(request);
    return await options.store.getUserChatProfile(user.discordUserId) ?? {
      discordUserId: user.discordUserId,
      displayName: user.displayName,
      description: "",
      pronouns: "",
      pinnedNotes: "",
    };
  });

  app.patch("/api/chat-profile", async (request) => {
    const user = requireConsentedSession(request);
    const input = parseBody(profileSchema, request.body);
    return options.store.upsertUserChatProfile({
      discordUserId: user.discordUserId,
      ...input,
      updatedAt: now(),
    });
  });

  app.post("/api/characters/:id/report", async (request, reply) => {
    const user = requireConsentedSession(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    const input = parseBody(reportSchema, request.body);
    const character = await options.store.getVisibleCharacter(id, user.discordUserId, false);
    if (!character || character.visibility !== "guild" || character.status !== "published") {
      throw httpError(404, "Character not found");
    }
    if (character.ownerDiscordUserId === user.discordUserId) throw httpError(400, "Cannot report own character");
    const created = await options.store.createReport({
      id: ulid(),
      reporterDiscordUserId: user.discordUserId,
      characterId: id,
      category: input.category,
      reason: input.reason,
      now: now(),
    });
    if (created === false) throw httpError(404, "Character not found");
    return reply.code(201).send({ reported: true });
  });

  app.post("/api/uploads", async (request, reply) => {
    const user = requireConsentedSession(request);
    const file = await readMultipartFile(request);
    const accepted = await options.uploadService.accept({
      buffer: file.buffer,
      originalFilename: file.filename,
    });
    const createdAt = now();
    try {
      const value = await options.store.createUpload({
        id: accepted.storageKey.slice(0, -5),
        ownerDiscordUserId: user.discordUserId,
        ...accepted,
        status: "pending",
        reviewReason: null,
        createdAt,
      });
      return reply.code(201).send(value);
    } catch (error) {
      await options.uploadService.remove(accepted.storageKey);
      throw error;
    }
  });

  app.get("/api/uploads", async (request) => {
    const user = requireConsentedSession(request);
    return { items: await options.store.listOwnedUploads(user.discordUserId) };
  });

  app.get("/api/assets/:id", async (request, reply) => {
    const user = requireConsentedSession(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    const value = await options.store.getAccessibleUpload(id, user.discordUserId, user.owner);
    if (!value) throw httpError(404, "Asset not found");
    const data = await options.uploadService.read(value.storageKey);
    return reply
      .header("content-type", "image/webp")
      .header("cache-control", value.status === "approved" ? "private, max-age=3600" : "no-store")
      .send(data);
  });

  app.get("/api/admin/uploads", async (request) => {
    requireOwner(request);
    const query = parseValue(
      z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }),
      request.query,
    );
    return { items: await options.store.listPendingUploads(query.limit) };
  });

  app.post("/api/assets/:id/review", async (request) => {
    const owner = requireOwner(request);
    const { id } = parseValue(z.object({ id: z.string().min(1).max(64) }), request.params);
    const input = parseBody(reviewSchema, request.body);
    const value = await options.store.reviewUpload({
      id,
      actorDiscordUserId: owner.discordUserId,
      ...input,
      now: now(),
    });
    if (!value) throw httpError(404, "Asset not found");
    if (input.action === "delete") await options.uploadService.remove(value.storageKey);
    return value;
  });
}
