import { TtlStore } from "../../core/ttlStore.js";

// 実際の待ち時間（15秒）を過ぎた記録は判定に使わない。記録が増え続けないよう、十分な余裕を持たせた1時間で期限切れにする。
const COOLDOWN_RECORD_TTL_MS = 60 * 60 * 1000;
const lastByUser = new TtlStore<number>(COOLDOWN_RECORD_TTL_MS, () => Date.now());

export function canUseAi(userId: string, cooldownMs: number): boolean {
  const now = Date.now();
  const prev = lastByUser.get(userId) ?? 0;
  return now - prev >= cooldownMs;
}

export function markAiUse(userId: string): void {
  lastByUser.set(userId, Date.now());
}
