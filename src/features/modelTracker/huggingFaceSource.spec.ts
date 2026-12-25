import assert from "node:assert/strict";
import test from "node:test";
import {
  createHuggingFaceSources,
  type HuggingFaceSourceLog,
} from "./huggingFaceSource.js";

const MAIN_GROUP_ID = "hugging-face";
const MAIN_ORGANIZATIONS = [
  "openai",
  "google",
  "meta-llama",
  "mistralai",
  "deepseek-ai",
  "Qwen",
  "zai-org",
  "moonshotai",
  "MiniMaxAI",
  "CohereLabs",
  "xai-org",
] as const;
const WARNING_MESSAGE = "model tracker Hugging Face organization fetch failed";

function createSource(id: string, log?: HuggingFaceSourceLog) {
  const source = createHuggingFaceSources(log).find((item) => item.id === id);
  assert.ok(source);
  return source;
}

function createLog() {
  const warnings: { bindings: Record<string, unknown>; message: string }[] = [];
  const log = {
    warn(bindings: Record<string, unknown>, message: string) {
      warnings.push({ bindings, message });
    },
  } as unknown as HuggingFaceSourceLog;
  return { log, warnings };
}

test("Hugging Face starts fetching every organization in the group together", async (t) => {
  let releaseFetches = () => {};
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetches = resolve;
  });
  const startedOrganizations: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    const organization = new URL(String(input)).searchParams.get("author")!;
    startedOrganizations.push(organization);
    await fetchGate;
    return Response.json(
      [{ id: `${organization}/Model-${organization}`, createdAt: new Date().toISOString() }],
      { headers: { etag: `"parallel-${organization}"` } },
    );
  });

  const pending = createSource(MAIN_GROUP_ID).fetchModels(new AbortController().signal);

  // 1つの応答を待つ前に、グループ内の全組織の取得が始まっている
  assert.deepEqual(startedOrganizations, [...MAIN_ORGANIZATIONS]);
  releaseFetches();
  const models = await pending;
  assert.equal(models.length, MAIN_ORGANIZATIONS.length);
});

test("Hugging Face keeps the organization order when responses finish in reverse", async (t) => {
  const resolveByOrganization = new Map<string, () => void>();
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0]) => (
    new Promise<Response>((resolve) => {
      const organization = new URL(String(input)).searchParams.get("author")!;
      resolveByOrganization.set(organization, () => resolve(Response.json(
        [{ id: `${organization}/Order-${organization}`, createdAt: new Date().toISOString() }],
        { headers: { etag: `"order-${organization}"` } },
      )));
    })
  ));

  const pending = createSource(MAIN_GROUP_ID).fetchModels(new AbortController().signal);
  assert.equal(resolveByOrganization.size, MAIN_ORGANIZATIONS.length);

  // 定義と逆の順に応答を返す
  for (const organization of [...MAIN_ORGANIZATIONS].reverse()) {
    resolveByOrganization.get(organization)!();
  }
  const models = await pending;
  assert.deepEqual(
    models.map(({ url }) => url),
    MAIN_ORGANIZATIONS.map((organization) => (
      `https://huggingface.co/${organization}/Order-${organization}`
    )),
  );
});

test("Hugging Face keeps other organizations when one fails or times out", async (t) => {
  const { log, warnings } = createLog();
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    const organization = new URL(String(input)).searchParams.get("author")!;
    if (organization === "openai") {
      return new Response("unavailable", { status: 503 });
    }
    if (organization === "google") {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (organization === "meta-llama") {
      return Response.json(
        [{ id: "meta-llama/Llama-Partial-Test", createdAt: new Date().toISOString() }],
        { headers: { etag: `"partial-${organization}"` } },
      );
    }
    return Response.json([], { headers: { etag: `"partial-${organization}"` } });
  });

  const models = await createSource(MAIN_GROUP_ID, log).fetchModels(
    new AbortController().signal,
  );

  assert.deepEqual(
    models.map(({ url }) => url),
    ["https://huggingface.co/meta-llama/Llama-Partial-Test"],
  );
  assert.deepEqual(
    warnings.map(({ bindings }) => bindings.organization).sort(),
    ["google", "openai"],
  );
  assert.ok(warnings.every(({ message }) => message === WARNING_MESSAGE));
});

test("Hugging Face fails the initial baseline when one organization fails", async (t) => {
  const { log, warnings } = createLog();
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    const organization = new URL(String(input)).searchParams.get("author")!;
    if (organization === "google") {
      return new Response("unavailable", { status: 503 });
    }
    return Response.json(
      [{ id: `${organization}/Baseline-${organization}`, createdAt: new Date().toISOString() }],
      { headers: { etag: `"baseline-${organization}"` } },
    );
  });

  await assert.rejects(
    createSource(MAIN_GROUP_ID, log).fetchModels(new AbortController().signal, false),
    (error: Error) => {
      assert.match(error.message, /HTTP 503/);
      assert.match(error.message, /author=google&/);
      return true;
    },
  );
  assert.deepEqual(warnings.map(({ bindings }) => bindings.organization), ["google"]);
});

test("Hugging Face fails when every organization fails", async (t) => {
  const { log, warnings } = createLog();
  const requestedOrganizations: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    requestedOrganizations.push(new URL(String(input)).searchParams.get("author")!);
    return new Response("unavailable", { status: 503 });
  });

  await assert.rejects(
    createSource(MAIN_GROUP_ID, log).fetchModels(new AbortController().signal),
    (error: Error) => {
      assert.match(error.message, /HTTP 503/);
      assert.match(error.message, /author=openai&/);
      return true;
    },
  );
  assert.deepEqual(requestedOrganizations, [...MAIN_ORGANIZATIONS]);
  assert.equal(warnings.length, MAIN_ORGANIZATIONS.length);
});

test("Hugging Face stops when the whole scan is aborted", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (
    _input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => (
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })
  ));

  const pending = createSource(MAIN_GROUP_ID).fetchModels(controller.signal);
  controller.abort(new Error("scan stopped"));

  await assert.rejects(pending, /scan stopped/);
});

test("Hugging Face reuses cached organization lists on 304", async (t) => {
  const versions = new Map<string, { etag: string; body: { id: string; createdAt: string }[] }>(
    MAIN_ORGANIZATIONS.map((organization) => [
      organization,
      {
        etag: `"cache-${organization}"`,
        body: [{ id: `${organization}/Cached-${organization}`, createdAt: new Date().toISOString() }],
      },
    ]),
  );
  const headersByOrganization = new Map<string, (string | null)[]>();
  t.mock.method(globalThis, "fetch", async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const organization = new URL(String(input)).searchParams.get("author")!;
    const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
    const headers = headersByOrganization.get(organization) ?? [];
    headers.push(ifNoneMatch);
    headersByOrganization.set(organization, headers);
    const version = versions.get(organization)!;
    if (ifNoneMatch === version.etag) {
      return new Response(null, { status: 304 });
    }
    return Response.json(version.body, { headers: { etag: version.etag } });
  });
  const source = createSource(MAIN_GROUP_ID);
  const signal = new AbortController().signal;

  const first = await source.fetchModels(signal);
  const second = await source.fetchModels(signal);

  assert.deepEqual(second, first);
  for (const organization of MAIN_ORGANIZATIONS) {
    const headers = headersByOrganization.get(organization);
    assert.equal(headers?.length, 2);
    assert.equal(headers?.[1], `"cache-${organization}"`);
  }
});

test("Hugging Face keeps list state across a 304 response", async (t) => {
  const hourMs = 60 * 60 * 1000;
  const now = Date.now();
  const initialRepositories = Array.from({ length: 100 }, (_, index) => ({
    id: `Qwen/History-${index}`,
    createdAt: new Date(now - (index + 1) * hourMs).toISOString(),
  }));
  const oldestCreatedAt = initialRepositories.at(-1)!.createdAt;
  const updatedRepositories = [
    { id: "Qwen/Brand-New", createdAt: new Date(now).toISOString() },
    ...initialRepositories.slice(0, 98),
    { id: "Qwen/Late-Same-Time", createdAt: oldestCreatedAt },
  ];
  let qwenRequestCount = 0;
  t.mock.method(globalThis, "fetch", async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const organization = new URL(String(input)).searchParams.get("author")!;
    if (organization !== "Qwen") {
      return Response.json([], { headers: { etag: `"state-${organization}"` } });
    }
    qwenRequestCount += 1;
    const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
    if (qwenRequestCount === 1) {
      return Response.json(initialRepositories, { headers: { etag: '"qwen-history-1"' } });
    }
    if (qwenRequestCount === 2) {
      assert.equal(ifNoneMatch, '"qwen-history-1"');
      return new Response(null, { status: 304 });
    }
    assert.equal(ifNoneMatch, '"qwen-history-1"');
    return Response.json(updatedRepositories, { headers: { etag: '"qwen-history-2"' } });
  });
  const source = createSource(MAIN_GROUP_ID);
  const signal = new AbortController().signal;

  await source.fetchModels(signal);
  const after304 = await source.fetchModels(signal);
  const updated = await source.fetchModels(signal);

  assert.ok(after304.every(({ isOldModel }) => isOldModel === false));
  const brandNew = updated.find(({ modelId }) => modelId === "Brand-New");
  const lateSameTime = updated.find(({ modelId }) => modelId === "Late-Same-Time");
  assert.equal(brandNew?.isOldModel, false);
  assert.equal(lateSameTime?.isOldModel, true);
});
