import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  Collection,
  GuildFeature,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type Guild,
  type GuildMember,
  type NonThreadGuildBasedChannel,
} from "discord.js";
import type { Kysely } from "kysely";
import pino from "pino";
import type { ComponentCardsPayload } from "../../core/componentCard.js";
import type { AutomoderationDatabase } from "../../core/db/types.js";
import { buildAutoModPanelPayload } from "./autoModerationPanel.js";
import { buildRaidModlogPayloads } from "./raidModlog.js";
import {
  activateRaidMode,
  consumeRaidKickedMember,
  deactivateRaidMode,
  handleRaidMemberAdd,
  reconcileRaidModeOnReady,
  resetRaidModeRuntimeForTests,
  shutdownRaidModeRuntime,
  type RaidModeDeps,
} from "./raidMode.js";
import type { RaidOverwriteState } from "./raidPermissions.js";

const silentLog = pino({ enabled: false });

type StoredSessionRow = {
  guild_id: string;
  phase: "active" | "restoring";
  started_at: Date;
  started_by: string | null;
  invites_were_paused: boolean;
  permission_snapshot: Record<string, unknown>;
};

// インメモリの automodDb モック。呼び出し順序の記録もサポートする。
function createFakeAutomodDb(options?: {
  legacySettings?: Record<string, unknown>;
  onWriteSession?: () => void;
}) {
  const sessions = new Map<string, StoredSessionRow>();
  const settingsMap = new Map<string, Record<string, unknown>>();
  if (options?.legacySettings) {
    settingsMap.set("guild-1", options.legacySettings);
  }

  const db = {
    selectFrom(table: string) {
      let targetGuildId = "";
      return {
        selectAll() {
          return this;
        },
        where(_col: string, _op: string, val: string) {
          targetGuildId = val;
          return this;
        },
        async executeTakeFirst() {
          if (table === "raid_sessions") {
            return sessions.get(targetGuildId);
          }
          if (table === "automod_guild_settings") {
            const data = settingsMap.get(targetGuildId);
            return data ? { guild_id: targetGuildId, data, updated_at: new Date() } : undefined;
          }
          return undefined;
        },
      };
    },
    insertInto(table: string) {
      let values: Record<string, unknown> = {};
      return {
        values(v: Record<string, unknown>) {
          values = v;
          return this;
        },
        onConflict() {
          return this;
        },
        async execute() {
          if (table === "raid_sessions") {
            options?.onWriteSession?.();
            const row = values as unknown as StoredSessionRow;
            sessions.set(row.guild_id, {
              ...row,
              permission_snapshot: typeof row.permission_snapshot === "string"
                ? (JSON.parse(row.permission_snapshot) as Record<string, unknown>)
                : row.permission_snapshot,
            });
          }
        },
      };
    },
    updateTable(table: string) {
      let patch: Record<string, unknown> = {};
      let targetGuildId = "";
      return {
        set(v: Record<string, unknown>) {
          patch = v;
          return this;
        },
        where(_col: string, _op: string, val: string) {
          targetGuildId = val;
          return this;
        },
        async execute() {
          if (table === "raid_sessions") {
            const existing = sessions.get(targetGuildId);
            if (existing) {
              const rawSnap = patch.permission_snapshot;
              sessions.set(targetGuildId, {
                ...existing,
                phase: (patch.phase as "active" | "restoring") ?? existing.phase,
                permission_snapshot: typeof rawSnap === "string"
                  ? (JSON.parse(rawSnap) as Record<string, unknown>)
                  : ((rawSnap as Record<string, unknown>) ?? existing.permission_snapshot),
              });
            }
          }
        },
      };
    },
    deleteFrom(table: string) {
      let targetGuildId = "";
      return {
        where(_col: string, _op: string, val: string) {
          targetGuildId = val;
          return this;
        },
        async execute() {
          if (table === "raid_sessions") {
            sessions.delete(targetGuildId);
          }
        },
      };
    },
  };

  return {
    automodDb: db as unknown as Kysely<AutomoderationDatabase>,
    sessions,
  };
}

type FakeChannelSpec = {
  id: string;
  name: string;
  overwrites: RaidOverwriteState[];
  failOnSet?: () => boolean;
  onSet?: () => void;
};

function createFakeChannel(spec: FakeChannelSpec) {
  let current: RaidOverwriteState[] = spec.overwrites.map((o) => ({ ...o }));
  let setCallCount = 0;

  const toCache = () => {
    const map = new Map<string, { id: string; type: OverwriteType; allow: PermissionsBitField; deny: PermissionsBitField }>();
    for (const ow of current) {
      map.set(ow.id, {
        id: ow.id,
        type: ow.type,
        allow: new PermissionsBitField(ow.allow),
        deny: new PermissionsBitField(ow.deny),
      });
    }
    return map;
  };

  const channel = {
    id: spec.id,
    name: spec.name,
    isThread: () => false,
    permissionOverwrites: {
      get cache() {
        return toCache();
      },
      async set(next: RaidOverwriteState[]) {
        setCallCount += 1;
        spec.onSet?.();
        if (spec.failOnSet?.()) {
          throw new Error("Missing Access");
        }
        current = next.map((o) => ({ ...o }));
      },
    },
  };

  return {
    channel: channel as unknown as NonThreadGuildBasedChannel,
    getOverwrites: () => current,
    getSetCallCount: () => setCallCount,
  };
}

type CapturedModlogMessage = ComponentCardsPayload & { allowedMentions?: unknown };

// Components v2 のコンテナ内テキストを結合して取り出す。
function extractModlogText(payload: ComponentCardsPayload): string {
  const container = payload.components[0] as { components?: Array<{ content?: string }> } | undefined;
  return (container?.components ?? []).map((component) => component.content ?? "").join("\n");
}

function createFakeEnvironment(options?: {
  botPermissions?: bigint[];
  invitesWerePaused?: boolean;
  channels?: FakeChannelSpec[];
  roleIds?: string[];
  members?: Array<{ id: string; tag: string; bot?: boolean; joinedTimestamp: number | null }>;
  legacySettings?: Record<string, unknown>;
  onWriteSession?: () => void;
  onDisableInvites?: (disabled: boolean) => void;
}) {
  const { automodDb, sessions } = createFakeAutomodDb({
    legacySettings: options?.legacySettings,
    onWriteSession: options?.onWriteSession,
  });

  const modlogMessages: CapturedModlogMessage[] = [];
  const modlogChannel = {
    id: "999999999999999999",
    isTextBased: () => true,
    isDMBased: () => false,
    async send(payload: CapturedModlogMessage) {
      modlogMessages.push(payload);
    },
  };

  const fakeChannels = (options?.channels ?? [
    { id: "ch-1", name: "general", overwrites: [] },
  ]).map((spec) => createFakeChannel(spec));

  const channelCollection = new Collection<string, NonThreadGuildBasedChannel>(
    fakeChannels.map((entry) => [entry.channel.id, entry.channel]),
  );

  const roleIds = options?.roleIds ?? ["guild-1"];
  const roleCollection = new Collection<string, { id: string }>(
    roleIds.map((id) => [id, { id }]),
  );

  const kickedIds: string[] = [];
  const memberCollection = new Collection<string, GuildMember>();
  for (const m of options?.members ?? []) {
    const fakeMember = {
      id: m.id,
      guild: { id: "guild-1" },
      user: { id: m.id, tag: m.tag, bot: Boolean(m.bot) },
      joinedTimestamp: m.joinedTimestamp,
      async kick() {
        kickedIds.push(m.id);
      },
    } as unknown as GuildMember;
    memberCollection.set(m.id, fakeMember);
  }

  const disableInvitesCalls: boolean[] = [];
  const features = options?.invitesWerePaused ? [GuildFeature.InvitesDisabled] : [];
  const botPerms = new PermissionsBitField(
    options?.botPermissions ?? [
      PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.KickMembers,
    ],
  );

  const guild = {
    id: "guild-1",
    features,
    members: {
      me: { id: "bot-1", permissions: botPerms },
      async fetchMe() {
        return this.me;
      },
      async fetch() {
        return memberCollection;
      },
    },
    channels: {
      async fetch() {
        return channelCollection;
      },
    },
    roles: {
      cache: roleCollection,
      async fetch() {
        return roleCollection;
      },
    },
    async disableInvites(disabled: boolean) {
      disableInvitesCalls.push(disabled);
      options?.onDisableInvites?.(disabled);
    },
  } as unknown as Guild;

  const clientChannels = new Map<string, unknown>([["999999999999999999", modlogChannel]]);
  const ctx: RaidModeDeps = {
    config: {
      GUILD_ID: "guild-1",
      MOD_LOG_CHANNEL_ID: "999999999999999999",
      LOGGER_CHANNEL_ID: "",
      LOG_CHANNEL_ID: "",
    } as RaidModeDeps["config"],
    automodDb,
    client: {
      user: { id: "bot-1" },
      channels: {
        cache: clientChannels,
        async fetch(id: string) {
          return clientChannels.get(id) ?? null;
        },
      },
    } as unknown as RaidModeDeps["client"],
    log: silentLog,
  };

  return {
    ctx,
    guild,
    sessions,
    fakeChannels,
    disableInvitesCalls,
    modlogMessages,
    kickedIds,
  };
}

afterEach(async () => {
  await shutdownRaidModeRuntime();
  resetRaidModeRuntimeForTests();
});

test("activateRaidMode aborts without changes when bot lacks required permissions", async () => {
  const env = createFakeEnvironment({
    botPermissions: [PermissionFlagsBits.ManageGuild],
  });

  const result = await activateRaidMode(env.ctx, env.guild, "admin-1");
  assert.equal(result.ok, false);
  assert.equal(result.status, "missing_permissions");
  assert.equal(env.sessions.size, 0);
  assert.deepEqual(env.disableInvitesCalls, []);
  assert.equal(env.fakeChannels[0]!.getSetCallCount(), 0);
  assert.equal(env.modlogMessages.length, 1);
  assert.equal(env.modlogMessages[0]!.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(env.modlogMessages[0]!.embeds, []);
  assert.match(extractModlogText(env.modlogMessages[0]!), /権限不足/);
  assert.deepEqual(env.modlogMessages[0]!.allowedMentions, { parse: [] });
});

test("activateRaidMode saves DB snapshot before disabling invites or locking channels", async () => {
  const order: string[] = [];
  const env = createFakeEnvironment({
    channels: [
      {
        id: "ch-1",
        name: "general",
        overwrites: [],
        onSet: () => order.push("channel:set"),
      },
    ],
    onWriteSession: () => order.push("db:save"),
    onDisableInvites: () => order.push("guild:disableInvites"),
  });

  const result = await activateRaidMode(env.ctx, env.guild, "admin-1");
  assert.equal(result.ok, true);
  assert.equal(result.status, "activated");
  assert.equal(order[0], "db:save");
  assert.ok(order.indexOf("db:save") < order.indexOf("guild:disableInvites"));
  assert.ok(order.indexOf("db:save") < order.indexOf("channel:set"));
});

test("handleRaidMemberAdd kicks humans and bots while active, marks them for guildMemberRemove skip, and stops after deactivate", async () => {
  const env = createFakeEnvironment();
  await activateRaidMode(env.ctx, env.guild, "admin-1");

  const kicked: string[] = [];
  const makeMember = (id: string, tag: string, bot: boolean) => ({
    id,
    guild: { id: "guild-1" },
    user: { id, tag, bot },
    async kick() {
      kicked.push(id);
    },
  }) as unknown as GuildMember;

  // 発動中は通常ユーザーも Bot も Kick される。
  assert.equal(await handleRaidMemberAdd(makeMember("u-1", "raider#0001", false), env.ctx), true);
  assert.equal(await handleRaidMemberAdd(makeMember("b-1", "raidbot#0001", true), env.ctx), true);
  assert.deepEqual(kicked, ["u-1", "b-1"]);

  // Raidモードで Kick した人だけ guildMemberRemove で処罰検知・退出通知をスキップできる。
  assert.equal(consumeRaidKickedMember("guild-1", "u-1"), true);
  assert.equal(consumeRaidKickedMember("guild-1", "u-1"), false);
  assert.equal(consumeRaidKickedMember("guild-1", "normal-leaver"), false);

  // 終了すると Kick ログがフラッシュされ、以降の参加者は Kick されない。
  await deactivateRaidMode(env.ctx, env.guild, "admin-1");
  assert.ok(
    env.modlogMessages.some((m) => {
      const text = extractModlogText(m);
      return m.flags === MessageFlags.IsComponentsV2 && text.includes("raider#0001 (u-1)") && text.includes("raidbot#0001 (b-1)");
    }),
  );
  assert.equal(await handleRaidMemberAdd(makeMember("u-2", "after#0001", false), env.ctx), false);
});

test("deactivateRaidMode does not resume invites when already paused before raid, and retries partial channel failure", async () => {
  let failChannel2 = true;
  const env = createFakeEnvironment({
    invitesWerePaused: true,
    channels: [
      { id: "ch-1", name: "general", overwrites: [] },
      { id: "ch-2", name: "secret", overwrites: [], failOnSet: () => failChannel2 },
    ],
  });

  // 発動時は ch-2 も成功させるため一時的に失敗しない設定にする。
  failChannel2 = false;
  await activateRaidMode(env.ctx, env.guild, "admin-1");
  assert.deepEqual(env.disableInvitesCalls, [true]);

  // 1回目の終了で ch-2 だけ失敗させる。
  failChannel2 = true;
  const firstEnd = await deactivateRaidMode(env.ctx, env.guild, "admin-1");
  assert.equal(firstEnd.ok, false);
  assert.equal(firstEnd.status, "partial_failure");
  assert.equal(firstEnd.failedChannels.length, 1);
  assert.equal(firstEnd.failedChannels[0]!.id, "ch-2");

  // 元から招待停止だったため disableInvites(false) は呼ばれない。
  assert.deepEqual(env.disableInvitesCalls, [true]);

  // DB に restoring で残り、ch-2 だけが未復元として残っている。
  const remaining = env.sessions.get("guild-1");
  assert.ok(remaining);
  assert.equal(remaining.phase, "restoring");
  assert.deepEqual(Object.keys((remaining.permission_snapshot as { channels: Record<string, unknown> }).channels), ["ch-2"]);

  // 復元途中の参加者は Kick されない。
  const joiner = {
    id: "u-during-restore",
    guild: { id: "guild-1" },
    user: { id: "u-during-restore", tag: "joiner#0001", bot: false },
    async kick() {
      throw new Error("should not kick during restoring");
    },
  } as unknown as GuildMember;
  assert.equal(await handleRaidMemberAdd(joiner, env.ctx), false);

  // 2回目の終了で ch-2 が戻れば DB 行が削除される。
  failChannel2 = false;
  const secondEnd = await deactivateRaidMode(env.ctx, env.guild, "admin-1");
  assert.equal(secondEnd.ok, true);
  assert.equal(secondEnd.status, "deactivated");
  assert.equal(env.sessions.has("guild-1"), false);
  assert.deepEqual(env.disableInvitesCalls, [true]);
});

test("reconcileRaidModeOnReady kicks only members who joined after startedAt and preserves original snapshot on relock", async () => {
  const startedAt = new Date("2026-01-01T12:00:00.000Z");
  const env = createFakeEnvironment({
    channels: [
      {
        id: "ch-1",
        name: "general",
        overwrites: [
          {
            id: "role-member",
            type: OverwriteType.Role,
            allow: PermissionFlagsBits.SendMessages,
            deny: 0n,
          },
        ],
      },
    ],
    roleIds: ["guild-1", "role-member"],
    members: [
      { id: "before-1", tag: "before#0001", joinedTimestamp: startedAt.getTime() - 10_000 },
      { id: "after-1", tag: "after#0001", joinedTimestamp: startedAt.getTime() + 10_000 },
    ],
  });

  await activateRaidMode(env.ctx, env.guild, "admin-1", startedAt);
  const snapshotBeforeRestart = JSON.stringify(env.sessions.get("guild-1")!.permission_snapshot);

  // 再起動を模擬してメモリ状態をクリアし、reconcileRaidModeOnReady を実行する。
  resetRaidModeRuntimeForTests();
  await reconcileRaidModeOnReady(env.ctx, env.guild);

  assert.deepEqual(env.kickedIds, ["after-1"]);
  assert.equal(JSON.stringify(env.sessions.get("guild-1")!.permission_snapshot), snapshotBeforeRestart);

  // 終了すると元の role-member の SendMessages 許可が壊れずに復元される。
  await deactivateRaidMode(env.ctx, env.guild, "admin-1");
  assert.deepEqual(env.fakeChannels[0]!.getOverwrites(), [
    {
      id: "role-member",
      type: OverwriteType.Role,
      allow: PermissionFlagsBits.SendMessages,
      deny: 0n,
    },
  ]);
});

test("legacy raidMode: true and anti_raid_mode: true in automod_guild_settings do not activate Raid mode", async () => {
  const env = createFakeEnvironment({
    legacySettings: {
      enabled: true,
      raidMode: true,
      anti_raid_mode: true,
    },
  });

  await reconcileRaidModeOnReady(env.ctx, env.guild);
  assert.equal(env.sessions.size, 0);
  assert.deepEqual(env.disableInvitesCalls, []);

  const panel = await buildAutoModPanelPayload(
    { config: env.ctx.config, automodDb: env.ctx.automodDb, db: {} as never },
    "guild-1",
  );
  const text = (panel.components?.[0] as { components?: Array<{ content?: string }> })?.components?.[0]?.content ?? "";
  assert.match(text, /Raidモード: \*\*OFF\*\*/);
});

test("buildRaidModlogPayloads splits long kick batches into Components v2 cards without dropping entries", () => {
  const lines = Array.from({ length: 120 }, (_, i) => `user-${i}#0001 (1000000000000000${String(i).padStart(3, "0")})`);
  const payloads = buildRaidModlogPayloads("[Raidモード] 参加者をKickしました (120件)", lines, 500);
  assert.ok(payloads.length > 1);
  const texts: string[] = [];
  for (const payload of payloads) {
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(payload.embeds, []);
    const container = payload.components[0] as { components?: Array<{ content?: string }> } | undefined;
    const body = container?.components?.[0]?.content ?? "";
    assert.ok(body.length <= 500);
    texts.push(body);
  }
  const joined = texts.join("\n");
  for (const line of lines) {
    assert.ok(joined.includes(line), `missing line: ${line}`);
  }
});

test("reconcileRaidModeOnReady keeps permissions an admin granted during the raid", async () => {
  const env = createFakeEnvironment({
    channels: [{ id: "ch-1", name: "general", overwrites: [] }],
    roleIds: ["guild-1", "role-mod"],
  });
  await activateRaidMode(env.ctx, env.guild, "admin-1");

  // 発動中に、管理者がモデレーターへ投稿を許可する。
  const modAllow = {
    id: "role-mod",
    type: OverwriteType.Role,
    allow: PermissionFlagsBits.SendMessages,
    deny: 0n,
  };
  const channel = env.fakeChannels[0]!;
  await channel.channel.permissionOverwrites.set([...channel.getOverwrites(), modAllow]);

  resetRaidModeRuntimeForTests();
  await reconcileRaidModeOnReady(env.ctx, env.guild);
  assert.deepEqual(channel.getOverwrites().find((o) => o.id === "role-mod"), modAllow);

  await deactivateRaidMode(env.ctx, env.guild, "admin-1");
  assert.deepEqual(channel.getOverwrites(), [modAllow]);
});

test("reconcileRaidModeOnReady relocks channels and reports when the member list is unavailable", async () => {
  const env = createFakeEnvironment();
  await activateRaidMode(env.ctx, env.guild, "admin-1");
  const channel = env.fakeChannels[0]!;
  const locked = channel.getOverwrites();

  // ロックが途中で終わった状態で再起動し、メンバー一覧の取得も失敗する。
  await channel.channel.permissionOverwrites.set([]);
  env.guild.members.fetch = async () => {
    throw new Error("members timeout");
  };
  resetRaidModeRuntimeForTests();
  await reconcileRaidModeOnReady(env.ctx, env.guild);

  assert.deepEqual(channel.getOverwrites(), locked);
  assert.ok(
    env.modlogMessages.some(
      (message) => message.flags === MessageFlags.IsComponentsV2 && extractModlogText(message).includes("members timeout"),
    ),
  );
});

test("activateRaidMode changes nothing when the session cannot be saved, and can be retried", async () => {
  let failSave = true;
  const env = createFakeEnvironment({
    onWriteSession: () => {
      if (failSave) {
        throw new Error("db down");
      }
    },
  });

  await assert.rejects(activateRaidMode(env.ctx, env.guild, "admin-1"), /db down/);
  assert.deepEqual(env.disableInvitesCalls, []);
  assert.equal(env.fakeChannels[0]!.getSetCallCount(), 0);

  failSave = false;
  assert.equal((await activateRaidMode(env.ctx, env.guild, "admin-1")).status, "activated");
});
