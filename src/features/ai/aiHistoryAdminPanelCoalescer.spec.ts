import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  AiHistoryAdminPanelCoalescer,
  scheduleAiHistoryAdminPanelUpdate,
  stopAiHistoryAdminPanelUpdates,
} from "./aiHistoryAdminPanelCoalescer.js";

async function waitUntil(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("waitUntil timed out");
    }
    await delay(5);
  }
}

test("AiHistoryAdminPanelCoalescer coalesces 20 rapid requests into two runs", async () => {
  let runs = 0;
  let releaseFirstRun!: () => void;
  const firstRunGate = new Promise<void>((resolve) => {
    releaseFirstRun = resolve;
  });
  const errors: unknown[] = [];
  const coalescer = new AiHistoryAdminPanelCoalescer(
    async () => {
      runs += 1;
      if (runs === 1) {
        await firstRunGate;
      }
    },
    (error) => errors.push(error),
    20,
  );

  try {
    for (let i = 0; i < 20; i += 1) {
      coalescer.request();
    }
    await delay(10);
    assert.equal(runs, 1, "the leading run starts immediately and stays in flight");

    releaseFirstRun();
    await waitUntil(() => runs === 2);
    await delay(60);
    assert.equal(runs, 2, "requests during the run are merged into one trailing run");
    assert.deepEqual(errors, []);
  } finally {
    coalescer.stop();
  }
});

test("AiHistoryAdminPanelCoalescer reflects a request made while a run is in progress at the trailing run", async () => {
  const appliedSnapshots: string[] = [];
  let latestHistory = "first";
  let releaseFirstRun!: () => void;
  const firstRunGate = new Promise<void>((resolve) => {
    releaseFirstRun = resolve;
  });
  let runs = 0;
  const coalescer = new AiHistoryAdminPanelCoalescer(
    async () => {
      runs += 1;
      appliedSnapshots.push(latestHistory);
      if (runs === 1) {
        await firstRunGate;
      }
    },
    () => undefined,
    20,
  );

  try {
    coalescer.request();
    latestHistory = "second";
    coalescer.request();
    releaseFirstRun();
    await waitUntil(() => runs === 2);
    assert.deepEqual(appliedSnapshots, ["first", "second"]);
    coalescer.stop();
  } finally {
    coalescer.stop();
  }
});

test("AiHistoryAdminPanelCoalescer merges a follow-up request within the trailing window", async () => {
  let runs = 0;
  const coalescer = new AiHistoryAdminPanelCoalescer(async () => {
    runs += 1;
  }, () => undefined, 40);

  try {
    coalescer.request();
    await waitUntil(() => runs === 1);
    await delay(5);
    coalescer.request();
    await delay(10);
    assert.equal(runs, 1, "a follow-up within the window waits for the trailing run");
    await waitUntil(() => runs === 2);
    await delay(60);
    assert.equal(runs, 2);
  } finally {
    coalescer.stop();
  }
});

test("AiHistoryAdminPanelCoalescer releases its running lock after an error", async () => {
  let runs = 0;
  const errors: unknown[] = [];
  const coalescer = new AiHistoryAdminPanelCoalescer(
    async () => {
      runs += 1;
      if (runs === 1) {
        throw new Error("panel update failed");
      }
    },
    (error) => errors.push(error),
    20,
  );

  try {
    coalescer.request();
    await waitUntil(() => errors.length === 1);
    await delay(10);
    coalescer.request();
    await waitUntil(() => runs === 2);
    assert.equal(runs, 2);
    assert.equal(errors.length, 1);
  } finally {
    coalescer.stop();
  }
});

test("AiHistoryAdminPanelCoalescer stop clears the trailing timer and ignores later requests", async () => {
  let runs = 0;
  const coalescer = new AiHistoryAdminPanelCoalescer(async () => {
    runs += 1;
  }, () => undefined, 40);

  try {
    coalescer.request();
    coalescer.request();
    await delay(10);
    assert.equal(runs, 1);
    coalescer.stop();
    await delay(80);
    assert.equal(runs, 1, "the queued trailing run must not fire after stop");

    coalescer.request();
    await delay(40);
    assert.equal(runs, 1, "requests after stop are ignored");
  } finally {
    coalescer.stop();
  }
});

test("scheduleAiHistoryAdminPanelUpdate merges 20 rapid AI answers into at most two panel edits", async () => {
  const guildId = "100000000000000001";
  const channelId = "200000000000000001";
  const botId = "300000000000000001";
  const state = {
    listUserIdsCalls: 0,
    edits: 0,
    editsPayloads: [] as unknown[],
  };
  const panelRow = {
    id: "panel-row-1",
    guild_id: guildId,
    panel_kind: "ai_query_history_admin",
    channel_id: channelId,
    message_id: "panel-message-1",
    data: JSON.stringify({ ui_version: "1.0.0", status: "sent" }),
  };
  const db = {
    selectFrom: (table: string) => {
      const query = {
        select: () => query,
        selectAll: () => query,
        where: () => query,
        groupBy: () => query,
        orderBy: () => query,
        executeTakeFirst: async () => {
          if (table === "guild_settings") {
            return { data: JSON.stringify({ panel_channels: { admin_channel_id: channelId } }) };
          }
          if (table === "panel_messages") {
            return panelRow;
          }
          return undefined;
        },
        execute: async () => {
          if (table === "ai_history") {
            state.listUserIdsCalls += 1;
            return [{ user_id: "400000000000000001" }];
          }
          return [];
        },
      };
      return query;
    },
    updateTable: () => {
      const query = {
        set: () => query,
        where: () => query,
        execute: async () => undefined,
      };
      return query;
    },
    insertInto: () => {
      const query = {
        values: () => query,
        execute: async () => undefined,
      };
      return query;
    },
  };
  const oldMessage = {
    id: "panel-message-1",
    author: { id: botId },
    components: [],
    edit: async (payload: unknown) => {
      await delay(20);
      state.edits += 1;
      state.editsPayloads.push(payload);
    },
  };
  const channel = {
    isTextBased: () => true,
    messages: {
      fetch: async () => {
        await delay(20);
        return oldMessage;
      },
    },
    send: async () => {
      throw new Error("panel should be edited, not recreated");
    },
  };
  const guild = {
    id: guildId,
    channels: {
      cache: new Map([[channelId, channel]]),
      fetch: async () => channel,
    },
  };
  const ctx = {
    config: { GUILD_ID: guildId },
    db,
    aiHistoryDb: db,
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    client: {
      user: { id: botId },
      users: { cache: new Map() },
      guilds: {
        cache: new Map([[guildId, guild]]),
        fetch: async () => guild,
      },
    },
  };

  try {
    for (let i = 0; i < 20; i += 1) {
      scheduleAiHistoryAdminPanelUpdate(ctx as never);
    }
    await delay(100);
    assert.equal(state.listUserIdsCalls, 1, "only the leading update starts immediately");
    await waitUntil(() => state.edits >= 2, 5_000);
    await delay(100);
    assert.equal(state.listUserIdsCalls, 2, "the 19 follow-up answers merge into one trailing update");
    assert.equal(state.edits, 2);
  } finally {
    stopAiHistoryAdminPanelUpdates(ctx);
  }
});
