import assert from "node:assert/strict";
import { LolWatcherRiotClient } from "./lolWatcherClient.js";

const config = {
  RIOT_PLATFORM_ID: "JP1",
  RIOT_REGIONAL_ROUTING: "asia",
  RIOT_API_KEY: "test-key",
  RIOT_REQUEST_TIMEOUT_MS: 1000,
  DEEPLOL_MATCH_URL_TEMPLATE: "",
} as never;

type FakeAccount = { puuid: string; gameName: string; tagLine: string };

type FakeMatchParticipant = {
  puuid: string;
  championName: string;
  kills: number;
  deaths: number;
  assists: number;
  win: boolean;
};

function matchDto(matchId: string, participants: FakeMatchParticipant[]): unknown {
  return {
    metadata: { matchId, participants: [] },
    info: {
      queueId: 420,
      gameDuration: 1800,
      gameEndTimestamp: 1760000000000,
      participants: participants.map((participant) => ({
        ...participant,
        championId: 103,
        challenges: { killParticipation: 0.5 },
      })),
    },
  };
}

function installFakeRiotFetch(state: {
  accounts: Map<string, FakeAccount>;
  idsByPuuid: Map<string, string[]>;
  matches: Map<string, unknown>;
  idsFailure: Set<string>;
  matchFailure: Map<string, { status: number } | { throw: string }>;
  requestedMatchIds: string[];
  requestedIds: string[];
}): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    if (path.includes("/riot/account/v1/accounts/by-riot-id/")) {
      const accountPath = path.split("/accounts/by-riot-id/")[1] ?? "";
      const [gameName, tagLine] = accountPath.split("/");
      const account = state.accounts.get(`${decodeURIComponent(gameName ?? "")}#${decodeURIComponent(tagLine ?? "")}`);
      if (!account) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(account), { status: 200 });
    }
    if (path.includes("/lol/spectator/v5/active-games/by-summoner/")) {
      return new Response("{}", { status: 404 });
    }
    if (path.includes("/lol/match/v5/matches/by-puuid/")) {
      const puuid = path.split("/by-puuid/")[1]?.split("/")[0] ?? "";
      state.requestedIds.push(puuid);
      if (state.idsFailure.has(puuid)) return new Response("error", { status: 500 });
      return new Response(JSON.stringify(state.idsByPuuid.get(puuid) ?? []), { status: 200 });
    }
    if (path.includes("/lol/match/v5/matches/")) {
      const matchId = path.split("/lol/match/v5/matches/")[1] ?? "";
      state.requestedMatchIds.push(matchId);
      const failure = state.matchFailure.get(matchId);
      if (failure) {
        if ("throw" in failure) throw new Error(failure.throw);
        return new Response("error", { status: failure.status });
      }
      const match = state.matches.get(matchId);
      if (!match) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(match), { status: 200 });
    }
    throw new Error(`unexpected url: ${path}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function createFakeState(accounts: FakeAccount[], idsByPuuid: Map<string, string[]>, matches: Map<string, unknown>) {
  const state = {
    accounts: new Map(accounts.map((account) => [`${account.gameName}#${account.tagLine}`, account])),
    idsByPuuid,
    matches,
    idsFailure: new Set<string>(),
    matchFailure: new Map<string, { status: number } | { throw: string }>(),
    requestedMatchIds: [] as string[],
    requestedIds: [] as string[],
  };
  return state;
}

const participant = (puuid: string, championName: string, kills: number): FakeMatchParticipant => ({
  puuid,
  championName,
  kills,
  deaths: 1,
  assists: 2,
  win: kills > 5,
});

async function run(): Promise<void> {
  // 2回目以降は終了済みの試合詳細を取り直さず、同じ結果を返す。呼び出し側の書き換えも記憶に影響しない
  {
    const state = createFakeState([{ puuid: "p1", gameName: "a", tagLine: "jp" }], new Map([["p1", ["M1", "M2"]]]), new Map([
      ["M1", matchDto("M1", [participant("p1", "Ahri", 7)])],
      ["M2", matchDto("M2", [participant("p1", "Lux", 2)])],
    ]));
    const restore = installFakeRiotFetch(state);
    try {
      const client = new LolWatcherRiotClient(config);
      const first = await client.fetchState("a#jp");
      assert.equal(state.requestedMatchIds.length, 2);
      const second = await client.fetchState("a#jp");
      assert.equal(state.requestedMatchIds.length, 2);
      assert.deepEqual(second, first);

      assert.equal(first.ok, true);
      if (!first.ok || !second.ok) throw new Error("fetch failed");
      first.state.completedGames[0]!.kills = 999;
      first.state.completedGames[0]!.championName = "Changed";
      first.state.completedGames.push({ ...first.state.completedGames[1]!, gameId: "M3" });
      const third = await client.fetchState("a#jp");
      assert.equal(state.requestedMatchIds.length, 2);
      assert.equal(third.ok, true);
      if (!third.ok) throw new Error("fetch failed");
      assert.deepEqual(third.state.completedGames.map((game) => game.gameId), ["M1", "M2"]);
      assert.equal(third.state.completedGames[0]!.kills, 7);
      assert.equal(third.state.completedGames[0]!.championName, "Ahri");
    } finally {
      restore();
    }
  }

  // 新しい試合が増えたときは、その試合だけ取りに行き、一覧の順番どおり返す
  {
    const state = createFakeState([{ puuid: "p1", gameName: "a", tagLine: "jp" }], new Map([["p1", ["M1", "M2"]]]), new Map([
      ["M1", matchDto("M1", [participant("p1", "Ahri", 7)])],
      ["M2", matchDto("M2", [participant("p1", "Lux", 2)])],
      ["M3", matchDto("M3", [participant("p1", "Sona", 3)])],
    ]));
    const restore = installFakeRiotFetch(state);
    try {
      const client = new LolWatcherRiotClient(config);
      const first = await client.fetchState("a#jp");
      assert.equal(first.ok, true);

      state.idsByPuuid.set("p1", ["M3", "M1"]);
      state.requestedMatchIds.length = 0;
      const second = await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, ["M3"]);
      assert.equal(second.ok, true);
      if (!second.ok) throw new Error("fetch failed");
      assert.deepEqual(second.state.completedGames.map((game) => game.gameId), ["M3", "M1"]);
    } finally {
      restore();
    }
  }

  // 取得に失敗した試合や結果が null の試合は記憶せず、次の巡回で取り直す
  {
    const state = createFakeState([{ puuid: "p1", gameName: "a", tagLine: "jp" }], new Map([["p1", ["M1", "M2", "M3"]]]), new Map([
      ["M1", matchDto("M1", [participant("p1", "Ahri", 7)])],
      ["M2", matchDto("M2", [participant("p1", "Lux", 2)])],
      ["M3", matchDto("M3", [participant("p1", "Sona", 3)])],
    ]));
    const restore = installFakeRiotFetch(state);
    try {
      const client = new LolWatcherRiotClient(config);
      state.matchFailure.set("M2", { status: 429 });
      state.matchFailure.set("M3", { throw: "request timeout" });
      const first = await client.fetchState("a#jp");
      assert.equal(first.ok, true);
      if (!first.ok) throw new Error("fetch failed");
      assert.deepEqual(first.state.completedGames.map((game) => game.gameId), ["M1"]);

      state.matchFailure.set("M2", { status: 500 });
      state.matchFailure.delete("M3");
      state.matches.set("M3", matchDto("M3", [participant("other", "Sona", 3)]));
      state.requestedMatchIds.length = 0;
      const second = await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, ["M2", "M3"]);
      assert.equal(second.ok, true);
      if (!second.ok) throw new Error("fetch failed");
      assert.deepEqual(second.state.completedGames.map((game) => game.gameId), ["M1"]);

      state.matchFailure.delete("M2");
      state.matches.set("M3", matchDto("M3", [participant("p1", "Sona", 3)]));
      state.requestedMatchIds.length = 0;
      const third = await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, ["M2", "M3"]);
      assert.equal(third.ok, true);
      if (!third.ok) throw new Error("fetch failed");
      assert.deepEqual(third.state.completedGames.map((game) => game.gameId), ["M1", "M2", "M3"]);

      state.requestedMatchIds.length = 0;
      await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, []);
    } finally {
      restore();
    }
  }

  // 一覧から消えた試合は手放し、一覧の取得に失敗したときは記憶を消さない
  {
    const state = createFakeState([{ puuid: "p1", gameName: "a", tagLine: "jp" }], new Map([["p1", ["M1", "M2"]]]), new Map([
      ["M1", matchDto("M1", [participant("p1", "Ahri", 7)])],
      ["M2", matchDto("M2", [participant("p1", "Lux", 2)])],
    ]));
    const restore = installFakeRiotFetch(state);
    try {
      const client = new LolWatcherRiotClient(config);
      await client.fetchState("a#jp");

      state.idsByPuuid.set("p1", ["M2"]);
      state.requestedMatchIds.length = 0;
      const second = await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, []);
      assert.equal(second.ok, true);
      if (!second.ok) throw new Error("fetch failed");
      assert.deepEqual(second.state.completedGames.map((game) => game.gameId), ["M2"]);

      state.idsByPuuid.set("p1", ["M2", "M1"]);
      state.requestedMatchIds.length = 0;
      const third = await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, ["M1"]);
      assert.equal(third.ok, true);

      state.idsFailure.add("p1");
      state.requestedMatchIds.length = 0;
      const failedIds = await client.fetchState("a#jp");
      assert.equal(failedIds.ok, true);
      if (!failedIds.ok) throw new Error("fetch failed");
      assert.deepEqual(failedIds.state.completedGames, []);
      assert.deepEqual(state.requestedMatchIds, []);

      state.idsFailure.delete("p1");
      const recovered = await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, []);
      assert.equal(recovered.ok, true);
      if (!recovered.ok) throw new Error("fetch failed");
      assert.deepEqual(recovered.state.completedGames.map((game) => game.gameId), ["M2", "M1"]);
    } finally {
      restore();
    }
  }

  // 同じ試合にいる2アカウントでも、それぞれのプレイヤーの成績だけを返す
  {
    const state = createFakeState(
      [
        { puuid: "pA", gameName: "a", tagLine: "jp" },
        { puuid: "pB", gameName: "b", tagLine: "jp" },
      ],
      new Map([["pA", ["S1", "A1"]], ["pB", ["S1", "B1"]]]),
      new Map([
        ["S1", matchDto("S1", [participant("pA", "Ahri", 7), participant("pB", "Lux", 2)])],
        ["A1", matchDto("A1", [participant("pA", "Sona", 3)])],
        ["B1", matchDto("B1", [participant("pB", "Jinx", 1)])],
      ]),
    );
    const restore = installFakeRiotFetch(state);
    try {
      const client = new LolWatcherRiotClient(config);
      const resultA = await client.fetchState("a#jp");
      const resultB = await client.fetchState("b#jp");
      assert.equal(resultA.ok, true);
      assert.equal(resultB.ok, true);
      if (!resultA.ok || !resultB.ok) throw new Error("fetch failed");
      assert.deepEqual(resultA.state.completedGames.map((game) => [game.gameId, game.championName, game.kills]), [
        ["S1", "Ahri", 7],
        ["A1", "Sona", 3],
      ]);
      assert.deepEqual(resultB.state.completedGames.map((game) => [game.gameId, game.championName, game.kills]), [
        ["S1", "Lux", 2],
        ["B1", "Jinx", 1],
      ]);

      state.requestedMatchIds.length = 0;
      const resultA2 = await client.fetchState("a#jp");
      const resultB2 = await client.fetchState("b#jp");
      assert.deepEqual(state.requestedMatchIds, []);
      assert.deepEqual(resultA2, resultA);
      assert.deepEqual(resultB2, resultB);

      client.retainAccounts(["pA"]);
      state.requestedMatchIds.length = 0;
      await client.fetchState("b#jp");
      assert.deepEqual(state.requestedMatchIds, ["S1", "B1"]);
      state.requestedMatchIds.length = 0;
      await client.fetchState("a#jp");
      assert.deepEqual(state.requestedMatchIds, []);
    } finally {
      restore();
    }
  }
}

await run();
console.log("lolWatcherClient.spec.ts passed");
