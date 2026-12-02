import type { Message, MessageCreateOptions } from "discord.js";

// リンクプレビュー: 翻訳や動画を待たずにカードを先に出し、後から同じカードを完成形へ差し替えるための部品。

/** 完成前のカードを先に送る。送れたら true。失敗しても例外は投げない（完成形の送信で出し直す）。 */
export type ExpansionInitialReply = (message: Message, key: string, payload: MessageCreateOptions) => Promise<boolean>;

export type StagedBuild<T> = {
  /** 翻訳前の結果。生成処理が途中経過を渡さずに終わったときは undefined */
  initial: Promise<T | undefined>;
  final: Promise<T>;
  /** 完成形がもうできているか。できていれば先出しは要らない */
  settled(): boolean;
};

export function startStagedBuild<T>(build: (onInitial: (value: T) => void) => Promise<T>): StagedBuild<T> {
  let settled = false;
  let resolveInitial!: (value: T | undefined) => void;
  const initial = new Promise<T | undefined>((resolve) => { resolveInitial = resolve; });
  const final = build((value) => resolveInitial(value)).finally(() => {
    settled = true;
    resolveInitial(undefined);
  });
  // 先出しの送信中に失敗しても未処理の例外にしない。失敗は final を待つ側が受け取る
  final.catch(() => undefined);
  return { initial, final, settled: () => settled };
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
