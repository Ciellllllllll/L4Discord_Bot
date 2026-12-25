import assert from "node:assert/strict";
import { test } from "node:test";
import { OverwriteType, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import {
  RAID_LOCK_BITS,
  buildChannelLockPlan,
  computeRestoredOverwrites,
  getMissingRaidBotPermissions,
  type RaidOverwriteState,
} from "./raidPermissions.js";

test("getMissingRaidBotPermissions checks ManageGuild, ManageRoles, KickMembers and accepts Administrator", () => {
  const adminPerms = new PermissionsBitField([PermissionFlagsBits.Administrator]);
  assert.deepEqual(getMissingRaidBotPermissions(adminPerms), []);

  const exactPerms = new PermissionsBitField([
    PermissionFlagsBits.ManageGuild,
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.KickMembers,
  ]);
  assert.deepEqual(getMissingRaidBotPermissions(exactPerms), []);

  const partialPerms = new PermissionsBitField([PermissionFlagsBits.ManageGuild]);
  const missing = getMissingRaidBotPermissions(partialPerms);
  assert.equal(missing.length, 2);
  assert.ok(missing.some((label) => label.includes("ManageRoles")));
  assert.ok(missing.some((label) => label.includes("KickMembers")));
});

test("lock then restore matches original overwrites without touching non-target permissions", () => {
  const everyoneId = "guild-1";
  const memberRoleId = "role-member";
  const mutedRoleId = "role-muted";
  const botId = "bot-1";

  const original: RaidOverwriteState[] = [
    {
      id: everyoneId,
      type: OverwriteType.Role,
      allow: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages,
      deny: PermissionFlagsBits.CreatePrivateThreads | PermissionFlagsBits.MentionEveryone,
    },
    {
      id: memberRoleId,
      type: OverwriteType.Role,
      allow: PermissionFlagsBits.SendMessages | PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.AddReactions,
      deny: PermissionFlagsBits.CreatePublicThreads,
    },
    {
      id: mutedRoleId,
      type: OverwriteType.Role,
      allow: 0n,
      deny: PermissionFlagsBits.SendMessages | PermissionFlagsBits.AddReactions,
    },
  ];

  const locked = buildChannelLockPlan(original, {
    everyoneRoleId: everyoneId,
    botUserId: botId,
    allowBotSend: true,
  });

  assert.equal(locked.changed, true);

  // @everyone は4権限が拒否され、ViewChannel と MentionEveryone はそのまま残る。
  const lockedEveryone = locked.nextOverwrites.find((o) => o.id === everyoneId)!;
  assert.equal(lockedEveryone.allow, PermissionFlagsBits.ViewChannel);
  assert.equal(lockedEveryone.deny, RAID_LOCK_BITS | PermissionFlagsBits.MentionEveryone);

  // memberRole は4権限の許可が外れ、AddReactions の許可と CreatePublicThreads の拒否は残る。
  const lockedMemberRole = locked.nextOverwrites.find((o) => o.id === memberRoleId)!;
  assert.equal(lockedMemberRole.allow, PermissionFlagsBits.AddReactions);
  assert.equal(lockedMemberRole.deny, PermissionFlagsBits.CreatePublicThreads);

  // mutedRole は元々4権限の許可が無いため変更されない。
  const lockedMutedRole = locked.nextOverwrites.find((o) => o.id === mutedRoleId)!;
  assert.deepEqual(lockedMutedRole, original[2]);

  // Modlog チャンネルの Bot 自身には SendMessages 許可が付く。
  const lockedBot = locked.nextOverwrites.find((o) => o.id === botId)!;
  assert.equal(lockedBot.type, OverwriteType.Member);
  assert.equal(lockedBot.allow, PermissionFlagsBits.SendMessages);
  assert.equal(lockedBot.deny, 0n);

  // 復元すると元の上書きと完全に一致し、新規追加された Bot 自身の上書きは消える。
  const existingRoles = new Set([everyoneId, memberRoleId, mutedRoleId]);
  const restored = computeRestoredOverwrites(locked.nextOverwrites, locked.snapshot, existingRoles);
  assert.equal(restored.changed, true);
  assert.deepEqual(restored.nextOverwrites, original);
});

test("restore preserves admin edits made during raid and removes newly created empty overwrites", () => {
  const everyoneId = "guild-1";
  const newRoleId = "role-added-during-raid";
  const deletedRoleId = "role-deleted-during-raid";
  const botId = "bot-1";

  const original: RaidOverwriteState[] = [
    {
      id: deletedRoleId,
      type: OverwriteType.Role,
      allow: PermissionFlagsBits.SendMessages,
      deny: 0n,
    },
  ];

  const locked = buildChannelLockPlan(original, {
    everyoneRoleId: everyoneId,
    botUserId: botId,
    allowBotSend: false,
  });

  // 発動中に管理者が @everyone へ ViewChannel 拒否を足し、さらに新しいロール上書きを追加した想定。
  const editedDuringRaid: RaidOverwriteState[] = [
    ...locked.nextOverwrites.map((o) =>
      o.id === everyoneId
        ? { ...o, deny: o.deny | PermissionFlagsBits.ViewChannel }
        : o,
    ),
    {
      id: newRoleId,
      type: OverwriteType.Role,
      allow: PermissionFlagsBits.ViewChannel,
      deny: 0n,
    },
  ];

  // deletedRoleId は発動中に削除された想定（existingRoles に含まれない）。
  const existingRoles = new Set([everyoneId, newRoleId]);
  const restored = computeRestoredOverwrites(editedDuringRaid, locked.snapshot, existingRoles);

  // @everyone は発動中に足された ViewChannel 拒否だけが残り、4権限の拒否は外れる。
  const restoredEveryone = restored.nextOverwrites.find((o) => o.id === everyoneId);
  assert.ok(restoredEveryone);
  assert.equal(restoredEveryone.allow, 0n);
  assert.equal(restoredEveryone.deny, PermissionFlagsBits.ViewChannel);

  // 発動中に追加されたロール上書きも残る。
  const restoredNewRole = restored.nextOverwrites.find((o) => o.id === newRoleId);
  assert.deepEqual(restoredNewRole, {
    id: newRoleId,
    type: OverwriteType.Role,
    allow: PermissionFlagsBits.ViewChannel,
    deny: 0n,
  });

  // 削除済みロールは出力から除外される。
  assert.equal(restored.nextOverwrites.some((o) => o.id === deletedRoleId), false);
});

test("restore removes @everyone overwrite when it did not exist before raid and remains empty", () => {
  const everyoneId = "guild-1";
  const locked = buildChannelLockPlan([], {
    everyoneRoleId: everyoneId,
    botUserId: "bot-1",
    allowBotSend: false,
  });

  const restored = computeRestoredOverwrites(locked.nextOverwrites, locked.snapshot, new Set([everyoneId]));
  assert.deepEqual(restored.nextOverwrites, []);
});
