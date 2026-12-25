import { OverwriteType, PermissionFlagsBits, type PermissionsBitField } from "discord.js";

// Raidモードでロック・復元する対象の4権限。
export const RAID_LOCK_PERMISSIONS = [
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads,
] as const;

export const RAID_LOCK_BITS = RAID_LOCK_PERMISSIONS.reduce((acc, bit) => acc | bit, 0n);

// Raidモードの発動に必要な Bot 権限の一覧。
const REQUIRED_RAID_BOT_PERMISSIONS: readonly { bit: bigint; label: string }[] = [
  { bit: PermissionFlagsBits.ManageGuild, label: "サーバー管理 (ManageGuild)" },
  { bit: PermissionFlagsBits.ManageRoles, label: "ロールの管理 (ManageRoles)" },
  { bit: PermissionFlagsBits.KickMembers, label: "メンバーをキック (KickMembers)" },
];

export type RaidOverwriteState = {
  id: string;
  type: OverwriteType;
  allow: bigint;
  deny: bigint;
};

export type RaidOverwriteSnapshot = {
  id: string;
  type: OverwriteType;
  existed: boolean;
  allow: string;
  deny: string;
};

export type RaidChannelSnapshot = {
  overwrites: RaidOverwriteSnapshot[];
};

export type RaidPermissionSnapshot = {
  channels: Record<string, RaidChannelSnapshot>;
  invitesRestored?: boolean;
};

export type RaidChannelLockOptions = {
  everyoneRoleId: string;
  botUserId: string;
  allowBotSend: boolean;
  // 再起動後のやり直しで、許可を外してよい上書きの ID。発動中に管理者が足した許可を残すために使う。
  relockIds?: ReadonlySet<string>;
};

// Bot に不足している Raidモード発動用権限の名前を返す（Administrator があれば空）。
export function getMissingRaidBotPermissions(
  permissions: Pick<PermissionsBitField, "has"> | null | undefined,
): string[] {
  if (!permissions) {
    return REQUIRED_RAID_BOT_PERMISSIONS.map((entry) => entry.label);
  }
  const missing: string[] = [];
  for (const entry of REQUIRED_RAID_BOT_PERMISSIONS) {
    if (!permissions.has(entry.bit)) {
      missing.push(entry.label);
    }
  }
  return missing;
}

// 2つの上書き一覧が完全に一致するかを比較する。
function areOverwriteListsEqual(
  left: readonly RaidOverwriteState[],
  right: readonly RaidOverwriteState[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.id !== b.id || a.type !== b.type || a.allow !== b.allow || a.deny !== b.deny) {
      return false;
    }
  }
  return true;
}

// チャンネルの現在の上書きから、ロック後の上書き一覧と復元用スナップショットを計算する。
export function buildChannelLockPlan(
  currentOverwrites: readonly RaidOverwriteState[],
  options: RaidChannelLockOptions,
): {
  snapshot: RaidChannelSnapshot;
  nextOverwrites: RaidOverwriteState[];
  changed: boolean;
} {
  const snapshotOverwrites: RaidOverwriteSnapshot[] = [];

  // 1つの上書きをロックする。変更する上書きだけ、元の4権限を記録する。
  const lock = (current: RaidOverwriteState, existed: boolean): RaidOverwriteState => {
    const isEveryone = current.id === options.everyoneRoleId;
    const isBotSender = options.allowBotSend && current.id === options.botUserId;
    const hasLockedAllow = (current.allow & RAID_LOCK_BITS) !== 0n;
    const isLockTarget = !options.relockIds || options.relockIds.has(current.id);
    if (!isEveryone && !isBotSender && !(hasLockedAllow && isLockTarget)) {
      return current;
    }

    snapshotOverwrites.push({
      id: current.id,
      type: current.type,
      existed,
      allow: (current.allow & RAID_LOCK_BITS).toString(),
      deny: (current.deny & RAID_LOCK_BITS).toString(),
    });

    const next = { ...current, allow: current.allow & ~RAID_LOCK_BITS };
    if (isEveryone) {
      next.deny |= RAID_LOCK_BITS;
    }
    if (isBotSender) {
      next.allow |= PermissionFlagsBits.SendMessages;
      next.deny &= ~PermissionFlagsBits.SendMessages;
    }
    return next;
  };

  const nextOverwrites = currentOverwrites.map((current) => lock(current, true));

  // 必要な上書きが無ければ足す。復元時に消せるよう existed: false で記録する。
  const addMissing = (id: string, type: OverwriteType): void => {
    if (!currentOverwrites.some((current) => current.id === id)) {
      nextOverwrites.push(lock({ id, type, allow: 0n, deny: 0n }, false));
    }
  };
  addMissing(options.everyoneRoleId, OverwriteType.Role);
  if (options.allowBotSend) {
    addMissing(options.botUserId, OverwriteType.Member);
  }

  return {
    snapshot: { overwrites: snapshotOverwrites },
    nextOverwrites,
    changed: !areOverwriteListsEqual(currentOverwrites, nextOverwrites),
  };
}

// スナップショットと現在の上書きから、対象4権限だけを元の状態へ戻した上書き一覧を計算する。
export function computeRestoredOverwrites(
  currentOverwrites: readonly RaidOverwriteState[],
  channelSnapshot: RaidChannelSnapshot,
  existingRoleIds: ReadonlySet<string>,
): {
  nextOverwrites: RaidOverwriteState[];
  changed: boolean;
} {
  const snapshotByKey = new Map<string, RaidOverwriteSnapshot>();
  for (const entry of channelSnapshot.overwrites) {
    snapshotByKey.set(`${entry.type}:${entry.id}`, entry);
  }

  const nextOverwrites: RaidOverwriteState[] = [];
  const handledKeys = new Set<string>();

  // 現在の上書きを走査し、スナップショット対象のみ4権限を戻す。発動中の他権限・追加上書きは残す。
  for (const current of currentOverwrites) {
    if (current.type === OverwriteType.Role && !existingRoleIds.has(current.id)) {
      continue;
    }

    const key = `${current.type}:${current.id}`;
    const saved = snapshotByKey.get(key);
    if (!saved) {
      nextOverwrites.push({
        id: current.id,
        type: current.type,
        allow: current.allow,
        deny: current.deny,
      });
      continue;
    }

    handledKeys.add(key);
    const savedAllow = BigInt(saved.allow) & RAID_LOCK_BITS;
    const savedDeny = BigInt(saved.deny) & RAID_LOCK_BITS;
    const restoredAllow = (current.allow & ~RAID_LOCK_BITS) | savedAllow;
    const restoredDeny = (current.deny & ~RAID_LOCK_BITS) | savedDeny;

    // 元々存在せず、戻した結果が空になる上書きは削除する。
    if (!saved.existed && restoredAllow === 0n && restoredDeny === 0n) {
      continue;
    }

    nextOverwrites.push({
      id: current.id,
      type: current.type,
      allow: restoredAllow,
      deny: restoredDeny,
    });
  }

  // 元々存在し4権限の設定を持っていた上書きが現在消えている場合は、削除済みロールを除き復元する。
  for (const saved of channelSnapshot.overwrites) {
    const key = `${saved.type}:${saved.id}`;
    if (handledKeys.has(key) || !saved.existed) {
      continue;
    }
    if (saved.type === OverwriteType.Role && !existingRoleIds.has(saved.id)) {
      continue;
    }

    const savedAllow = BigInt(saved.allow) & RAID_LOCK_BITS;
    const savedDeny = BigInt(saved.deny) & RAID_LOCK_BITS;
    if (savedAllow === 0n && savedDeny === 0n) {
      continue;
    }

    nextOverwrites.push({
      id: saved.id,
      type: saved.type,
      allow: savedAllow,
      deny: savedDeny,
    });
  }

  return {
    nextOverwrites,
    changed: !areOverwriteListsEqual(currentOverwrites, nextOverwrites),
  };
}
