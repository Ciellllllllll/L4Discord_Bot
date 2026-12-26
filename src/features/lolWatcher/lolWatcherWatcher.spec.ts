import assert from "node:assert/strict";
import { startLolWatcher } from "./lolWatcherWatcher.js";

const noop = (): void => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop };

async function run(): Promise<void> {
  // 定期巡回は同じクライアントを使い回し、2回目の巡回で終了済みの試合を取り直さない
  const statuses = new Map<string, string | null>([["notification_channel_id", "channel-1"]]);
  const accountRow = {
    account_key: "a#jp",
    account_key_norm: "a#jp",
    user_id: null,
    channel_id: null,
    enabled: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  // M1 は通知済み、M2 は未通知。通知を保存した試合は、次の巡回から通知済みになる
  const notifiedGameIds = new Set(["M1"]);
  let notificationLookups = 0;
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("INSERT INTO lol_watcher_status")) {
      statuses.set(String(params[0]), params[1] === null ? null : String(params[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM lol_watcher_status WHERE key = $1")) {
      if (!statuses.has(String(params[0]))) return { rows: [], rowCount: 0 };
      return {
        rows: [{ key: params[0], value: statuses.get(String(params[0])) ?? null, updated_at: new Date().toISOString() }],
        rowCount: 1,
      };
    }
    if (sql.includes("FROM lol_watcher_accounts") && sql.includes("WHERE enabled = true")) {
      return { rows: [accountRow], rowCount: 1 };
    }
    if (sql.includes("SELECT game_id FROM lol_watcher_notifications")) {
      notificationLookups += 1;
      const rows = (params[1] as string[])
        .filter((gameId) => notifiedGameIds.has(gameId))
        .map((gameId) => ({ game_id: gameId }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("INSERT INTO lol_watcher_notifications")) {
      notifiedGameIds.add(String(params[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM lol_watcher_active_games")) {
      return { rows: [], rowCount: 0 };
    }
    if (
      sql.includes("CREATE TABLE")
      || sql.includes("CREATE INDEX")
      || sql.startsWith("UPDATE lol_watcher_active_games")
    ) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  const mainPgPool = { query };
  const channel = {
    id: "channel-1",
    guildId: "guild-1",
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    isThread: () => false,
    send: async () => ({ id: "message-1" }),
    messages: { fetch: async () => null },
  };

  const requestedMatchIds: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/accounts/by-riot-id/")) {
      return new Response(JSON.stringify({ puuid: "p1", gameName: "a", tagLine: "jp" }), { status: 200 });
    }
    if (url.pathname.includes("/active-games/")) {
      return new Response("{}", { status: 404 });
    }
    if (url.pathname.endsWith("/ids")) {
      return new Response(JSON.stringify(["M1", "M2"]), { status: 200 });
    }
    if (url.pathname.includes("/lol/match/v5/matches/")) {
      const matchId = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      requestedMatchIds.push(matchId);
      return new Response(JSON.stringify({
        metadata: { matchId, participants: [] },
        info: {
          queueId: 420,
          gameDuration: 1800,
          gameEndTimestamp: 1760000000000,
          participants: [{
            puuid: "p1",
            championId: 103,
            championName: "Ahri",
            kills: 3,
            deaths: 1,
            assists: 4,
            win: true,
            challenges: { killParticipation: 0.5 },
          }],
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected url: ${url.pathname}`);
  }) as typeof fetch;

  const ctx = {
    config: {
      DEEPLOL_WATCHER_ENABLED: true,
      RIOT_API_KEY: "test-key",
      RIOT_PLATFORM_ID: "JP1",
      RIOT_REGIONAL_ROUTING: "asia",
      RIOT_REQUEST_TIMEOUT_MS: 1000,
      DEEPLOL_ACTIVE_STALE_MS: 3600000,
      DEEPLOL_MATCH_URL_TEMPLATE: "",
      DEEPLOL_POLL_INTERVAL_MS: 120000,
    },
    log,
    client: { channels: { fetch: async () => channel } },
    mainPgPool,
  };
  let controller: Awaited<ReturnType<typeof startLolWatcher>> = null;
  try {
    controller = await startLolWatcher(ctx as never);
    assert.ok(controller);
    const first = await controller.scanNow();
    assert.equal(first.started, true);
    assert.deepEqual(requestedMatchIds, ["M1", "M2"]);
    assert.equal(notificationLookups, 1);
    const second = await controller.scanNow();
    assert.equal(second.started, true);
    assert.deepEqual(requestedMatchIds, ["M1", "M2"]);
    assert.equal(notificationLookups, 2);
    if (first.started) assert.equal(first.result.completedGames, 1);
    if (second.started) assert.equal(second.result.completedGames, 0);
  } finally {
    controller?.stop();
    globalThis.fetch = originalFetch;
  }
}

await run();
console.log("lolWatcherWatcher.spec.ts passed");
