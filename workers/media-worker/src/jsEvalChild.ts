// 外部 JS はこの使い捨て子プロセスの中だけで実行する。
// 親プロセスから標準入力で JSON { code, env } を受け取り、結果を標準出力へ JSON で返す。
// このファイルはテスト時に Node.js が直接動かすため、消去可能な型注釈以外の TypeScript 構文を使わない。

type EvalRequest = {
  code: string;
  env: Record<string, unknown>;
};

type EvalResponse =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function writeResponse(response: EvalResponse): void {
  // 標準出力が閉じる前に終了すると結果が欠けるため、書き込み完了後に終了する。
  const text = JSON.stringify(response);
  process.stdout.write(text, () => {
    process.exit(response.ok ? 0 : 1);
  });
}

async function main(): Promise<void> {
  let response: EvalResponse;
  try {
    const request = JSON.parse(await readStdin()) as EvalRequest;
    const argumentNames = Object.keys(request.env);
    const evaluate = new Function(...argumentNames, request.code) as (...values: unknown[]) => unknown;
    response = { ok: true, value: evaluate(...Object.values(request.env)) };
    // 循環参照や BigInt など JSON にできない結果も、ここで失敗として扱う。
    JSON.stringify(response);
  } catch (error) {
    response = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  writeResponse(response);
}

void main();
