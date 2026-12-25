import { randomBytes } from "node:crypto";

export class TtlStore<T> {
  // Map の挿入順を lastTouchedAt の昇順に保ち、期限切れキーを先頭から見つけられるようにする。
  private readonly entries = new Map<string, { value: T; lastTouchedAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  private isExpired(entry: { lastTouchedAt: number }, current = this.now()): boolean {
    return current - entry.lastTouchedAt > this.ttlMs;
  }

  // 期限切れキーを先頭から削除する。各キーは一度だけ削除されるため、償却 O(1) になる。
  private pruneExpired(current: number): void {
    for (const [key, entry] of this.entries) {
      if (!this.isExpired(entry, current)) {
        break;
      }
      this.entries.delete(key);
    }
  }

  sweep(): void {
    this.pruneExpired(this.now());
  }

  // 対象キーだけを確認して期限切れを削除する。全件掃除は呼ばない。
  get(key: string): T | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (this.isExpired(entry)) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    const current = this.now();
    if (this.isExpired(entry, current)) {
      this.entries.delete(key);
      return;
    }
    // 期限順を保つため、更新したキーを末尾へ移す。
    entry.lastTouchedAt = current;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  set(key: string, value: T): void {
    const current = this.now();
    // 期限切れキーを先頭から掃除し、書き込み時に期限切れが蓄積しないようにする。
    this.pruneExpired(current);
    this.entries.delete(key);
    this.entries.set(key, { value, lastTouchedAt: current });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  has(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (this.isExpired(entry)) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  generateId(length = 8): string {
    for (let i = 0; i < 5; i += 1) {
      const id = randomBytes(6)
        .toString("base64url")
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(0, length);
      if (id && !this.entries.has(id)) return id;
    }
    return `${this.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, length);
  }
}
