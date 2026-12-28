type SettingsCacheEntry<T> = {
  value: T;
  expiresAt: number;
};

// Kysely インスタンスごとにキャッシュを分け、テストや複数 DB 間で混ざらないようにする。
type SettingsCacheState<T> = {
  entries: Map<string, SettingsCacheEntry<T>>;
  inFlight: Map<string, Promise<T>>;
  generations: Map<string, number>;
};

// 設定の読み取り結果を短時間キャッシュし、同じキーの同時読み取りを1回にまとめる。
export class SettingsCache<T, Db extends object> {
  private readonly states = new WeakMap<Db, SettingsCacheState<T>>();

  constructor(private readonly ttlMs: number) {}

  private getState(db: Db): SettingsCacheState<T> {
    let state = this.states.get(db);
    if (!state) {
      state = {
        entries: new Map(),
        inFlight: new Map(),
        generations: new Map(),
      };
      this.states.set(db, state);
    }
    return state;
  }

  async get(
    db: Db,
    key: string,
    load: () => Promise<T>,
    now: () => number = Date.now,
  ): Promise<T> {
    // キャッシュまたは進行中の読み取りを再利用し、なければ DB 読み取りを開始する。
    const state = this.getState(db);
    const cached = state.entries.get(key);
    if (cached) {
      if (cached.expiresAt > now()) {
        return cached.value;
      }
      state.entries.delete(key);
    }

    const pending = state.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const startGeneration = state.generations.get(key) ?? 0;
    const loadPromise = Promise.resolve().then(async () => {
      const value = deepFreeze(await load());
      // 読み取り中に書き込みで世代が進んだ場合は、古い結果をキャッシュへ戻さない。
      if ((state.generations.get(key) ?? 0) === startGeneration) {
        state.entries.set(key, {
          value,
          expiresAt: now() + this.ttlMs,
        });
      }
      return value;
    });
    const clearInFlight = (): void => {
      if (state.inFlight.get(key) === loadPromise) {
        state.inFlight.delete(key);
      }
    };
    state.inFlight.set(key, loadPromise);
    // 成功時も失敗時も、この読み取り自身が登録した in-flight だけを片付ける。
    loadPromise.then(clearInFlight, clearInFlight);
    return loadPromise;
  }

  invalidate(db: Db, key: string): void {
    const state = this.states.get(db);
    if (!state) {
      return;
    }
    // 書き込み前から進行中の読み取りが古い結果をキャッシュしないよう世代を進める。
    state.generations.set(key, (state.generations.get(key) ?? 0) + 1);
    state.entries.delete(key);
    state.inFlight.delete(key);
  }
}

// キャッシュに渡す値は共有されるため、ネストした配列やオブジェクトまで凍結する。
function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}
