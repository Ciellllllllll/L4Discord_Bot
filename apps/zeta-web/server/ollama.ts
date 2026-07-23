import { z } from "zod";

const tagsSchema = z.object({
  models: z.array(z.object({
    name: z.string().min(1),
    model: z.string().min(1).optional(),
  })),
});

interface OllamaAvailabilityOptions {
  baseUrl: string;
  model: string;
  fetch?: typeof fetch;
  cacheMs?: number;
  timeoutMs?: number;
}

export class OllamaAvailability {
  private readonly fetchImpl: typeof fetch;
  private readonly cacheMs: number;
  private readonly timeoutMs: number;
  private cached: { available: boolean; expiresAt: number } | null = null;

  constructor(private readonly options: OllamaAvailabilityOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.cacheMs = options.cacheMs ?? 5_000;
    this.timeoutMs = options.timeoutMs ?? 1_500;
  }

  async isModelAvailable(): Promise<boolean> {
    const now = Date.now();
    if (this.cacheMs > 0 && this.cached && this.cached.expiresAt > now) {
      return this.cached.available;
    }

    let available = false;
    try {
      const response = await this.fetchImpl(
        `${this.options.baseUrl.replace(/\/+$/, "")}/api/tags`,
        {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
      if (response.ok) {
        const parsed = tagsSchema.safeParse(await response.json());
        available = parsed.success && parsed.data.models.some((entry) => (
          entry.name === this.options.model || entry.model === this.options.model
        ));
      }
    } catch {
      available = false;
    }

    if (this.cacheMs > 0) {
      this.cached = { available, expiresAt: now + this.cacheMs };
    }
    return available;
  }
}
