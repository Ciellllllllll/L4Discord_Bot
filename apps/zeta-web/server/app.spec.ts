import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

describe("Zeta Web health endpoints", () => {
  test("GET /healthはDBへ接続せずlivenessを返す", async () => {
    const { buildZetaApp } = await import("./app.js");
    let queries = 0;
    const app = await buildZetaApp({
      readiness: {
        query: async () => {
          queries += 1;
        },
      },
    });

    const response = await app.inject({ method: "GET", url: "/health" });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(queries).toBe(0);
  });

  test("GET /readyはSELECT 1成功時にreadinessを返す", async () => {
    const { buildZetaApp } = await import("./app.js");
    const queries: string[] = [];
    const app = await buildZetaApp({
      readiness: {
        query: async (sql) => {
          queries.push(sql);
        },
      },
    });

    const response = await app.inject({ method: "GET", url: "/ready" });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ready" });
    expect(queries).toEqual(["SELECT 1"]);
  });

  test("GET /readyはDB失敗時に503を返す", async () => {
    const { buildZetaApp } = await import("./app.js");
    const app = await buildZetaApp({
      readiness: {
        query: async () => {
          throw new Error("database unavailable");
        },
      },
    });

    const response = await app.inject({ method: "GET", url: "/ready" });
    await app.close();

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready" });
  });
});

describe("Zeta Web security logging", () => {
  test("OAuth callbackのcodeとstateをrequestログへ含めない", async () => {
    const { serializeRequestForLog } = await import("./app.js");
    const serialized = serializeRequestForLog({
      method: "GET",
      url: "/auth/discord/callback?code=oauth-secret&state=state-secret",
      hostname: "localhost",
      ip: "127.0.0.1",
    });

    expect(serialized).toEqual({
      method: "GET",
      path: "/auth/discord/callback",
      host: "localhost",
      remoteAddress: "127.0.0.1",
    });
    expect(JSON.stringify(serialized)).not.toContain("oauth-secret");
    expect(JSON.stringify(serialized)).not.toContain("state-secret");
  });

  test("errorログ用pathnameからqueryを除去する", async () => {
    const { getSafeRequestPath } = await import("./app.js");

    expect(getSafeRequestPath("/auth/discord/callback?code=secret#fragment"))
      .toBe("/auth/discord/callback");
  });
});

describe("Zeta content route registration", () => {
  test("content options指定時にcharacter/upload routesを登録する", async () => {
    const { buildZetaApp } = await import("./app.js");
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      content: {
        store: {} as never,
        uploadService: {} as never,
      },
    });

    expect(app.hasRoute({ method: "POST", url: "/api/characters" })).toBe(true);
    expect(app.hasRoute({ method: "POST", url: "/api/uploads" })).toBe(true);
    expect(app.hasRoute({ method: "POST", url: "/api/assets/:id/review" })).toBe(true);
    await app.close();
  });

  test("production clientの/と/appへSPA indexを配信する", async () => {
    const { buildZetaApp } = await import("./app.js");
    const directory = await mkdtemp(join(tmpdir(), "zeta-client-"));
    await writeFile(join(directory, "index.html"), "<!doctype html><title>Zeta Client</title>");
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      clientDistDir: directory,
    });

    const home = await app.inject({ method: "GET", url: "/" });
    const workspace = await app.inject({ method: "GET", url: "/app" });
    const room = await app.inject({ method: "GET", url: "/app/rooms/room-1" });
    await app.close();
    await rm(directory, { recursive: true, force: true });

    expect(home.statusCode).toBe(200);
    expect(workspace.statusCode).toBe(200);
    expect(room.statusCode).toBe(200);
    expect(workspace.body).toContain("Zeta Client");
  });

  test("/app配下だけをSPA fallbackしAPI・auth・assetの404をindexへ変換しない", async () => {
    const { buildZetaApp } = await import("./app.js");
    const directory = await mkdtemp(join(tmpdir(), "zeta-client-"));
    await writeFile(join(directory, "index.html"), "<!doctype html><title>Zeta Client</title>");
    const app = await buildZetaApp({
      readiness: { query: async () => undefined },
      clientDistDir: directory,
    });

    const settings = await app.inject({ method: "GET", url: "/app/settings" });
    const missingApp = await app.inject({ method: "GET", url: "/app/missing" });
    const missingApi = await app.inject({ method: "GET", url: "/api/missing" });
    const missingAuth = await app.inject({ method: "GET", url: "/auth/missing" });
    const missingAsset = await app.inject({ method: "GET", url: "/api/assets/missing" });
    await app.close();
    await rm(directory, { recursive: true, force: true });

    expect(settings.statusCode).toBe(200);
    expect(missingApp.statusCode).toBe(200);
    expect(missingApp.body).toContain("Zeta Client");
    expect(missingApi.statusCode).toBe(404);
    expect(missingAuth.statusCode).toBe(404);
    expect(missingAsset.statusCode).toBe(404);
    expect(missingApi.body).not.toContain("Zeta Client");
  });
});

describe("Zeta conversation route registration", () => {
  test("conversation options指定時にroom/message routesを登録する", async () => {
    const { buildZetaApp } = await import("./app.js");
    const app = await buildZetaApp({
      readiness: { query: async () => ({ rows: [] }) },
      conversation: {
        store: {
          getCharacterForRoom: async () => null,
          createRoom: async (value) => value,
          listRooms: async () => [],
          getRoom: async () => null,
          updateOwnedRoom: async () => null,
          softDeleteOwnedRoom: async () => false,
          listBranchMessages: async () => [],
          getPromptContext: async () => ({
            profile: { displayName: "", description: "", pronouns: "", pinnedNotes: "" },
            memories: [],
            messages: [],
          }),
          acquireGenerationLease: async () => null,
          beginClassifiedGeneration: async () => null,
          releaseGenerationLease: async () => undefined,
          appendAssistantDelta: async () => undefined,
          replaceAssistantContent: async () => undefined,
          finishGeneration: async () => {
            throw new Error("unused");
          },
          requestCancellation: async () => false,
          createBranchFromMessage: async () => null,
          createSnapshot: async (value) => value,
          listSnapshots: async () => [],
          restoreSnapshot: async () => null,
          replacePinnedMemories: async () => null,
          enqueueSummaryIfNeeded: async () => false,
          beginAuxiliaryGeneration: async () => true,
          finishAuxiliaryGeneration: async () => undefined,
        },
        deepSeek: {
          stream: async () => ({ actualModel: "flash", chunks: (async function* () {})() }),
          json: async () => ({ actualModel: "flash", value: {} }),
        },
        models: { flash: "deepseek-v4-flash", pro: "deepseek-v4-pro" },
      },
    });
    expect(app.hasRoute({ method: "GET", url: "/api/rooms/:id" })).toBe(true);
    expect(app.hasRoute({ method: "POST", url: "/api/rooms/:id/messages" })).toBe(true);
    await app.close();
  });
});
