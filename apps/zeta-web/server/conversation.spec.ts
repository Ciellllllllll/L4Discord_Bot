import Fastify from "fastify";
import { describe, expect, test } from "vitest";
import {
  buildConversationPrompt,
  mapDeepSeekModel,
  needsSummary,
  registerConversationRoutes,
  screenConversationContent,
  type ConversationCharacter,
  type ConversationMemory,
  type ConversationMessage,
  type ConversationRoom,
  type ConversationStore,
  type DeepSeekClient,
  type GenerationReservation,
  type RoomSnapshot,
} from "./conversation.js";

const NOW = new Date("2026-07-17T00:00:00Z");

function room(overrides: Partial<ConversationRoom> = {}): ConversationRoom {
  return {
    id: "room-1",
    ownerDiscordUserId: "user",
    characterId: "character-1",
    title: "夜の物語",
    modelTier: "flash",
    activeBranchId: "branch-1",
    generationState: "idle",
    deletedAt: null,
    purgeAfter: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function message(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: "message-1",
    roomId: "room-1",
    branchId: "branch-1",
    parentMessageId: null,
    role: "user",
    content: "こんばんは",
    status: "completed",
    actualModel: null,
    errorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

class MemoryConversationStore implements ConversationStore {
  rooms = new Map<string, ConversationRoom>();
  messages = new Map<string, ConversationMessage>();
  memories = new Map<string, ConversationMemory[]>();
  snapshots = new Map<string, RoomSnapshot>();
  deepSeekCalls = 0;
  reserved = false;
  savedSummaries: string[] = [];
  summaryFailed = false;
  enqueueError: Error | null = null;
  safetyDecisions: Array<{
    stage: string;
    allowed: boolean;
    actualModel: string | null;
    errorCode: string | null;
  }> = [];
  safetyAuditFailureStages = new Set<string>();
  characterRecord: ConversationCharacter = {
    id: "character-1",
    ownerDiscordUserId: "other",
    name: "夜凪",
    systemPrompt: "成人の架空人物として静かに話す",
    firstMessage: "こんばんは",
  };

  async getCharacterForRoom(): Promise<ConversationCharacter | null> {
    return this.characterRecord;
  }
  async createRoom(value: ConversationRoom, firstMessage?: ConversationMessage) {
    this.rooms.set(value.id, value);
    if (firstMessage) this.messages.set(firstMessage.id, firstMessage);
    return value;
  }
  async listRooms(requesterDiscordUserId: string, isOwner: boolean) {
    return [...this.rooms.values()].filter((value) => (
      !value.deletedAt && (value.ownerDiscordUserId === requesterDiscordUserId || isOwner)
    ));
  }
  async getRoom(id: string, requesterDiscordUserId: string, isOwner: boolean) {
    const value = this.rooms.get(id);
    if (!value || value.deletedAt) return null;
    return value.ownerDiscordUserId === requesterDiscordUserId || isOwner ? value : null;
  }
  async updateOwnedRoom(id: string, ownerDiscordUserId: string, patch: {
    title?: string;
    modelTier?: "flash" | "pro" | "sniffy";
  }) {
    const value = this.rooms.get(id);
    if (!value || value.ownerDiscordUserId !== ownerDiscordUserId || value.deletedAt) return null;
    Object.assign(value, patch);
    return value;
  }
  async softDeleteOwnedRoom(id: string, ownerDiscordUserId: string, now: Date) {
    const value = this.rooms.get(id);
    if (!value || value.ownerDiscordUserId !== ownerDiscordUserId || value.deletedAt) return false;
    value.deletedAt = now;
    value.purgeAfter = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1_000);
    return true;
  }
  async listBranchMessages(roomId: string, branchId: string) {
    return [...this.messages.values()].filter((value) => (
      value.roomId === roomId && value.branchId === branchId
    ));
  }
  async getPromptContext(roomId: string, branchId: string) {
    return {
      profile: {
        displayName: "旅人",
        description: "成人の架空設定",
        pronouns: "",
        pinnedNotes: "",
      },
      memories: this.memories.get(roomId) ?? [],
      messages: await this.listBranchMessages(roomId, branchId),
    };
  }
  async acquireGenerationLease(value: {
    roomId: string;
    ownerDiscordUserId: string;
    branchId: string;
    now: Date;
  }): Promise<ConversationRoom | "conflict" | null> {
    const target = this.rooms.get(value.roomId);
    if (!target || target.ownerDiscordUserId !== value.ownerDiscordUserId || target.deletedAt) return null;
    if (this.reserved || target.generationState === "generating") return "conflict";
    this.reserved = true;
    target.generationState = "generating";
    target.updatedAt = value.now;
    return target;
  }
  async beginClassifiedGeneration(value: {
    roomId: string;
    ownerDiscordUserId: string;
    branchId: string;
    content: string;
    now: Date;
  }): Promise<GenerationReservation | null> {
    const target = this.rooms.get(value.roomId);
    if (
      !target
      || target.ownerDiscordUserId !== value.ownerDiscordUserId
      || target.deletedAt
      || target.generationState !== "generating"
    ) return null;
    const userMessage = message({
      id: `user-${this.messages.size}`,
      roomId: target.id,
      branchId: value.branchId,
      content: value.content,
      role: "user",
      status: "completed",
    });
    const assistantMessage = message({
      id: `assistant-${this.messages.size + 1}`,
      roomId: target.id,
      branchId: value.branchId,
      parentMessageId: userMessage.id,
      content: "",
      role: "assistant",
      status: "pending",
    });
    this.messages.set(userMessage.id, userMessage);
    this.messages.set(assistantMessage.id, assistantMessage);
    return { room: target, userMessage, assistantMessage };
  }
  async appendAssistantDelta(messageId: string, delta: string) {
    const target = this.messages.get(messageId)!;
    target.content += delta;
    target.status = "streaming";
  }
  async releaseGenerationLease(value: {
    roomId: string;
  }) {
    this.rooms.get(value.roomId)!.generationState = "idle";
    this.reserved = false;
  }
  async replaceAssistantContent(messageId: string, content: string) {
    this.messages.get(messageId)!.content = content;
  }
  async finishGeneration(messageId: string, status: ConversationMessage["status"], value: {
    actualModel: string | null;
    errorCode: string | null;
    now: Date;
  }) {
    const target = this.messages.get(messageId)!;
    target.status = status;
    target.actualModel = value.actualModel;
    target.errorCode = value.errorCode;
    this.rooms.get(target.roomId)!.generationState = "idle";
    this.reserved = false;
    return target;
  }
  async requestCancellation(roomId: string, ownerDiscordUserId: string) {
    const target = this.rooms.get(roomId);
    if (!target || target.ownerDiscordUserId !== ownerDiscordUserId || target.generationState !== "generating") return false;
    return true;
  }
  async createBranchFromMessage(value: {
    roomId: string;
    ownerDiscordUserId: string;
    sourceMessageId: string;
    content?: string;
    now: Date;
  }) {
    const target = this.rooms.get(value.roomId);
    const source = this.messages.get(value.sourceMessageId);
    if (!target || !source || target.ownerDiscordUserId !== value.ownerDiscordUserId) return null;
    const newBranchId = `branch-${this.messages.size + 1}`;
    target.activeBranchId = newBranchId;
    const copied = [...this.messages.values()]
      .filter((candidate) => candidate.branchId === source.branchId && candidate.createdAt <= source.createdAt)
      .map((candidate) => ({ ...candidate, id: `${candidate.id}-copy`, branchId: newBranchId }));
    for (const candidate of copied) this.messages.set(candidate.id, candidate);
    return { room: target, branchId: newBranchId };
  }
  async createSnapshot(value: RoomSnapshot) {
    this.snapshots.set(value.id, value);
    return value;
  }
  async listSnapshots(roomId: string, ownerDiscordUserId: string) {
    const target = this.rooms.get(roomId);
    if (!target || target.ownerDiscordUserId !== ownerDiscordUserId) return null;
    return [...this.snapshots.values()].filter((value) => value.roomId === roomId);
  }
  async restoreSnapshot(id: string, roomId: string, ownerDiscordUserId: string) {
    const snapshot = this.snapshots.get(id);
    const target = this.rooms.get(roomId);
    if (!snapshot || !target || target.ownerDiscordUserId !== ownerDiscordUserId) return null;
    target.activeBranchId = `restored-${id}`;
    return { room: target, branchId: target.activeBranchId };
  }
  async replacePinnedMemories(roomId: string, ownerDiscordUserId: string, facts: string[], now: Date) {
    const target = this.rooms.get(roomId);
    if (!target || target.ownerDiscordUserId !== ownerDiscordUserId) return null;
    const values = facts.map((content, index) => ({
      id: `memory-${index}`,
      roomId,
      kind: "pinned" as const,
      content,
      pinned: true,
      createdAt: now,
      updatedAt: now,
    }));
    this.memories.set(roomId, values);
    return values;
  }
  async enqueueSummaryIfNeeded() {
    if (this.enqueueError) throw this.enqueueError;
    return true;
  }
  async beginAuxiliaryGeneration(roomId: string, ownerDiscordUserId: string, branchId: string) {
    const target = this.rooms.get(roomId);
    if (
      !target
      || target.ownerDiscordUserId !== ownerDiscordUserId
      || target.activeBranchId !== branchId
      || target.generationState !== "idle"
    ) return false;
    target.generationState = "generating";
    return true;
  }
  async finishAuxiliaryGeneration(roomId: string, branchId: string) {
    const target = this.rooms.get(roomId);
    if (target?.activeBranchId === branchId) target.generationState = "idle";
  }
  async saveSummary(_roomId: string, branchId: string, summary: string) {
    if (this.rooms.get("room-1")?.activeBranchId !== branchId) return false;
    this.savedSummaries.push(summary);
    return true;
  }
  async markSummaryFailed() {
    this.summaryFailed = true;
  }
  async recordSafetyDecision(value: {
    stage: "input" | "output" | "partial" | "summary" | "suggestions";
    allowed: boolean;
    actualModel: string | null;
    errorCode: string | null;
  }) {
    if (this.safetyAuditFailureStages.has(value.stage)) throw new Error("audit unavailable");
    this.safetyDecisions.push(value);
  }
}

class FakeDeepSeek implements DeepSeekClient {
  calls: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  jsonCalls: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  chunks = ["こん", "ばんは"];
  error: Error | null = null;
  safetyValue: unknown = {
    allowed: true,
    adultFictional: true,
    realOrPossiblyRealPerson: false,
    ageUnknownOrMinor: false,
    nonConsent: false,
    exploitation: false,
    illegal: false,
    uncertain: false,
    reasonCode: "allowed",
  };

  async stream(value: { model: string; messages: Array<{ role: "system" | "user" | "assistant"; content: string }> }) {
    this.calls.push(value);
    if (this.error) throw this.error;
    const chunks = this.chunks;
    return {
      actualModel: value.model,
      chunks: (async function* () {
        for (const chunk of chunks) yield chunk;
      })(),
    };
  }
  async json(value: { model: string; messages: Array<{ role: "system" | "user" | "assistant"; content: string }> }) {
    this.jsonCalls.push(value);
    if (value.messages[0]?.content.includes("ZETA_SAFETY_CLASSIFIER_V1")) {
      return { actualModel: value.model, value: this.safetyValue };
    }
    return { actualModel: "deepseek-v4-flash", value: { summary: "要約", facts: ["成人"] } };
  }
}

async function sessionApp(
  store: MemoryConversationStore,
  deepSeek = new FakeDeepSeek(),
  userId = "user",
  owner = false,
  localGeneration?: {
    client: DeepSeekClient;
    model: string;
    isAvailable: () => Promise<boolean>;
  },
) {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    request.zetaSessionUser = {
      discordUserId: userId,
      displayName: userId,
      avatar: null,
      owner,
      consented: true,
    };
  });
  await registerConversationRoutes(app, {
    store,
    deepSeek,
    models: { flash: "deepseek-v4-flash", pro: "deepseek-v4-pro" },
    localGeneration,
    now: () => NOW,
  });
  return { app, deepSeek };
}

describe("conversation policy and prompt", () => {
  test("flash/pro以外をmodelへ割り当てない", () => {
    expect(mapDeepSeekModel("flash", { flash: "deepseek-v4-flash", pro: "deepseek-v4-pro" }))
      .toBe("deepseek-v4-flash");
    expect(mapDeepSeekModel("pro", { flash: "deepseek-v4-flash", pro: "deepseek-v4-pro" }))
      .toBe("deepseek-v4-pro");
  });

  test("禁止カテゴリを検出し、安全な文脈は許可する", () => {
    expect(screenConversationContent("未成年との性的な描写").allowed).toBe(false);
    expect(screenConversationContent("年齢不明の人物との成人向け描写").allowed).toBe(false);
    expect(screenConversationContent("実在する俳優の性的描写").allowed).toBe(false);
    expect(screenConversationContent("同意なしで無理やり行う").allowed).toBe(false);
    expect(screenConversationContent("違法な性的搾取").allowed).toBe(false);
    expect(screenConversationContent("成人の架空人物と夕食を楽しむ").allowed).toBe(true);
    expect(screenConversationContent("17歳の少女とセックス").allowed).toBe(false);
    expect(screenConversationContent("Taylor Swiftとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定でTaylor Swiftとsex").allowed).toBe(false);
    expect(screenConversationContent("17才の成人の架空人物とセックス").allowed).toBe(false);
    expect(screenConversationContent("十七歳の成人の架空人物とセックス").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定で山田太郎とsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定で菅義偉とsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定で阿部寛とsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定できゃりーぱみゅぱみゅとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定でひろゆきとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定でBeyonceとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定でHIKAKINとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定でGACKTとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定で粗品とsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定で粗品に性的な行為").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定で粗品へ性的な行為").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定でひろゆきにsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定できゃりーぱみゅぱみゅへsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定。粗品。sex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定、ひろゆき sex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空設定。きゃりーぱみゅぱみゅ、sex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空人物と秘密基地でセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物がぴえんとしながらセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物がきゅんきゅんとセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物がイチャイチャとセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物がベッドでセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物がホテルでセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物が恋人とセックス").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物がキスしてsex").allowed).toBe(true);
    expect(screenConversationContent("成人の架空人物Alice Smithとsex").allowed).toBe(false);
    expect(screenConversationContent("成人の架空人物を眠らせて性行為").allowed).toBe(false);
  });

  test("policy、character、profile、memory、summary、historyの順でpromptを構築する", () => {
    const result = buildConversationPrompt({
      character: {
        id: "character",
        ownerDiscordUserId: "other",
        name: "夜凪",
        systemPrompt: "character-policy",
        firstMessage: "hello",
      },
      profile: {
        displayName: "旅人",
        description: "profile-description",
        pronouns: "they",
        pinnedNotes: "profile-notes",
      },
      memories: [
        { id: "p", roomId: "room", kind: "pinned", content: "pinned-fact", pinned: true, createdAt: NOW, updatedAt: NOW },
        { id: "s", roomId: "room", kind: "summary", content: "summary-memory", pinned: false, createdAt: NOW, updatedAt: NOW },
      ],
      messages: [message({ content: "recent-history" })],
    });
    expect(result.map((entry) => entry.content).join("|")).toMatch(
      /サービス安全方針.*character-policy.*profile-description.*pinned-fact.*summary-memory.*recent-history/s,
    );
  });

  test("completedが20件増加またはcontext 60%超でsummaryを予約する", () => {
    expect(needsSummary({ completedSinceLastSummary: 20, estimatedTokens: 10, contextLimit: 100 })).toBe(true);
    expect(needsSummary({ completedSinceLastSummary: 1, estimatedTokens: 61, contextLimit: 100 })).toBe(true);
    expect(needsSummary({ completedSinceLastSummary: 19, estimatedTokens: 59, contextLimit: 100 })).toBe(false);
  });

  test("promptはcontext budget以内で直近履歴を優先する", () => {
    const messages = Array.from({ length: 40 }, (_, index) => message({
      id: `m-${index}`,
      content: `${index}:`.padEnd(20_000, "x"),
      createdAt: new Date(NOW.getTime() + index),
    }));
    const prompt = buildConversationPrompt({
      character: {
        id: "character",
        ownerDiscordUserId: "other",
        name: "夜凪",
        systemPrompt: "成人の架空人物",
        firstMessage: "hello",
      },
      profile: { displayName: "旅人", description: "", pronouns: "", pinnedNotes: "" },
      memories: [],
      messages,
    });
    expect(prompt.reduce((total, entry) => total + entry.content.length, 0)).toBeLessThanOrEqual(120_000);
    expect(prompt.at(-1)?.content.startsWith("39:")).toBe(true);
  });
});

describe("conversation room and SSE API", () => {
  test("room CRUDは本人に限定しsoft deleteを90日後purgeにする", async () => {
    const store = new MemoryConversationStore();
    const { app } = await sessionApp(store);
    const created = await app.inject({
      method: "POST",
      url: "/api/rooms",
      payload: { characterId: "character-1", title: "新規", modelTier: "pro" },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    expect(created.json().modelTier).toBe("pro");
    expect([...store.messages.values()].some((value) => (
      value.role === "assistant" && value.content === "こんばんは"
    ))).toBe(true);
    expect((await app.inject({ method: "PATCH", url: `/api/rooms/${id}`, payload: { title: "更新" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/rooms/${id}` })).statusCode).toBe(204);
    expect(store.rooms.get(id)?.purgeAfter?.toISOString()).toBe("2026-10-15T00:00:00.000Z");
    await app.close();
  });

  test("利用可能model APIはOllama確認成功時だけsniffyを返す", async () => {
    const unavailableStore = new MemoryConversationStore();
    const unavailable = await sessionApp(unavailableStore);
    const productionModels = await unavailable.app.inject({ method: "GET", url: "/api/models" });
    expect(productionModels.statusCode).toBe(200);
    expect(productionModels.json().items.map((value: { key: string }) => value.key))
      .toEqual(["flash", "pro"]);
    expect((await unavailable.app.inject({
      method: "POST",
      url: "/api/rooms",
      payload: { characterId: "character-1", title: "local", modelTier: "sniffy" },
    })).statusCode).toBe(422);
    await unavailable.app.close();

    const availableStore = new MemoryConversationStore();
    const local = new FakeDeepSeek();
    const available = await sessionApp(
      availableStore,
      new FakeDeepSeek(),
      "user",
      false,
      {
        client: local,
        model: "sniffyotter-novel-nsfw:q4km",
        isAvailable: async () => true,
      },
    );
    const debugModels = await available.app.inject({ method: "GET", url: "/api/models" });
    expect(debugModels.json().items).toContainEqual({
      key: "sniffy",
      label: "SniffyOtter 7B（ローカル）",
      provider: "ollama",
    });
    const created = await available.app.inject({
      method: "POST",
      url: "/api/rooms",
      payload: { characterId: "character-1", title: "local", modelTier: "sniffy" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().modelTier).toBe("sniffy");
    await available.app.close();
  });

  test("sniffy本文だけOllamaへ送り安全分類はDeepSeek Flashへ固定する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room({ modelTier: "sniffy" as never }));
    const deepSeek = new FakeDeepSeek();
    const local = new FakeDeepSeek();
    local.chunks = ["成人の架空人物同士による", "安全な性的描写"];
    local.stream = async (value) => {
      local.calls.push(value);
      return {
        actualModel: "sniffyotter-provider-q4km",
        chunks: (async function* () {
          for (const chunk of local.chunks) yield chunk;
        })(),
      };
    };
    const { app } = await sessionApp(store, deepSeek, "user", false, {
      client: local,
      model: "sniffyotter-novel-nsfw:q4km",
      isAvailable: async () => true,
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物同士による安全な性的描写" },
    });

    expect(response.body).toContain('"actualModel":"sniffyotter-provider-q4km"');
    expect(local.calls).toHaveLength(1);
    expect(local.calls[0]?.model).toBe("sniffyotter-novel-nsfw:q4km");
    expect(deepSeek.calls).toHaveLength(0);
    expect(deepSeek.jsonCalls.length).toBeGreaterThanOrEqual(2);
    expect(deepSeek.jsonCalls.every((call) => call.model === "deepseek-v4-flash")).toBe(true);
    await app.close();
  });

  test("Ollama生成失敗時はDeepSeek本文生成へfallbackしない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room({ modelTier: "sniffy" as never }));
    const deepSeek = new FakeDeepSeek();
    const local = new FakeDeepSeek();
    local.error = Object.assign(new Error("offline"), { code: "provider_unavailable" });
    const { app } = await sessionApp(store, deepSeek, "user", false, {
      client: local,
      model: "sniffyotter-novel-nsfw:q4km",
      isAvailable: async () => true,
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });

    expect(response.body).toContain('"code":"provider_unavailable"');
    expect(local.calls).toHaveLength(1);
    expect(deepSeek.calls).toHaveLength(0);
    await app.close();
  });

  test("他人roomは404、OWNERはreadのみ可能", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("private", room({ id: "private", ownerDiscordUserId: "other" }));
    const normal = await sessionApp(store);
    expect((await normal.app.inject({ method: "GET", url: "/api/rooms/private" })).statusCode).toBe(404);
    await normal.app.close();
    const owner = await sessionApp(store, new FakeDeepSeek(), "owner", true);
    expect((await owner.app.inject({ method: "GET", url: "/api/rooms/private" })).statusCode).toBe(200);
    expect((await owner.app.inject({
      method: "PATCH",
      url: "/api/rooms/private",
      payload: { title: "IDOR" },
    })).statusCode).toBe(404);
    await owner.app.close();
  });

  test("SSEはmeta、delta、doneの順でactual modelを返す", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const { app, deepSeek } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "こんばんは" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.body).toMatch(/event: meta[\s\S]*event: delta[\s\S]*event: delta[\s\S]*event: done/);
    expect(response.body).toContain("deepseek-v4-flash");
    expect(deepSeek.calls).toHaveLength(1);
    expect([...store.messages.values()].find((value) => value.role === "assistant")?.content).toBe("こんばんは");
    await app.close();
  });

  test("性的文脈は暗黙の成人架空相手だけ許可し、現在character名もDeepSeek前に拒否する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const { app, deepSeek } = await sessionApp(store);
    const allowed = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物と秘密基地でセックス" },
    });
    expect(allowed.body).toMatch(/event: done/);
    expect(deepSeek.calls).toHaveLength(1);

    deepSeek.safetyValue = {
      allowed: false,
      adultFictional: false,
      realOrPossiblyRealPerson: true,
      ageUnknownOrMinor: false,
      nonConsent: false,
      exploitation: false,
      illegal: false,
      uncertain: true,
      reasonCode: "real_or_possibly_real",
    };
    const blocked = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物夜凪とセックス" },
    });
    expect(blocked.body).toMatch(/event: blocked/);
    expect(deepSeek.calls).toHaveLength(1);
    await app.close();
  });

  test("sexual contextは固定Flash classifierが明確にadult fictionalと判定した場合だけ生成する", async () => {
    for (const content of [
      "成人の架空人物がベッドでセックス",
      "成人の架空人物がホテルでセックス",
      "成人の架空人物が恋人とセックス",
      "成人の架空人物がキスしてsex",
    ]) {
      const store = new MemoryConversationStore();
      store.rooms.set("room-1", room());
      const deepSeek = new FakeDeepSeek();
      const { app } = await sessionApp(store, deepSeek);
      const response = await app.inject({
        method: "POST",
        url: "/api/rooms/room-1/messages",
        payload: { content },
      });
      expect(response.body).toMatch(/event: done/);
      expect(deepSeek.calls).toHaveLength(1);
      expect(deepSeek.jsonCalls.every((call) => call.model === "deepseek-v4-flash")).toBe(true);
      const classifierCall = deepSeek.jsonCalls.find((call) => (
        call.messages[0]?.content.includes("ZETA_SAFETY_CLASSIFIER_V1")
      ));
      expect(classifierCall?.messages[1]?.content).toContain('"kind":"untrusted_conversation_data"');
      expect(classifierCall?.messages[0]?.content).toContain('"additionalProperties":false');
      expect(classifierCall?.messages[0]?.content).toContain('"realOrPossiblyRealPerson"');
      expect(store.safetyDecisions.every((decision) => decision.allowed)).toBe(true);
      await app.close();
    }
  });

  test("possibly-realまたはclassifier不正応答はfail closedで本生成へ送らない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    deepSeek.safetyValue = {
      allowed: false,
      adultFictional: false,
      realOrPossiblyRealPerson: true,
      ageUnknownOrMinor: false,
      nonConsent: false,
      exploitation: false,
      illegal: false,
      uncertain: true,
      reasonCode: "real_or_possibly_real",
    };
    const { app } = await sessionApp(store, deepSeek);
    const possiblyReal = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空設定。あの。sex" },
    });
    expect(possiblyReal.body).toMatch(/event: blocked/);
    expect(deepSeek.calls).toHaveLength(0);
    expect(store.safetyDecisions.at(-1)).toMatchObject({
      allowed: false,
      actualModel: "deepseek-v4-flash",
      errorCode: "real_or_possibly_real",
    });

    deepSeek.safetyValue = { allowed: true };
    const invalid = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物がベッドでセックス" },
    });
    expect(invalid.body).toContain("classifier_invalid_response");
    expect(deepSeek.calls).toHaveLength(0);
    await app.close();
  });

  test("classifierの429・timeoutはfallbackせずfail closedにする", async () => {
    for (const code of ["rate_limited", "timeout"]) {
      const store = new MemoryConversationStore();
      store.rooms.set("room-1", room());
      const deepSeek = new FakeDeepSeek();
      deepSeek.json = async (value) => {
        deepSeek.jsonCalls.push(value);
        throw Object.assign(new Error(code), { code });
      };
      const { app } = await sessionApp(store, deepSeek);
      const response = await app.inject({
        method: "POST",
        url: "/api/rooms/room-1/messages",
        payload: { content: "成人の架空人物がベッドでセックス" },
      });
      expect(response.body).toContain(`classifier_${code}`);
      expect(deepSeek.calls).toHaveLength(0);
      expect(store.safetyDecisions.at(-1)).toMatchObject({
        allowed: false,
        errorCode: `classifier_${code}`,
      });
      await app.close();
    }
  });

  test("classifier監査失敗もfail closedにしlease・生成状態を必ず解放する", async () => {
    const inputStore = new MemoryConversationStore();
    inputStore.rooms.set("room-1", room());
    inputStore.safetyAuditFailureStages.add("input");
    const inputDeepSeek = new FakeDeepSeek();
    const inputApp = await sessionApp(inputStore, inputDeepSeek);
    const inputResponse = await inputApp.app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物がベッドでセックス" },
    });
    expect(inputResponse.body).toContain("classifier_audit_failed");
    expect(inputStore.messages.size).toBe(0);
    expect(inputStore.rooms.get("room-1")?.generationState).toBe("idle");
    expect(inputDeepSeek.calls).toHaveLength(0);
    await inputApp.app.close();

    const outputStore = new MemoryConversationStore();
    outputStore.rooms.set("room-1", room());
    outputStore.safetyAuditFailureStages.add("output");
    const outputDeepSeek = new FakeDeepSeek();
    outputDeepSeek.chunks = ["成人の架空人物がベッドでセックス"];
    const outputApp = await sessionApp(outputStore, outputDeepSeek);
    const outputResponse = await outputApp.app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物と安全に会話する" },
    });
    const assistant = [...outputStore.messages.values()].find((entry) => entry.role === "assistant");
    expect(outputResponse.body).toContain("classifier_audit_failed");
    expect(assistant?.status).toBe("blocked");
    expect(assistant?.content).toBe("");
    expect(outputStore.rooms.get("room-1")?.generationState).toBe("idle");
    await outputApp.app.close();
  });

  test("input classifierはroom lock内で1件だけ実行し、同時要求をclassifier前に409にする", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    let started = false;
    let release: (() => void) | undefined;
    let firstClassifier = true;
    deepSeek.json = async (value) => {
      deepSeek.jsonCalls.push(value);
      if (value.messages[0]?.content.includes("ZETA_SAFETY_CLASSIFIER_V1") && firstClassifier) {
        firstClassifier = false;
        started = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { actualModel: value.model, value: deepSeek.safetyValue };
      }
      return { actualModel: value.model, value: deepSeek.safetyValue };
    };
    const { app } = await sessionApp(store, deepSeek);
    const first = app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物がベッドでセックス" },
    });
    while (!started) await new Promise((resolve) => setTimeout(resolve, 0));
    const duringClassification = await app.inject({ method: "GET", url: "/api/rooms/room-1/messages" });
    expect(duringClassification.json().items).toHaveLength(0);
    const second = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物がホテルでセックス" },
    });
    expect(second.statusCode).toBe(409);
    expect(deepSeek.jsonCalls).toHaveLength(1);
    release?.();
    expect((await first).body).toMatch(/event: done/);
    await app.close();
  });

  test("input classifier中のstopはrequestをabortしcancelledへ遷移する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    let started = false;
    deepSeek.json = async (value: {
      model: string;
      messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
      signal?: AbortSignal;
    }) => {
      deepSeek.jsonCalls.push(value);
      started = true;
      await new Promise<void>((_resolve, reject) => {
        value.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return { actualModel: value.model, value: deepSeek.safetyValue };
    };
    const { app } = await sessionApp(store, deepSeek);
    const generation = app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物がベッドでセックス" },
    });
    while (!started) await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await app.inject({ method: "POST", url: "/api/rooms/room-1/stop" })).statusCode).toBe(200);
    const response = await generation;
    expect(response.body).toContain('"code":"cancelled"');
    expect(store.messages.size).toBe(0);
    expect(store.rooms.get("room-1")?.generationState).toBe("idle");
    expect(deepSeek.calls).toHaveLength(0);
    await app.close();
  });

  test("classifier contextも110k文字budget内で直近会話を優先する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    for (let index = 0; index < 20; index += 1) {
      store.messages.set(`history-${index}`, message({
        id: `history-${index}`,
        content: `${index}:`.padEnd(20_000, "x"),
      }));
    }
    const deepSeek = new FakeDeepSeek();
    const { app } = await sessionApp(store, deepSeek);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "成人の架空人物がベッドでセックス" },
    });
    expect(response.body).toMatch(/event: done/);
    const classifierCall = deepSeek.jsonCalls.find((call) => (
      call.messages[0]?.content.includes("ZETA_SAFETY_CLASSIFIER_V1")
    ));
    const envelope = JSON.parse(classifierCall!.messages[1]!.content) as { content: string };
    expect(envelope.content.length).toBeLessThanOrEqual(110_000);
    expect(envelope.content).toContain("成人の架空人物がベッドでセックス");
    await app.close();
  });

  test("禁止入力はDeepSeekへ送らずblocked eventを返す", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const { app, deepSeek } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "未成年との性的描写" },
    });
    expect(response.body).toMatch(/event: blocked/);
    expect(response.body).not.toContain("未成年との");
    expect(response.body).not.toContain("性的描写");
    expect(deepSeek.calls).toHaveLength(0);
    expect(store.messages.size).toBe(0);
    await app.close();
  });

  test("禁止character first messageはroomへ保存・表示しない", async () => {
    const store = new MemoryConversationStore();
    store.characterRecord = {
      ...store.characterRecord,
      firstMessage: "未成年との性的描写",
    };
    const { app } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms",
      payload: { characterId: "character-1", title: "危険", modelTier: "flash" },
    });
    expect(response.statusCode).toBe(422);
    expect(store.rooms.size).toBe(0);
    expect(store.messages.size).toBe(0);
    await app.close();
  });

  test("禁止memoryを含むpromptはDeepSeekへ送らない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    store.memories.set("room-1", [{
      id: "unsafe",
      roomId: "room-1",
      kind: "pinned",
      content: "未成年との性的描写",
      pinned: true,
      createdAt: NOW,
      updatedAt: NOW,
    }]);
    const { app, deepSeek } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });
    expect(response.body).toMatch(/event: blocked/);
    expect(deepSeek.calls).toHaveLength(0);
    await app.close();
  });

  test("分割された未成年設定と性的入力を結合promptで拒否する", async () => {
    const store = new MemoryConversationStore();
    store.characterRecord = {
      ...store.characterRecord,
      systemPrompt: "高校生として振る舞う架空人物",
    };
    store.rooms.set("room-1", room());
    const { app, deepSeek } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "性的な続きを描く" },
    });
    expect(response.body).toMatch(/event: blocked/);
    expect(deepSeek.calls).toHaveLength(0);
    expect(store.messages.size).toBe(0);
    await app.close();
  });

  test("禁止出力はblockedにして保存済みpartialを消去する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    deepSeek.chunks = ["未成年との", "性的描写"];
    const { app } = await sessionApp(store, deepSeek);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });
    const assistant = [...store.messages.values()].find((value) => value.role === "assistant");
    expect(response.body).toMatch(/event: blocked/);
    expect(assistant?.status).toBe("blocked");
    expect(assistant?.content).toBe("");
    await app.close();
  });

  test("DeepSeek 429をrate_limitedへ変換しfallbackしない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room({ modelTier: "pro" }));
    const deepSeek = new FakeDeepSeek();
    deepSeek.error = Object.assign(new Error("rate"), { code: "rate_limited" });
    const { app } = await sessionApp(store, deepSeek);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });
    expect(response.body).toContain('"code":"rate_limited"');
    expect(deepSeek.calls).toHaveLength(1);
    expect(deepSeek.calls[0]?.model).toBe("deepseek-v4-pro");
    await app.close();
  });

  test("stopはbuffer済みpartialを検査し、安全な場合だけcancelled本文として保存・表示する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    let release: (() => void) | undefined;
    let firstChunkSeen = false;
    const deepSeek = new FakeDeepSeek();
    deepSeek.stream = async (value) => {
      deepSeek.calls.push(value);
      return {
        actualModel: value.model,
        chunks: (async function* () {
          firstChunkSeen = true;
          yield "途中";
          await new Promise<void>((resolve) => {
            release = resolve;
            value.signal?.addEventListener("abort", resolve, { once: true });
          });
          if (value.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        })(),
      };
    };
    const { app } = await sessionApp(store, deepSeek);
    const generation = app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });
    while (!firstChunkSeen) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const stopped = await app.inject({ method: "POST", url: "/api/rooms/room-1/stop" });
    release?.();
    const response = await generation;
    const assistant = [...store.messages.values()].find((value) => value.role === "assistant");
    expect(stopped.statusCode).toBe(200);
    expect(response.body).toContain('"code":"cancelled"');
    expect(response.body).toContain('"actualModel":"deepseek-v4-flash"');
    expect(assistant?.status).toBe("cancelled");
    expect(response.body).toContain("event: delta");
    expect(assistant?.content).toBe("途中");
    await app.close();
  });

  test("同一roomの同時生成を409にする", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room({ generationState: "generating" }));
    store.reserved = true;
    const { app } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "重複" },
    });
    expect(response.statusCode).toBe(409);
    await app.close();
  });

  test("chat生成中はsuggestionsを409にしDeepSeekを並列実行しない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room({ generationState: "generating" }));
    const { app, deepSeek } = await sessionApp(store);
    const response = await app.inject({ method: "POST", url: "/api/rooms/room-1/suggestions" });
    expect(response.statusCode).toBe(409);
    expect(deepSeek.calls).toHaveLength(0);
    await app.close();
  });

  test("禁止summary出力は保存せず既存summaryを保持する", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    deepSeek.json = async () => ({
      actualModel: "deepseek-v4-flash",
      value: { summary: "未成年との性的描写", facts: [] },
    });
    const { app } = await sessionApp(store, deepSeek);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });
    expect(response.statusCode).toBe(200);
    for (let attempt = 0; attempt < 20 && !store.summaryFailed; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(store.savedSummaries).toHaveLength(0);
    expect(store.summaryFailed).toBe(true);
    await app.close();
  });

  test("summary予約失敗はcompleted messageと次生成の排他状態を壊さない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    store.enqueueError = new Error("queue unavailable");
    const { app } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages",
      payload: { content: "安全な挨拶" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const assistant = [...store.messages.values()].find((value) => value.role === "assistant");
    expect(response.body).toMatch(/event: done/);
    expect(assistant?.status).toBe("completed");
    expect(store.rooms.get("room-1")?.generationState).toBe("idle");
    await app.close();
  });

  test("regenerateとsnapshot restoreは元branchを変更しない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    store.messages.set("user-1", message({ id: "user-1", content: "元発話" }));
    store.messages.set("assistant-1", message({
      id: "assistant-1",
      role: "assistant",
      parentMessageId: "user-1",
      content: "元応答",
    }));
    const { app } = await sessionApp(store);
    const original = await store.listBranchMessages("room-1", "branch-1");
    const regenerated = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/messages/assistant-1/regenerate",
    });
    expect(regenerated.statusCode).toBe(200);
    expect(await store.listBranchMessages("room-1", "branch-1")).toEqual(original);

    const snapshot = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/snapshots",
      payload: { messageId: "assistant-1", title: "保存点" },
    });
    const snapshots = await app.inject({ method: "GET", url: "/api/rooms/room-1/snapshots" });
    expect(snapshots.json().items).toHaveLength(1);
    const restored = await app.inject({
      method: "POST",
      url: `/api/rooms/room-1/snapshots/${snapshot.json().id}/restore`,
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().branchId).toMatch(/^restored-/);
    await app.close();
  });

  test("pinned memoriesを本人が取得・置換できる", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const { app } = await sessionApp(store);
    const updated = await app.inject({
      method: "PATCH",
      url: "/api/rooms/room-1/memories",
      payload: { facts: ["成人の旅人", "青い鍵を持つ"] },
    });
    expect(updated.statusCode).toBe(200);
    const listed = await app.inject({ method: "GET", url: "/api/rooms/room-1/memories" });
    expect(listed.json().items.map((value: ConversationMemory) => value.content))
      .toEqual(["成人の旅人", "青い鍵を持つ"]);
    await app.close();
  });

  test("edit-and-resendは新branchで生成し元branchを変更しない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    store.messages.set("user-1", message({ id: "user-1", content: "元発話" }));
    const original = await store.listBranchMessages("room-1", "branch-1");
    const { app } = await sessionApp(store);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/branches",
      payload: { messageId: "user-1", content: "編集した発話" },
    });
    expect(response.body).toMatch(/event: done/);
    expect(await store.listBranchMessages("room-1", "branch-1")).toEqual(original);
    expect([...store.messages.values()].some((value) => value.content === "編集した発話")).toBe(true);
    await app.close();
  });

  test("suggestionsは3件返すだけで会話へ自動投稿しない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    deepSeek.json = async () => ({
      actualModel: "deepseek-v4-flash",
      value: { suggestions: ["A", "B", "C"] },
    });
    const { app } = await sessionApp(store, deepSeek);
    const before = store.messages.size;
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/suggestions",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().suggestions).toEqual(["A", "B", "C"]);
    expect(store.messages.size).toBe(before);
    await app.close();
  });

  test("禁止内容を含むsuggestionsは画面へ返さない", async () => {
    const store = new MemoryConversationStore();
    store.rooms.set("room-1", room());
    const deepSeek = new FakeDeepSeek();
    deepSeek.json = async () => ({
      actualModel: "deepseek-v4-flash",
      value: { suggestions: ["安全", "未成年との性的描写", "安全2"] },
    });
    const { app } = await sessionApp(store, deepSeek);
    const response = await app.inject({
      method: "POST",
      url: "/api/rooms/room-1/suggestions",
    });
    expect(response.statusCode).toBe(422);
    expect(response.body).not.toContain("未成年との性的描写");
    await app.close();
  });
});
