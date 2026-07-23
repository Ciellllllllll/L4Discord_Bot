import { describe, expect, test, vi } from "vitest";

function tagsResponse(names: string[]): Response {
  return new Response(JSON.stringify({
    models: names.map((name) => ({ name, model: name })),
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("OllamaAvailability", () => {
  test("登録済みmodel tagだけを利用可能として短時間cacheする", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValue(tagsResponse(["sniffyotter-novel-nsfw:q4km"]));
    const { OllamaAvailability } = await import("./ollama.js");
    const availability = new OllamaAvailability({
      baseUrl: "http://127.0.0.1:11434",
      model: "sniffyotter-novel-nsfw:q4km",
      fetch: fetcher,
      cacheMs: 5_000,
      timeoutMs: 1_000,
    });

    await expect(availability.isModelAvailable()).resolves.toBe(true);
    await expect(availability.isModelAvailable()).resolves.toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/tags",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  test.each([
    ["tagなし", vi.fn<typeof fetch>().mockResolvedValue(tagsResponse(["other:model"]))],
    ["HTTP失敗", vi.fn<typeof fetch>().mockResolvedValue(new Response("no", { status: 503 }))],
    ["通信失敗", vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"))],
  ])("%sでは利用不能を返す", async (_label, fetcher) => {
    const { OllamaAvailability } = await import("./ollama.js");
    const availability = new OllamaAvailability({
      baseUrl: "http://127.0.0.1:11434/",
      model: "sniffyotter-novel-nsfw:q4km",
      fetch: fetcher,
      cacheMs: 0,
      timeoutMs: 1,
    });

    await expect(availability.isModelAvailable()).resolves.toBe(false);
  });
});
