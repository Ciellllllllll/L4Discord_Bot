// ログ出力用にエラーから安全な基本情報（name / message / stack / code / status）だけを抜き出す。
// DiscordAPIError の requestBody や pg の detail など、利用者本文を含みうる項目は落とす。
export type SafeLogError = {
  name?: string;
  message: string;
  stack?: string;
  code?: string | number;
  status?: number;
};

export function summarizeErrorForLog(err: unknown): SafeLogError {
  if (!(err instanceof Error)) {
    return { message: String(err) };
  }
  const fields = err as { code?: unknown; status?: unknown };
  const code = typeof fields.code === "string" || typeof fields.code === "number"
    ? fields.code
    : undefined;
  const status = typeof fields.status === "number" ? fields.status : undefined;
  return {
    name: err.name,
    message: err.message,
    stack: err.stack,
    code,
    status,
  };
}
