export class SteamHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
    readonly bodyPreview: string,
  ) {
    super(message);
    this.name = "SteamHttpError";
  }
}

export function appdetailsSingleErrorLogFields(err: unknown): Record<string, unknown> {
  if (err instanceof SteamHttpError) {
    return {
      err: err.message,
      status: err.status,
      bodyPreview: err.bodyPreview,
    };
  }
  return { err };
}
