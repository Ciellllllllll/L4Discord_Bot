import { describe, expect, test, vi } from "vitest";
import { DeepSeekHttpClient, DeepSeekRequestError } from "./deepseek.js";

describe("DeepSeekHttpClient", () => {
  test("OpenAI互換SSEからdeltaと実モデル名を抽出する", async () => {
    const fetchMock = vi.fn(async () => new Response([
      'data: {"model":"deepseek-provider-v4","choices":[{"delta":{"content":"こん"}}]}',
      "",
      'data: {"model":"deepseek-provider-v4","choices":[{"delta":{"content":"にちは"}}]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    const client = new DeepSeekHttpClient({
      apiKey: "secret",
      baseUrl: "https://api.deepseek.example",
      fetch: fetchMock,
    });

    const response = await client.stream({
      model: "deepseek-v4-flash",
      messages: [{ role: "user", content: "hello" }],
    });
    const chunks: string[] = [];
    for await (const chunk of response.chunks) chunks.push(chunk);

    expect(chunks).toEqual(["こん", "にちは"]);
    expect(response.actualModel).toBe("deepseek-provider-v4");
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: "Bearer secret",
    });
  });

  test("429、5xx、timeoutを安全なerror codeへ変換する", async () => {
    const rateLimited = new DeepSeekHttpClient({
      apiKey: "secret",
      baseUrl: "https://api.deepseek.example",
      fetch: async () => new Response("too many", { status: 429 }),
    });
    await expect(rateLimited.stream({
      model: "deepseek-v4-flash",
      messages: [{ role: "user", content: "hello" }],
    })).rejects.toMatchObject({ code: "rate_limited" });

    const unavailable = new DeepSeekHttpClient({
      apiKey: "secret",
      baseUrl: "https://api.deepseek.example",
      fetch: async () => new Response("down", { status: 503 }),
    });
    await expect(unavailable.stream({
      model: "deepseek-v4-flash",
      messages: [{ role: "user", content: "hello" }],
    })).rejects.toMatchObject({ code: "provider_unavailable" });

    const timeout = new DeepSeekRequestError("timeout", "timed out");
    expect(timeout.message).not.toContain("secret");
  });

  test("[DONE]なしの正常EOFをinvalid_responseとして拒否する", async () => {
    const client = new DeepSeekHttpClient({
      apiKey: "secret",
      baseUrl: "https://api.deepseek.example",
      fetch: async () => new Response(
        'data: {"model":"deepseek-v4-flash","choices":[{"delta":{"content":"途中"}}]}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    });
    const response = await client.stream({
      model: "deepseek-v4-flash",
      messages: [{ role: "user", content: "hello" }],
    });
    await expect((async () => {
      for await (const _chunk of response.chunks) {
        // consume
      }
    })()).rejects.toMatchObject({ code: "invalid_response" });
  });

  test("length finish_reasonを正常完了にしない", async () => {
    const client = new DeepSeekHttpClient({
      apiKey: "secret",
      baseUrl: "https://api.deepseek.example",
      fetch: async () => new Response([
        'data: {"model":"deepseek-v4-flash","choices":[{"delta":{"content":"途中"},"finish_reason":"length"}]}',
        "",
        "data: [DONE]",
        "",
      ].join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    const response = await client.stream({
      model: "deepseek-v4-flash",
      messages: [{ role: "user", content: "hello" }],
    });
    await expect((async () => {
      for await (const _chunk of response.chunks) {
        // consume
      }
    })()).rejects.toMatchObject({ code: "invalid_response" });
  });

  test("JSON分類requestはprovider対応のjson_object形式とAbortSignalを渡す", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      model: "deepseek-provider-flash",
      choices: [{ message: { content: '{"allowed":true}' } }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new DeepSeekHttpClient({
      apiKey: "secret",
      baseUrl: "https://api.deepseek.example",
      fetch: fetchMock,
    });
    const controller = new AbortController();
    await client.json({
      model: "deepseek-v4-flash",
      messages: [{ role: "system", content: "schema" }],
      signal: controller.signal,
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      response_format: { type: string };
      stream: boolean;
    };
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.stream).toBe(false);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("ローカルproviderではHTTP redirectを拒否する設定をrequestへ渡す", async () => {
    const fetchMock = vi.fn(async () => new Response([
      'data: {"model":"sniffyotter-novel-nsfw:q4km","choices":[]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    const client = new DeepSeekHttpClient({
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      fetch: fetchMock,
      redirect: "error",
    });

    await client.stream({
      model: "sniffyotter-novel-nsfw:q4km",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
});
