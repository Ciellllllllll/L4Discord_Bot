import type { Message, MessageCreateOptions } from "discord.js";

// リンクプレビュー: 翻訳や動画を待たずにカードを先に出し、後から同じカードを完成形へ差し替えるための部品。

/** 完成前のカードを先に送る。送れたら true。失敗しても例外は投げない（完成形の送信で出し直す）。 */
export type ExpansionInitialReply = (message: Message, key: string, payload: MessageCreateOptions) => Promise<boolean>;

export type StagedBuild<T> = {
  /**
   * 最初に先出しできる結果。成功を待つ場合は成功が届いた時点。
   * 完成まで無ければ undefined。
   */
  initial: Promise<T[] | undefined>;
  final: Promise<T[]>;
  /** index 番目の初期結果。未着なら届くまで待ち、完成済みなら undefined */
  initialAt(index: number): Promise<T | undefined>;
  /** 完成形がもうできているか。できていれば先出しは要らない */
  settled(): boolean;
};

/** 先頭から届いた結果だけを配列に積み、増えるたびに onInitial へ渡す */
export function createInitialPrefix<T>(
  onInitial?: (values: T[]) => void,
): (index: number, value: T) => void {
  const values: T[] = [];
  const pending = new Map<number, T>();
  let next = 0;

  // index 順に並べ、先頭から連続した準備済みの結果だけを積む
  return (index, value) => {
    pending.set(index, value);
    const before = values.length;
    while (pending.has(next)) {
      values.push(pending.get(next)!);
      pending.delete(next);
      next += 1;
    }
    // 内容が増えたときだけ、同じ配列を受け取る呼び出し元へ通知する
    if (values.length > before) {
      onInitial?.(values);
    }
  };
}

export function startStagedBuild<T>(
  build: (onInitial: (values: T[]) => void) => Promise<T[]>,
  isSuccess?: (value: T) => boolean,
): StagedBuild<T> {
  const waiters = new Map<number, (value: T | undefined) => void>();
  let latest: T[] = [];
  // settled は全件の完成形の確定、initialSettled は initial の確定を表す
  let settled = false;
  let initialSettled = false;
  let resolveInitial!: (value: T[] | undefined) => void;
  const initial = new Promise<T[] | undefined>((resolve) => {
    resolveInitial = resolve;
  });

  // 全件の生成が終わったら、待っている取得と先出しを確定させる
  const finish = (values?: T[]) => {
    settled = true;
    if (values) {
      latest = values;
    }
    for (const resolve of waiters.values()) {
      resolve(undefined);
    }
    waiters.clear();
    if (!initialSettled) {
      initialSettled = true;
      resolveInitial(undefined);
    }
  };

  // 先頭から結果が届くたびに、その index を待つ取得を起こす
  const final = build((values) => {
    latest = values;
    for (const [index, resolve] of waiters) {
      if (index < values.length) {
        resolve(values[index]);
        waiters.delete(index);
      }
    }
    // 成功を待つ場合は、最初の成功が届くまで initial を確定させない
    if (!initialSettled && (!isSuccess || values.some(isSuccess))) {
      initialSettled = true;
      resolveInitial(values);
    }
  }).then(
    (values) => {
      finish(values);
      return values;
    },
    (error: unknown) => {
      finish();
      throw error;
    },
  );
  // 先出しを待たずに失敗しても未処理の例外にしない
  // 失敗は final を待つ側が受け取る
  final.catch(() => undefined);

  return {
    initial,
    final,
    settled: () => settled,
    initialAt: (index) => {
      if (settled) {
        return Promise.resolve(undefined);
      }
      if (index < latest.length) {
        return Promise.resolve(latest[index]);
      }
      return new Promise<T | undefined>((resolve) => {
        waiters.set(index, resolve);
      });
    },
  };
}

/** 先出しが済むまで待つ。完成形への差し替えは run.finalTasks で続け、次のサイトの先出しを待たせない。 */
export async function runStaged(
  run: { finalTasks: Promise<void>[] },
  start: (initialSent: () => void) => Promise<void>,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const done = start(resolve);
    run.finalTasks.push(done);
    done.then(resolve, reject);
  });
}

/** 内容が同じカードへの無駄な編集を省くための比較用の文字列 */
export function payloadSignature(payload: MessageCreateOptions): string {
  return JSON.stringify([payload.content ?? null, payload.components ?? []]);
}
