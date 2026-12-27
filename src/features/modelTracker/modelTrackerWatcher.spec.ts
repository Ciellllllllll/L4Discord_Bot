import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PgQueryable } from "../../core/db/postgres.js";
import { createHuggingFaceSources } from "./huggingFaceSource.js";
import { INFERENCE_CODE_SOURCE_ID } from "./inferenceCodeSource.js";
import { createRejectedCandidateCache } from "./modelTrackerDecisionFilter.js";
import { PostgresModelTrackerRepository } from "./modelTrackerRepository.js";
import type { ModelTrackerSource, TrackedModel } from "./modelTrackerTypes.js";
import { shareSourceModels } from "./sharedSourceModels.js";
import { modelKey } from "./modelTrackerVendors.js";
import {
  scanModelTracker,
  startModelTrackerWatcher,
  type ModelTrackerWatcherDeps,
} from "./modelTrackerWatcher.js";

type RepositoryMethod = Exclude<keyof PostgresModelTrackerRepository, "pool">;

function trackedModel(vendor: string, modelId: string): TrackedModel {
  return { key: modelKey(vendor, modelId), vendor, modelId, name: null, url: null };
}

/**
 * DB の代わりにメモリへ記録する、通知の環境を作る。
 * failOnce に入れた名前の DB 操作は、次の1回だけ失敗する。
 */
function createTracker(t: TestContext) {
  const recordedSources = new Map<string, string>();
  const baselines = new Set<string>();
  const releasedKeys = new Set<string>();
  const leakMessages = new Map<string, string>();
  const failOnce = new Set<RepositoryMethod>();
  const listedGuildIds: string[] = [];

  // Repository のメソッドを差し替える
  const mockMethod = <Args extends unknown[], Result>(
    name: RepositoryMethod,
    implementation: (...args: Args) => Result,
  ) => {
    t.mock.method(PostgresModelTrackerRepository.prototype, name, async (...args: unknown[]) => {
      if (failOnce.delete(name)) {
        throw new Error(`${name} failed`);
      }
      return implementation(...(args as Args));
    });
  };
  mockMethod("getSetting", (guildId: string) => {
    listedGuildIds.push(guildId);
    return { guildId, channelId: "channel", vendorRoles: new Map() };
  });
  mockMethod("hasBaseline", (sourceId: string) => baselines.has(sourceId));
  mockMethod("findOtherKeysKnownByVendor", (otherKeys: readonly string[]) => {
    const knownSuffixes = new Set(
      [...recordedSources.keys()]
        .filter((key) => !key.startsWith("other:"))
        .map((key) => key.slice(key.indexOf(":") + 1)),
    );
    return new Set(otherKeys.filter((key) => knownSuffixes.has(key.slice(key.indexOf(":") + 1))));
  });
  mockMethod("listRecordedModelsByVendors", (vendors: readonly string[]) => (
    [...recordedSources.keys()]
      .map((key) => {
        const [vendor, modelId] = key.split(":") as [string, string];
        return { key, vendor, modelId };
      })
      .filter(({ vendor }) => vendors.includes(vendor))
  ));
  mockMethod("recordSourceModels", (
    sourceId: string,
    models: readonly TrackedModel[],
    isBaselineDone: boolean,
    releasedKeysOnBaseline: readonly string[] = [],
  ) => {
    const added = models.filter(({ key }) => !recordedSources.has(key));
    added.forEach(({ key }) => recordedSources.set(key, sourceId));
    if (!isBaselineDone) {
      if (releasedKeysOnBaseline.length > 0) {
        if (failOnce.delete("markReleased")) {
          throw new Error("markReleased failed");
        }
        releasedKeysOnBaseline.forEach((key) => releasedKeys.add(key));
      }
      baselines.add(sourceId);
      return [];
    }
    return added;
  });
  mockMethod("recordBaselinedSourceModelsBatch", (
    entries: readonly { sourceId: string; models: readonly TrackedModel[] }[],
  ) => {
    const addedBySource = new Map<string, TrackedModel[]>();
    for (const { sourceId, models } of entries) {
      const added = models.filter(({ key }) => !recordedSources.has(key));
      added.forEach(({ key }) => recordedSources.set(key, sourceId));
      if (added.length > 0) {
        addedBySource.set(sourceId, added);
      }
    }
    return addedBySource;
  });
  mockMethod("listOpenLeaks", (sourceIds: readonly string[]) => (
    [...recordedSources]
      .filter(([key, sourceId]) => sourceIds.includes(sourceId) && !releasedKeys.has(key))
      .map(([key, sourceId]) => {
        const [vendor, modelId] = key.split(":") as [string, string];
        return { key, vendor, modelId, sourceId };
      })
  ));
  mockMethod("markReleased", (keys: readonly string[]) => {
    keys.forEach((key) => releasedKeys.add(key));
  });
  mockMethod("forgetModels", (keys: readonly string[]) => {
    keys.forEach((key) => recordedSources.delete(key));
  });
  mockMethod("saveLeakMessage", (_setting: unknown, id: string, keys: readonly string[]) => {
    keys.forEach((key) => leakMessages.set(key, id));
  });
  mockMethod("findLeakMessageId", (_setting: unknown, keys: readonly string[]) => (
    keys.map((key) => leakMessages.get(key)).find((id) => id !== undefined) ?? null
  ));

  // 送ったカードの文章と、返信先を記録するチャンネル
  const sent: { text: string; replyTo: string | null }[] = [];
  const hooks = { beforeSend: (_replyTo: string | null) => {}, afterSend: () => {} };
  const channel = {
    isTextBased: () => true,
    isDMBased: () => false,
    isSendable: () => true,
    async send(payload: { reply?: { messageReference: string } }) {
      const replyTo = payload.reply?.messageReference ?? null;
      hooks.beforeSend(replyTo);
      sent.push({ text: JSON.stringify(payload), replyTo });
      hooks.afterSend();
      return { id: `message-${sent.length}` };
    },
  };
  const warnings: string[] = [];
  const ctx = {
    config: { GUILD_ID: "guild", OPENAI_API_BASE: "https://api.openai.com/v1" },
    mainPgPool: {},
    client: { channels: { fetch: async () => channel } },
    log: { info() {}, debug() {}, warn: (_: unknown, message: string) => warnings.push(message) },
  } as unknown as ModelTrackerWatcherDeps;

  const scan = (sources: readonly ModelTrackerSource[], allSources = sources) => (
    scanModelTracker(ctx, new AbortController().signal, sources, allSources)
  );
  return {
    ctx,
    failOnce,
    hooks,
    listedGuildIds,
    recordedSources,
    releasedKeys,
    scan,
    sent,
    warnings,
  };
}

/** models を書き換えると、次の確認での一覧が変わる情報源。 */
function createSource(id: string, models: TrackedModel[], stage?: "leak" | "release") {
  const source = {
    id,
    label: id,
    badge: "test",
    stage,
    models,
    fetchModels: async () => source.models,
  };
  return source;
}

// 記録の前に読めなければ記録せず、記録の後に失敗したら記録を消すので、どちらも次の確認で通知される
for (const method of ["getSetting","listOpenLeaks", "markReleased"] as const) {
  test(`new models are sent by the next scan after ${method} fails once`, async (t) => {
    const { failOnce, scan, sent } = createTracker(t);
    const source = createSource("source", [trackedModel("xai", "grok-5")]);
    await scan([source]);

    source.models = [...source.models, trackedModel("xai", "grok-6")];
    failOnce.add(method);
    await assert.rejects(scan([source]), new RegExp(`${method} failed`));
    assert.equal(sent.length, 0);

    await scan([source]);
    await scan([source]);
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!.text.includes("grok-6"));
  });
}

test("models not sent yet are sent by the next scan after the scan stops halfway", async (t) => {
  const { failOnce, hooks, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("google", "gemini-8")], "release");
  const leak = createSource("leak", [trackedModel("google", "gemini-9")], "leak");
  const other = createSource("other", [trackedModel("xai", "grok-5")]);
  await scan([other, release, leak]);

  // 正式公開を送った直後の印付けに失敗する。まだ送っていない grok-6 は、次の確認で送る
  release.models = [...release.models, trackedModel("google", "gemini-9")];
  other.models = [...other.models, trackedModel("xai", "grok-6")];
  hooks.afterSend = () => {
    failOnce.add("markReleased");
    hooks.afterSend = () => {};
  };
  await assert.rejects(scan([other, release, leak]), /markReleased failed/);
  assert.equal(sent.length, 1);

  await scan([other, release, leak]);
  await scan([other, release, leak]);
  assert.equal(sent.filter(({ text }) => text.includes("grok-6")).length, 1);
});

test("a source that cannot be recorded does not stop the other sources", async (t) => {
  const { failOnce, scan, sent, warnings } = createTracker(t);
  const first = createSource("first", [trackedModel("xai", "grok-5")]);
  const second = createSource("second", [trackedModel("meta", "muse-1")]);
  await scan([first, second]);

  first.models = [...first.models, trackedModel("xai", "grok-6")];
  second.models = [...second.models, trackedModel("meta", "muse-2")];
  failOnce.add("recordBaselinedSourceModelsBatch");
  failOnce.add("recordSourceModels");
  await scan([first, second]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("muse-2"));
  assert.deepEqual(warnings, [
    "model tracker batch record failed",
    "model tracker source record failed",
  ]);

  await scan([first, second]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.text.includes("grok-6"));
});

test("a failed batch record falls back to sequential records for all sources", async (t) => {
  const { failOnce, recordedSources, scan, sent, warnings } = createTracker(t);
  const first = createSource("first", [trackedModel("xai", "grok-5")]);
  const second = createSource("second", [trackedModel("meta", "muse-1")]);
  await scan([first, second]);

  first.models = [...first.models, trackedModel("xai", "grok-6")];
  second.models = [...second.models, trackedModel("meta", "muse-2")];
  failOnce.add("recordBaselinedSourceModelsBatch");
  await scan([first, second]);

  assert.equal(recordedSources.get("xai:grok-6"), "first");
  assert.equal(recordedSources.get("meta:muse-2"), "second");
  assert.equal(sent.length, 2);
  assert.ok(sent.some(({ text }) => text.includes("grok-6")));
  assert.ok(sent.some(({ text }) => text.includes("muse-2")));
  assert.deepEqual(warnings, ["model tracker batch record failed"]);
});

test("a model returned by multiple baselined sources belongs to the first source", async (t) => {
  const { recordedSources, scan } = createTracker(t);
  const release = createSource("release-first", [trackedModel("xai", "grok-5")], "release");
  const leak = createSource("leak-second", [trackedModel("meta", "muse-1")], "leak");
  await scan([release, leak]);

  const shared = trackedModel("google", "gemini-9");
  release.models = [...release.models, shared];
  leak.models = [...leak.models, shared];
  await scan([release, leak]);

  assert.equal(recordedSources.get(shared.key), "release-first");
});

test("notifications are sent once even if the reply target cannot be saved or read", async (t) => {
  const { failOnce, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("google", "gemini-8")], "release");
  const leak = createSource("leak", [trackedModel("google", "gemini-7")], "leak");
  await scan([release, leak]);

  // 会社の違う2件の LEAK。1件目の投稿を覚えられなくても、2件目を送る
  const leaked = [trackedModel("google", "gemini-9"), trackedModel("xai", "grok-6")];
  leak.models = [...leak.models, ...leaked];
  failOnce.add("saveLeakMessage");
  await scan([release, leak]);
  await scan([release, leak]);
  assert.equal(sent.length, 2);

  // 1件目の返信先を読めなくても、正式公開を普通の投稿として送り、2件目は返信で送る
  release.models = [...release.models, ...leaked];
  failOnce.add("findLeakMessageId");
  await scan([release, leak]);
  await scan([release, leak]);
  assert.deepEqual(sent.slice(2).map(({ replyTo }) => replyTo), [null, "message-2"]);
});

test("a release is sent without a reply when the bot cannot read message history", async (t) => {
  const { hooks, releasedKeys, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("google", "gemini-8")], "release");
  const leak = createSource("leak", [trackedModel("google", "gemini-7")], "leak");
  await scan([release, leak]);
  const leaked = trackedModel("google", "gemini-9");
  leak.models = [...leak.models, leaked];
  await scan([release, leak]);

  // LEAK を投稿した後に「メッセージ履歴を読む」権限が外され、返信だけが拒否される
  const attempts: (string | null)[] = [];
  hooks.beforeSend = (replyTo) => {
    attempts.push(replyTo);
    if (replyTo) {
      const message = "Cannot reply without permission to read message history";
      throw Object.assign(new Error(message), { code: 160_002, status: 403 });
    }
  };
  release.models = [...release.models, leaked];
  await scan([release, leak]);
  await scan([release, leak]);

  assert.deepEqual(attempts, ["message-1", null]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.text.includes("gemini-9"));
  assert.ok(releasedKeys.has(leaked.key));
});

test("a leak found in the first fetch of a release source is only marked as released", async (t) => {
  const { releasedKeys, scan, sent } = createTracker(t);
  const leaked = trackedModel("google", "gemini-9");
  const leak = createSource("leak", [leaked], "leak");
  await scan([leak]);

  // 後から足した公開済みの一覧に、すでに載っていた。いつ公開されたか分からないので知らせない
  const release = createSource("release", [leaked], "release");
  await scan([release, leak]);
  assert.deepEqual([...releasedKeys], [leaked.key]);
  await scan([release, leak]);
  assert.equal(sent.length, 0);
});

test("a leak of an old model is only marked as released", async (t) => {
  const { releasedKeys, scan, sent } = createTracker(t);
  const oldLeak = trackedModel("qwen", "qwen8-max");
  const recentLeak = trackedModel("qwen", "qwen9-max");
  const leak = createSource("leak", [oldLeak, recentLeak], "leak");
  const release = createSource("release", [trackedModel("qwen", "qwen7-max")], "release");
  await scan([release, leak]);

  // 以前から公開されていた qwen8-max は印だけを付け、qwen9-max は正式公開として知らせる
  release.models = [recentLeak, { ...oldLeak, isOldModel: true }];
  await scan([release, leak]);
  await scan([release, leak]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("qwen9-max"));
  assert.ok(!sent[0]!.text.includes("qwen8-max"));
  assert.deepEqual([...releasedKeys].sort(), [oldLeak.key, recentLeak.key]);
});

test("an old model first seen together with its leak is not sent as a leak", async (t) => {
  const { releasedKeys, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("qwen", "qwen7-max")], "release");
  const leak = createSource("leak", [trackedModel("xai", "grok-5")], "leak");
  await scan([release, leak]);

  // DB に記録の無い古いモデルが、公開済みの一覧と LEAK の情報源に、同じ確認で載った
  const oldModel = trackedModel("qwen", "qwen8-max");
  release.models = [...release.models, { ...oldModel, isOldModel: true }];
  leak.models = [...leak.models, oldModel];
  await scan([release, leak]);
  assert.deepEqual([...releasedKeys], [oldModel.key]);
  await scan([release, leak]);
  assert.equal(sent.length, 0);
});

test("new models are sent by the next scan after the channel is unavailable once", async (t) => {
  const { ctx, scan, sent, warnings } = createTracker(t);
  const source = createSource("source", [trackedModel("xai", "grok-5")]);
  await scan([source]);

  // 新着を見つけた回だけ、Discord がチャンネルの取得に 503 を返す
  source.models = [...source.models, trackedModel("xai", "grok-6")];
  const failFetch = async () => {
    throw Object.assign(new Error("Service Unavailable"), { status: 503 });
  };
  t.mock.method(ctx.client.channels, "fetch", failFetch, { times: 1 });
  await scan([source]);
  assert.equal(sent.length, 0);
  assert.ok(warnings.includes("model tracker channel unavailable"));

  await scan([source]);
  await scan([source]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("grok-6"));
});

test("a release matched to a leak by version is not also sent as a new model", async (t) => {
  const { scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("qwen", "qwen8-max")], "release");
  const leak = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("qwen", "qwen-8")], "leak");
  await scan([release, leak]);
  leak.models = [trackedModel("qwen", "qwen-9")];
  await scan([release, leak]);
  assert.equal(sent.length, 1);

  // 正式名の qwen9-max は記録の無い新着でもあるが、LEAK への返信の1通だけを送る
  release.models = [...release.models, trackedModel("qwen", "qwen9-max")];
  await scan([release, leak]);
  await scan([release, leak]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.text.includes("正式公開"));
  assert.ok(sent[1]!.text.includes("qwen9-max"));
  assert.equal(sent[1]!.replyTo, "message-1");
});

test("a leak matching both an old and a new model is not sent as a release", async (t) => {
  const { releasedKeys, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("qwen", "qwen7-max")], "release");
  const leaked = trackedModel("qwen", "qwen-9");
  const leak = createSource(INFERENCE_CODE_SOURCE_ID, [leaked], "leak");
  await scan([release, leak]);

  // 版番号だけの LEAK "qwen-9" に、以前から公開されていたモデルと、新着のモデルの両方が当てはまる
  const oldModel = { ...trackedModel("qwen", "qwen9-mini"), isOldModel: true };
  release.models = [...release.models, oldModel, trackedModel("qwen", "qwen9-max")];
  await scan([release, leak]);
  await scan([release, leak]);

  // LEAK は公開済みの印だけを付け、qwen9-max は普通の新着として知らせる
  assert.deepEqual([...releasedKeys], [leaked.key]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("qwen9-max"));
  assert.ok(!sent[0]!.text.includes("正式公開"));
});

test("a leak that arrives after its model was notified is not sent", async (t) => {
  const { releasedKeys, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("openai", "gpt-6.3-astra")], "release");
  const oldLeak = trackedModel("openai", "gpt-6.3");
  const leak = createSource(INFERENCE_CODE_SOURCE_ID, [oldLeak], "leak");
  await scan([release, leak]);
  release.models = [...release.models, trackedModel("openai", "gpt-6.4-astra")];
  await scan([release, leak]);
  assert.equal(sent.length, 1);

  // 公開を知らせた後に、版番号だけの名前の対応コードが届いた
  const lateLeak = trackedModel("openai", "gpt-6.4");
  leak.models = [lateLeak];
  await scan([release, leak]);
  await scan([release, leak]);
  assert.equal(sent.length, 1);
  assert.ok(releasedKeys.has(lateLeak.key));
});

test("released models are not sent when the first leak fetch comes later", async (t) => {
  const { releasedKeys, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("qwen", "qwen9-max")], "release");
  await scan([release]);

  // LEAK の情報源は、公開済みの一覧の初回より後の回に、初めて取得できた
  const leaked = trackedModel("qwen", "qwen-9");
  const leak = createSource(INFERENCE_CODE_SOURCE_ID, [leaked], "leak");
  await scan([release, leak]);
  await scan([release, leak]);
  assert.equal(sent.length, 0);
  assert.deepEqual([...releasedKeys], [leaked.key]);
});

test("a codename that was once matched to a released model is never sent", async (t) => {
  const { scan, sent } = createTracker(t);
  const leak = createSource("leak", [trackedModel("other", "beam")], "leak");
  await scan([leak]);

  // 公開済みと分かった step5 は記録だけをする。照合用の一覧から外れて印が消えても、新着にはしない
  const codename = trackedModel("other", "step5");
  leak.models = [{ ...codename, isOldModel: true }];
  await scan([leak]);
  leak.models = [codename];
  await scan([leak]);
  assert.equal(sent.length, 0);
});

test("only the configured server is notified", async (t) => {
  const { listedGuildIds, scan } = createTracker(t);
  await scan([createSource("source", [trackedModel("xai", "grok-5")])]);
  assert.deepEqual(listedGuildIds, ["guild"]);
});

/**
 * Hugging Face の Qwen の一覧を再現する。ほかの組織の一覧は空。
 * 返り値の repositories を書き換えると、次の確認での一覧が変わる。
 */
function mockQwenRepositories(t: TestContext) {
  const createRepository = (name: string, ageDays: number) => {
    const createdAt = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
    return { id: `Qwen/${name}`, createdAt };
  };
  // 件数の上限（100件）まで埋まった一覧。60日前から159日前までに1件ずつ作られている
  const initialList = Array.from({ length: 100 }, (_, i) => (
    createRepository(`Qwen3-Model-${i}`, 60 + i)
  ));
  const huggingFace = { repositories: initialList };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => (
    Response.json(String(input).includes("author=Qwen&") ? huggingFace.repositories : [])
  ));
  // 呼ぶたびに、前回の一覧を覚えていない（Bot の起動直後の）情報源を作る
  const createSourceAfterStart = () => (
    createHuggingFaceSources().find(({ id }) => id === "hugging-face")!
  );
  return { huggingFace, initialList, createRepository, createSourceAfterStart };
}

test("an old repository that enters the list after a deletion is not notified", async (t) => {
  const { scan, sent } = createTracker(t);
  const qwen = mockQwenRepositories(t);
  const { huggingFace, initialList, createRepository } = qwen;
  const source = qwen.createSourceAfterStart();
  await scan([source]);

  // 1件消えて、101件目だった古いリポジトリが入る。最も古いものと同じ日時に作られたものも同じ扱い。
  // 次の確認では前回の一覧に載っているが、新着には変わらない
  const sameTime = { ...initialList.at(-1)!, id: "Qwen/Qwen2-Same-Time" };
  const carriedOver = [sameTime, createRepository("Qwen2-Old", 400)];
  huggingFace.repositories = [...initialList.slice(2), ...carriedOver];
  await scan([source]);
  await scan([source]);
  assert.equal(sent.length, 0);

  // 公開済みかどうかの照合用に、一覧には残る
  const models = await source.fetchModels(new AbortController().signal);
  assert.equal(models.length, 100);
  assert.deepEqual(
    models.slice(-2).map(({ modelId, isOldModel }) => [modelId, isOldModel]),
    [["Qwen2-Same-Time", true], ["Qwen2-Old", true]],
  );
});

test("a repository created 40 days before it becomes public is notified", async (t) => {
  const { hooks, scan, sent } = createTracker(t);
  const { huggingFace, initialList, createRepository, ...qwen } = mockQwenRepositories(t);
  const source = qwen.createSourceAfterStart();
  await scan([source]);

  // 送信に1回失敗しても、次の確認で新着として送り直す
  huggingFace.repositories = [createRepository("Qwen9-Max", 40), ...initialList.slice(0, 99)];
  hooks.beforeSend = () => {
    hooks.beforeSend = () => {};
    throw new Error("Service Unavailable");
  };
  await scan([source]);
  assert.equal(sent.length, 0);
  await scan([source]);
  await scan([source]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("Qwen9-Max"));
});

test("a leaked model created 40 days before it becomes public is a release", async (t) => {
  const { scan, sent } = createTracker(t);
  const { huggingFace, initialList, createRepository, ...qwen } = mockQwenRepositories(t);
  const source = qwen.createSourceAfterStart();
  const leak = createSource("leak", [trackedModel("qwen", "qwen8-max")], "leak");
  await scan([source, leak]);
  leak.models = [...leak.models, trackedModel("qwen", "qwen9-max")];
  await scan([source, leak]);

  huggingFace.repositories = [createRepository("Qwen9-Max", 40), ...initialList.slice(0, 99)];
  await scan([source, leak]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.text.includes("正式公開"));
  assert.equal(sent[1]!.replyTo, "message-1");
});

test("a short list hides nothing, so any repository that appears is new", async (t) => {
  const { scan, sent } = createTracker(t);
  const { huggingFace, initialList, createRepository, ...qwen } = mockQwenRepositories(t);
  huggingFace.repositories = initialList.slice(0, 3);
  const source = qwen.createSourceAfterStart();
  await scan([source]);

  huggingFace.repositories = [...initialList.slice(0, 3), createRepository("Qwen9-Max", 90)];
  await scan([source]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("Qwen9-Max"));
});

test("old repositories first seen after a restart are not notified by later scans", async (t) => {
  const { scan, sent } = createTracker(t);
  const { huggingFace, initialList, createRepository, ...qwen } = mockQwenRepositories(t);
  await scan([qwen.createSourceAfterStart()]);

  // Bot の停止中に、古いリポジトリの繰り上がりと、新しいモデルの公開があった
  huggingFace.repositories = [
    createRepository("Qwen9-Max", 1),
    ...initialList.slice(0, 98),
    createRepository("Qwen2-Old", 400),
  ];
  const source = qwen.createSourceAfterStart();
  await scan([source]);
  await scan([source]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("Qwen9-Max"));
  assert.ok(!sent[0]!.text.includes("Qwen2-Old"));
});

test("a larger list limit does not notify old repositories, but shows late releases", async (t) => {
  const { scan, sent } = createTracker(t);
  const { huggingFace, initialList, createRepository, ...qwen } = mockQwenRepositories(t);

  // 上限が50件だったときの記録がある状態で、再起動後に100件の一覧を読む
  huggingFace.repositories = initialList.slice(0, 50);
  await scan([qwen.createSourceAfterStart()]);
  huggingFace.repositories = initialList;
  const source = qwen.createSourceAfterStart();
  await scan([source]);
  await scan([source]);
  assert.equal(sent.length, 0);

  // 51件目より後ろの日時に作られた非公開のリポジトリが、公開されて一覧に入る
  huggingFace.repositories = [
    ...initialList.slice(0, 70),
    createRepository("Qwen9-Max", 129.5),
    ...initialList.slice(70, 99),
  ];
  await scan([source]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("Qwen9-Max"));
});

test("each scan has its own abort signal, and stop aborts the running one", async (t) => {
  const { ctx, warnings } = createTracker(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  // 確認ごとに渡された中断用の signal を記録する。1回目はすぐ失敗し、2回目は中断されるまで待つ
  const scanSignals = new Set<AbortSignal>();
  const combineSignals = AbortSignal.any.bind(AbortSignal);
  let isScanStart = false;
  t.mock.method(AbortSignal, "any", (signals: AbortSignal[]) => {
    if (isScanStart) {
      scanSignals.add(signals[0]!);
      isScanStart = false;
    }
    return combineSignals(signals);
  });
  let shouldWait = false;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    if (!shouldWait) {
      throw new Error("offline");
    }
    return new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    });
  });
  const watcher = startModelTrackerWatcher(ctx);

  // 1回目（起動の30秒後）が終わるまで待ってから、2回目（起動の60秒後）を始める
  isScanStart = true;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  shouldWait = true;
  isScanStart = true;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scanSignals.size, 2);

  const warningCount = warnings.length;
  await watcher.stop();
  assert.deepEqual([...scanSignals].map(({ aborted }) => aborted), [false, true]);
  assert.equal(warnings.length, warningCount);
});

test("unknown-vendor models already known under a vendor are recorded without notifying", async (t) => {
  const { scan, sent } = createTracker(t);
  const openRouter = createSource("openrouter", [trackedModel("tencent", "hy4")], "release");
  const zen = createSource("gateway-opencode-zen", [trackedModel("other", "existing")]);
  await scan([openRouter, zen]);

  // 同じ確認の中で tencent:hy5 と other:hy5 が同時に載っても、通知は tencent 側の1通だけ。
  // 匿名モデル（other:big-pickle）はそのまま通知される
  openRouter.models = [...openRouter.models, trackedModel("tencent", "hy5")];
  zen.models = [
    ...zen.models,
    trackedModel("other", "hy5"),
    trackedModel("other", "big-pickle"),
  ];
  await scan([openRouter, zen]);
  assert.equal(sent.length, 2);
  assert.ok(sent[0]!.text.includes("hy5"));
  assert.ok(sent[1]!.text.includes("big-pickle"));
  assert.ok(!sent[1]!.text.includes("hy5"));

  // 次の確認でも other:hy5 は記録済みなので再通知されない
  await scan([openRouter, zen]);
  assert.equal(sent.length, 2);
});

test("old LEAK models are marked released so they are not notified as releases later", async (t) => {
  const { scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("baidu", "Unlimited-OCR")], "release");
  const leak = createSource(
    "inference-repositories",
    [{ ...trackedModel("other", "unlimitedocr"), isOldModel: true }],
    "leak",
  );
  await scan([release, leak]);
  await scan([release, leak]);
  assert.equal(sent.length, 0);
});

test("LEAK baseline waits when a release source fails in the same scan", async (t) => {
  const { scan, sent } = createTracker(t);
  let shouldFailRelease = false;
  const release: ModelTrackerSource = {
    id: "release",
    label: "Release",
    badge: "公開",
    stage: "release",
    async fetchModels() {
      if (shouldFailRelease) {
        throw new Error("timeout");
      }
      return [trackedModel("stepfun", "Flint")];
    },
  };
  const leak = createSource("inference-repositories", [trackedModel("other", "flint")], "leak");

  // 先に公開側だけ初回記録する
  await scan([release]);
  // 次の回で公開側が失敗したときは、LEAK 側の初回記録を先送りする
  shouldFailRelease = true;
  await scan([release, leak]);
  // 復旧した回で LEAK が初回記録され、既存の公開モデルと照合されて印だけ付く
  shouldFailRelease = false;
  await scan([release, leak]);
  assert.equal(sent.length, 0);
});

test("a notified LEAK still gets a release reply even if marked isOldModel before release scan", async (t) => {
  const { scan, sent } = createTracker(t);
  const hf = createSource("hugging-face-world-labs", [trackedModel("upstage", "solar-8")], "release");
  const leak = createSource("inference-repositories", [trackedModel("other", "existing")], "leak");
  await scan([hf, leak]);

  // 1. LEAK として通知する
  leak.models = [...leak.models, trackedModel("other", "solaropen9")];
  await scan([leak], [hf, leak]);
  assert.equal(sent.length, 1);

  // 2. HF の確認より先に LEAK 側が回り、isOldModel が付いても公開済みの印は付けない
  leak.models = [
    trackedModel("other", "existing"),
    { ...trackedModel("other", "solaropen9"), isOldModel: true },
  ];
  await scan([leak], [hf, leak]);
  assert.equal(sent.length, 1);

  // 3. その後 HF に出たら、LEAK 投稿への「正式公開」の返信が届く
  hf.models = [...hf.models, trackedModel("upstage", "Solar-Open-9")];
  await scan([hf], [hf, leak]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.text.includes("正式公開"));
  assert.equal(sent[1]!.replyTo, "message-1");
});

test("suppressed other LEAK models are marked released and not re-notified on later release scans", async (t) => {
  const { scan, sent } = createTracker(t);
  const hf = createSource("hugging-face-world-labs", [trackedModel("upstage", "solar-open9")], "release");
  const quota = createSource("vertex-quota", [trackedModel("other", "existing")], "leak");
  await scan([hf, quota]);

  // 公開側と別の回に、既知モデルと同じ ID の other LEAK が載っても通知されず印が付く
  quota.models = [...quota.models, trackedModel("other", "solar-open9")];
  await scan([quota], [hf, quota]);
  assert.equal(sent.length, 0);

  // 後から公開側が確認されても「正式公開」と誤通知されない
  await scan([hf], [hf, quota]);
  assert.equal(sent.length, 0);
});

test("a markReleased failure on old LEAK models does not drop new LEAK models in the same scan", async (t) => {
  const { failOnce, scan, sent } = createTracker(t);
  const leak = createSource("inference-repositories", [trackedModel("other", "existing")], "leak");
  await scan([leak]);

  failOnce.add("markReleased");
  leak.models = [
    ...leak.models,
    { ...trackedModel("other", "oldmodel"), isOldModel: true },
    trackedModel("other", "brandnewleak"),
  ];
  await scan([leak]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("brandnewleak"));
});

test("an unbaselined broken release source does not block LEAK baselines", async (t) => {
  const { scan, sent } = createTracker(t);
  const brokenApi: ModelTrackerSource = {
    id: "broken-api",
    label: "Broken API",
    badge: "公式API",
    stage: "release",
    async fetchModels() {
      throw new Error("HTTP 401");
    },
  };
  const openRouter = createSource("openrouter", [trackedModel("openai", "gpt-5")], "release");
  const leak = createSource("vertex-quota", [trackedModel("google", "gemini-old")], "leak");

  // 最初から壊れている未記録の公開側があっても、LEAK の初回記録は進む
  await scan([brokenApi, openRouter, leak]);
  assert.equal(sent.length, 0);

  // 2回目の確認で新しく増えた LEAK がきちんと通知される
  leak.models = [...leak.models, trackedModel("google", "gemini-new")];
  await scan([brokenApi, openRouter, leak]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("gemini-new"));
});

test("baseline codenames from inference repositories are marked released and not matched as releases later", async (t) => {
  const { scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("allenai", "OLMo-2-7B")], "release");
  const repoSource = createSource(
    "inference-repositories",
    [trackedModel("other", "olmo3")],
    "leak",
  );
  await scan([release, repoSource]);
  assert.equal(sent.length, 0);

  // 初回に記録した olmo3 の後に派生版が公開されても、「正式公開」ではなく通常の新着として通知される
  release.models = [...release.models, trackedModel("allenai", "Olmo-3-7B-NewVariant")];
  await scan([release, repoSource]);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0]!.text.includes("正式公開"));
  assert.ok(sent[0]!.text.includes("Olmo-3-7B-NewVariant"));
});

test("baseline markReleased failure retries on the next scan so baseline codenames are marked", async (t) => {
  const { failOnce, scan, sent } = createTracker(t);
  const release = createSource("release", [trackedModel("allenai", "OLMo-2-7B")], "release");
  const repoSource = createSource(
    "inference-repositories",
    [trackedModel("other", "olmo3")],
    "leak",
  );

  // 初回記録の markReleased が1回失敗しても、初回完了にならず次の回で印付けをやり直す
  failOnce.add("markReleased");
  await scan([release, repoSource]);
  await scan([release, repoSource]);
  assert.equal(sent.length, 0);

  // その後で派生版が公開されても「正式公開」にならず通常の新着になる
  release.models = [...release.models, trackedModel("allenai", "Olmo-3-7B-NewVariant")];
  await scan([release, repoSource]);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0]!.text.includes("正式公開"));
});

test("PR version candidates already recorded under an official ID are not re-notified", async (t) => {
  const { scan, sent } = createTracker(t);
  const pkg = createSource("package-claude-code", [trackedModel("anthropic", "claude-opus-5.6")], "leak");
  const pr = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("anthropic", "claude-5.6-opus")], "leak");
  await scan([pkg, pr]);

  // 先にパッケージから正式 ID で LEAK 通知された後、同じモデルの PR 候補が届いても二重通知しない
  pkg.models = [...pkg.models, trackedModel("anthropic", "claude-fable-5.3")];
  await scan([pkg], [pkg, pr]);
  assert.equal(sent.length, 1);

  pr.models = [...pr.models, trackedModel("anthropic", "claude-5.3-fable")];
  await scan([pr], [pkg, pr]);
  assert.equal(sent.length, 1);
});

test("Decisions API で誤検知と判定された候補は通知せず、キャッシュ後は再判定しないが後日別の本物は通知する", async (t) => {
  const { ctx, sent } = createTracker(t);
  (ctx.config as { GEMINI_API_KEY?: string }).GEMINI_API_KEY = "test-gemini-key";

  let apiCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    apiCalls += 1;
    const body = JSON.parse(String(init?.body)) as { input: string };
    const isReal = body.input.includes("Add initial modeling code");
    return new Response(JSON.stringify({
      answers: {
        is_new_model_support: { noul: isReal ? 0.96 : 0.02 },
        is_real_model_mention: { noul: isReal ? 0.85 : 0.3 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const rejectedCache = createRejectedCandidateCache();
  const pr = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("mistral", "mistral-4-large")], "leak");
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);

  // 1回目: [Perf] PR は誤検知として除外され、通知されない
  const fpModel: TrackedModel = {
    ...trackedModel("mistral", "mistral-5-large"),
    url: "https://github.com/sgl-project/sglang/pull/61386",
    decisionContext: "[Perf] mistral_large_5: Shard Flash prefill",
  };
  pr.models = [...pr.models, fpModel];
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);
  assert.equal(sent.length, 0);
  assert.equal(apiCalls, 1);

  // 2回目: 同じ誤検知 PR が残っていてもキャッシュにより API を呼ばず通知もしない
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);
  assert.equal(sent.length, 0);
  assert.equal(apiCalls, 1);

  // 3回目: 後日、同じモデル ID で本物の追加 PR が来たら DB に残留していないため正常に通知される
  const realModel: TrackedModel = {
    ...trackedModel("mistral", "mistral-5-large"),
    url: "https://github.com/sgl-project/sglang/pull/70000",
    decisionContext: "Add initial modeling code for mistral_large_5",
  };
  pr.models = [trackedModel("mistral", "mistral-4-large"), realModel];
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);
  assert.equal(sent.length, 1);
  assert.equal(apiCalls, 2);
});

test("同一スキャンで構造化ソースにも出ている新着は Decisions API 審査を免除して即時通知する", async (t) => {
  const { ctx, sent } = createTracker(t);
  (ctx.config as { GEMINI_API_KEY?: string }).GEMINI_API_KEY = "test-gemini-key";

  let apiCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    apiCalls += 1;
    return new Response(JSON.stringify({
      answers: {
        is_real_model_mention: { noul: 0.1 },
        is_model_announcement_or_entry: { noul: 0.1 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const docs = createSource("docs-openai", [trackedModel("openai", "gpt-5")], "release");
  const openRouter = createSource("openrouter", [trackedModel("openai", "gpt-5")], "release");
  await scanModelTracker(ctx, new AbortController().signal, [docs, openRouter], [docs, openRouter]);

  docs.models = [
    ...docs.models,
    { ...trackedModel("openai", "gpt-6"), decisionContext: "Footnote mentioning gpt-6" },
  ];
  openRouter.models = [...openRouter.models, trackedModel("openai", "gpt-6")];
  await scanModelTracker(ctx, new AbortController().signal, [docs, openRouter], [docs, openRouter]);

  assert.equal(apiCalls, 0);
  assert.equal(sent.length, 1);
});

test("Decisions API 判定中に中断された場合は DB から新着候補をロールバックして次回の再通知を残す", async (t) => {
  const { ctx, sent } = createTracker(t);
  (ctx.config as { GEMINI_API_KEY?: string }).GEMINI_API_KEY = "test-gemini-key";

  const controller = new AbortController();
  let callCount = 0;
  t.mock.method(globalThis, "fetch", async () => {
    callCount += 1;
    if (callCount === 1) {
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    }
    return new Response(JSON.stringify({
      answers: {
        is_new_model_support: { noul: 0.95 },
        is_real_model_mention: { noul: 0.95 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const pr = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("deepseek", "deepseek-4")], "leak");
  const release = createSource("openrouter", [trackedModel("openai", "gpt-5")], "release");
  await scanModelTracker(ctx, new AbortController().signal, [release, pr], [release, pr]);

  // 以前から公開済みのモデル（isOldModel: true）と一致して alreadyReleased になる新規 LEAK（gpt-6）と、
  // 審査中に中断される候補（deepseek-5）が混在するスキャン
  release.models = [
    ...release.models,
    { ...trackedModel("openai", "gpt-6-mini"), isOldModel: true },
  ];
  pr.models = [
    ...pr.models,
    {
      ...trackedModel("openai", "gpt-6"),
      url: "https://github.com/vllm-project/vllm/pull/998",
      decisionContext: "Add GPT-6 model support",
    },
    {
      ...trackedModel("deepseek", "deepseek-5"),
      url: "https://github.com/vllm-project/vllm/pull/999",
      decisionContext: "Add DeepSeek-V5 model support",
    },
  ];
  await scanModelTracker(ctx, controller.signal, [release, pr], [release, pr]);
  assert.equal(sent.length, 0);

  // 次回スキャン（release ソースなし）でも gpt-6 は markReleased 済みで残っており、
  // 未送信だった deepseek-5 だけが新着通知される
  await scanModelTracker(ctx, new AbortController().signal, [pr], [release, pr]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("deepseek-5"));
  assert.ok(!sent[0]!.text.includes("gpt-6"));
});

test("通知先未設定のときも誤検知候補は Decisions API で除外され DB に残留しない", async (t) => {
  const { ctx, sent } = createTracker(t);
  (ctx.config as { GEMINI_API_KEY?: string }).GEMINI_API_KEY = "test-gemini-key";
  let isChannelConfigured = false;
  t.mock.method(PostgresModelTrackerRepository.prototype, "getSetting", async (guildId: string) => (
    isChannelConfigured ? { guildId, channelId: "channel", vendorRoles: new Map() } : null
  ));
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string };
    const isReal = body.input.includes("Add initial modeling code");
    return new Response(JSON.stringify({
      answers: {
        is_new_model_support: { noul: isReal ? 0.95 : 0.05 },
        is_real_model_mention: { noul: isReal ? 0.9 : 0.2 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const rejectedCache = createRejectedCandidateCache();
  const pr = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("mistral", "mistral-4-large")], "leak");
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);

  // 通知先未設定のまま誤検知が来る → 審査されて DB から消される
  pr.models = [
    trackedModel("mistral", "mistral-4-large"),
    {
      ...trackedModel("mistral", "mistral-5-large"),
      url: "https://github.com/sgl-project/sglang/pull/61386",
      decisionContext: "[Perf] mistral_large_5",
    },
  ];
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);
  assert.equal(sent.length, 0);

  // 後から通知先を設定し本物 PR が来たら、誤検知が DB に残留していないため正常に通知される
  isChannelConfigured = true;
  pr.models = [
    trackedModel("mistral", "mistral-4-large"),
    {
      ...trackedModel("mistral", "mistral-5-large"),
      url: "https://github.com/sgl-project/sglang/pull/70000",
      decisionContext: "Add initial modeling code for mistral_large_5",
    },
  ];
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);
  assert.equal(sent.length, 1);
});

test("同一スキャンで誤検知テキスト候補が本物の PR 候補や会社不明モデルを重複抑止で握りつぶさない", async (t) => {
  const { ctx, sent } = createTracker(t);
  (ctx.config as { GEMINI_API_KEY?: string }).GEMINI_API_KEY = "test-gemini-key";

  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string };
    const isReal = body.input.includes("Add GPT-7 model support");
    return new Response(JSON.stringify({
      answers: {
        is_new_model_support: { noul: isReal ? 0.96 : 0.05 },
        is_real_model_mention: { noul: isReal ? 0.92 : 0.05 },
        is_model_announcement_or_entry: { noul: 0.05 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const docs = createSource("docs-openai", [trackedModel("openai", "gpt-5")]);
  const gateway = createSource("gateway-zen", [trackedModel("other", "existing-1")]);
  const pr = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("openai", "gpt-5")], "leak");
  await scanModelTracker(ctx, new AbortController().signal, [docs, gateway, pr], [docs, gateway, pr]);

  // docs から誤検知の openai:gpt-7-eval と anthropic:foo-5 が出る一方、
  // 同じスキャンで pr から本物の openai:gpt-7、gateway から本物の other:foo-5 が出る
  docs.models = [
    ...docs.models,
    { ...trackedModel("openai", "gpt-7-eval"), decisionContext: "Benchmark gpt-7-eval note" },
    { ...trackedModel("anthropic", "foo-5"), decisionContext: "Footnote mentioning foo-5" },
  ];
  gateway.models = [...gateway.models, trackedModel("other", "foo-5")];
  pr.models = [
    ...pr.models,
    {
      ...trackedModel("openai", "gpt-7"),
      url: "https://github.com/vllm-project/vllm/pull/777",
      decisionContext: "Add GPT-7 model support",
    },
  ];
  await scanModelTracker(ctx, new AbortController().signal, [docs, gateway, pr], [docs, gateway, pr]);

  // 誤検知2件は弾かれ、本物の other:foo-5 と openai:gpt-7 の両方が通知される
  assert.equal(sent.length, 2);
  const allText = sent.map((item) => item.text).join("\n");
  assert.ok(allText.includes("foo-5"));
  assert.ok(allText.includes("gpt-7"));
  assert.ok(!allText.includes("gpt-7-eval"));
});

/**
 * ベースラインの保存と、hasBaseline・recordSourceModels・バッチ INSERT・markReleased の
 * DB 問い合わせを数える偽の DB。setFailure を呼んだ次の1回だけ、指定した操作が失敗する。
 */
type BaselineQueryKind =
  | "hasBaseline"
  | "recordSourceModels"
  | "recordBaselinedSourceModelsBatch";

function createBaselineScanPool(initialBaselines: readonly string[] = []) {
  const baselines = new Set(initialBaselines);
  const queryKinds: string[] = [];
  let failure: BaselineQueryKind | null = null;
  const pool = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT 1 FROM model_tracker_sources")) {
        queryKinds.push("hasBaseline");
        if (failure === "hasBaseline") {
          failure = null;
          throw new Error("hasBaseline failed");
        }
        const isBaselineDone = baselines.has(String(params[0]));
        return { rows: isBaselineDone ? [{}] : [], rowCount: isBaselineDone ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO model_tracker_models")) {
        const isBatch = normalized.includes("RETURNING model_key, source_id");
        const kind = isBatch ? "recordBaselinedSourceModelsBatch" : "recordSourceModels";
        queryKinds.push(kind);
        if (failure === kind) {
          failure = null;
          throw new Error(`${kind} failed`);
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("INSERT INTO model_tracker_sources")) {
        baselines.add(String(params[0]));
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT channel_id FROM model_tracker_settings")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith(
        "SELECT model_key, vendor, model_id, source_id FROM model_tracker_models",
      )) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("UPDATE model_tracker_models SET released_at")) {
        queryKinds.push("markReleased");
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`unexpected query: ${normalized}`);
    },
  };
  return {
    pool: pool as unknown as PgQueryable,
    baselines,
    setFailure: (value: BaselineQueryKind) => {
      failure = value;
    },
    countQueries: (kind: string) => queryKinds.filter((value) => value === kind).length,
  };
}

function createScanContext(mainPgPool: PgQueryable): ModelTrackerWatcherDeps {
  return {
    config: { GUILD_ID: "guild" },
    mainPgPool,
    client: { channels: { fetch: async () => null } },
    log: { info() {}, debug() {}, warn() {} },
  } as unknown as ModelTrackerWatcherDeps;
}

test("a baselined source checks model_tracker_sources only once across scans", async () => {
  const { pool, countQueries } = createBaselineScanPool(["source-a"]);
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const source = createSource("source-a", []);
  const scan = () => scanModelTracker(
    ctx,
    new AbortController().signal,
    [source],
    [source],
    undefined,
    repo,
  );

  await scan();
  await scan();
  await scan();

  assert.equal(countQueries("hasBaseline"), 1);
  assert.equal(countQueries("markReleased"), 0);
});

test("a source baselined by recordSourceModels skips hasBaseline on later scans", async () => {
  const { pool, baselines, countQueries } = createBaselineScanPool();
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const source = createSource("source-a", [trackedModel("xai", "grok-5")]);
  const scan = () => scanModelTracker(
    ctx,
    new AbortController().signal,
    [source],
    [source],
    undefined,
    repo,
  );

  await scan();
  assert.ok(baselines.has("source-a"));
  await scan();
  await scan();

  assert.equal(countQueries("hasBaseline"), 1);
  assert.equal(countQueries("markReleased"), 0);
});

test("a failed hasBaseline check is asked again on the next scan", async () => {
  const { pool, setFailure, countQueries } = createBaselineScanPool();
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const source = createSource("source-a", []);
  const scan = () => scanModelTracker(
    ctx,
    new AbortController().signal,
    [source],
    [source],
    undefined,
    repo,
  );

  setFailure("hasBaseline");
  await assert.rejects(scan(), /hasBaseline failed/);
  await scan();
  await scan();

  // 失敗した回の結果は覚えず、次の回で問い合わせ直す。成功後は問い合わせない
  assert.equal(countQueries("hasBaseline"), 2);
});

test("a failed baseline record is not cached and hasBaseline is checked next scan", async () => {
  const { pool, baselines, setFailure, countQueries } = createBaselineScanPool();
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const source = createSource("source-a", [trackedModel("xai", "grok-5")]);
  const scan = () => scanModelTracker(
    ctx,
    new AbortController().signal,
    [source],
    [source],
    undefined,
    repo,
  );

  setFailure("recordSourceModels");
  await scan();
  assert.equal(baselines.has("source-a"), false);
  await scan();
  assert.ok(baselines.has("source-a"));
  await scan();

  // 記録に失敗した回はキャッシュせず、次の回で問い合わせ直す
  assert.equal(countQueries("hasBaseline"), 2);
  assert.equal(countQueries("markReleased"), 0);
});

test("multiple baselined sources are recorded with one batch INSERT", async () => {
  const { pool, countQueries } = createBaselineScanPool(["source-a", "source-b"]);
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const first = createSource("source-a", [trackedModel("xai", "grok-5")]);
  const second = createSource("source-b", [trackedModel("meta", "muse-2")]);
  await scanModelTracker(
    ctx,
    new AbortController().signal,
    [first, second],
    [first, second],
    undefined,
    repo,
  );

  assert.equal(countQueries("recordBaselinedSourceModelsBatch"), 1);
  assert.equal(countQueries("recordSourceModels"), 0);
});

test("a source without a baseline keeps using the sequential record path", async () => {
  const { pool, countQueries } = createBaselineScanPool(["source-a"]);
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const first = createSource("source-a", [trackedModel("xai", "grok-5")]);
  const second = createSource("source-b", [trackedModel("meta", "muse-2")]);
  await scanModelTracker(
    ctx,
    new AbortController().signal,
    [first, second],
    [first, second],
    undefined,
    repo,
  );

  assert.equal(countQueries("recordBaselinedSourceModelsBatch"), 0);
  assert.equal(countQueries("recordSourceModels"), 2);
});

test("a failed batch INSERT falls back to sequential records for every source", async () => {
  const { pool, countQueries, setFailure } = createBaselineScanPool(["source-a", "source-b"]);
  const repo = new PostgresModelTrackerRepository(pool);
  const ctx = createScanContext(pool);
  const first = createSource("source-a", [trackedModel("xai", "grok-5")]);
  const second = createSource("source-b", [trackedModel("meta", "muse-2")]);
  setFailure("recordBaselinedSourceModelsBatch");
  await scanModelTracker(
    ctx,
    new AbortController().signal,
    [first, second],
    [first, second],
    undefined,
    repo,
  );

  assert.equal(countQueries("recordBaselinedSourceModelsBatch"), 1);
  assert.equal(countQueries("recordSourceModels"), 2);
});

test("sources in the same scan reuse models fetched through the shared scan cache", async (t) => {
  const { scan } = createTracker(t);
  let releaseFetchCount = 0;
  const release = shareSourceModels({
    id: "shared-release",
    label: "Shared release",
    badge: "test",
    stage: "release",
    async fetchModels() {
      releaseFetchCount += 1;
      return [trackedModel("openai", "gpt-6")];
    },
  });
  let fallbackCalled = false;
  let sharedModelKeys: string[] = [];
  const reader: ModelTrackerSource = {
    id: "shared-reader",
    label: "Shared reader",
    badge: "test",
    stage: "leak",
    async fetchModels(_signal, _isBaselineDone, sharedModels) {
      const models = await sharedModels?.get("shared-release", async () => {
        fallbackCalled = true;
        return [];
      });
      sharedModelKeys = (models ?? []).map(({ key }) => key);
      return [];
    },
  };

  await scan([release, reader]);

  assert.equal(releaseFetchCount, 1);
  assert.equal(fallbackCalled, false);
  assert.deepEqual(sharedModelKeys, ["openai:gpt-6"]);
});

test("when the second notification fails, only the unsent model is retried on the next scan", async (t) => {
  const { hooks, recordedSources, scan, sent } = createTracker(t);
  const first = createSource("first", [trackedModel("xai", "grok-5")]);
  const second = createSource("second", [trackedModel("meta", "muse-1")]);
  await scan([first, second]);

  // 1通目（grok-6）は送信成功し、2通目（muse-2）の送信だけ失敗する
  first.models = [...first.models, trackedModel("xai", "grok-6")];
  second.models = [...second.models, trackedModel("meta", "muse-2")];
  let sendAttempt = 0;
  hooks.beforeSend = () => {
    sendAttempt += 1;
    if (sendAttempt === 2) {
      throw new Error("Service Unavailable");
    }
  };
  await scan([first, second]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("grok-6"));
  assert.ok(recordedSources.has("xai:grok-6"));
  assert.equal(recordedSources.has("meta:muse-2"), false);

  // 次回スキャンでは未送信だった muse-2 だけが送られ、grok-6 は再通知されない
  hooks.beforeSend = () => {};
  await scan([first, second]);
  await scan([first, second]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.text.includes("muse-2"));
  assert.equal(sent.filter(({ text }) => text.includes("grok-6")).length, 1);
});

test("duplicate models stay recorded when sending another new model fails in the same scan", async (t) => {
  const { hooks, recordedSources, releasedKeys, scan, sent } = createTracker(t);
  const openRouter = createSource("openrouter", [trackedModel("tencent", "hy4")], "release");
  const zen = createSource("gateway-opencode-zen", [trackedModel("other", "existing")], "leak");
  const other = createSource("other-source", [trackedModel("xai", "grok-5")]);
  await scan([openRouter, zen, other]);

  // other:hy4 は既知モデルと重複して抑止・印付けされ、xai:grok-6 は送信に失敗する
  zen.models = [...zen.models, trackedModel("other", "hy4")];
  other.models = [...other.models, trackedModel("xai", "grok-6")];
  hooks.beforeSend = () => {
    hooks.beforeSend = () => {};
    throw new Error("Service Unavailable");
  };
  await scan([openRouter, zen, other]);
  assert.equal(sent.length, 0);
  assert.ok(recordedSources.has("other:hy4"));
  assert.ok(releasedKeys.has("other:hy4"));
  assert.equal(recordedSources.has("xai:grok-6"), false);

  // 次回スキャンでは送信に失敗した grok-6 だけが通知される
  await scan([openRouter, zen, other]);
  await scan([openRouter, zen, other]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("grok-6"));
  assert.ok(!sent[0]!.text.includes("hy4"));
});

test("models rejected by Decisions API are removed before a later duplicate check fails", async (t) => {
  const { ctx, failOnce, recordedSources, sent } = createTracker(t);
  (ctx.config as { GEMINI_API_KEY?: string }).GEMINI_API_KEY = "test-gemini-key";

  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string };
    const isReal = body.input.includes("Add initial modeling code");
    return new Response(JSON.stringify({
      answers: {
        is_new_model_support: { noul: isReal ? 0.96 : 0.02 },
        is_real_model_mention: { noul: isReal ? 0.9 : 0.1 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const rejectedCache = createRejectedCandidateCache();
  const pr = createSource(INFERENCE_CODE_SOURCE_ID, [trackedModel("mistral", "mistral-4-large")], "leak");
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);

  const forgottenBatches: string[][] = [];
  const originalForgetModels = PostgresModelTrackerRepository.prototype.forgetModels;
  t.mock.method(
    PostgresModelTrackerRepository.prototype,
    "forgetModels",
    async function (this: PostgresModelTrackerRepository, keys: readonly string[]) {
      forgottenBatches.push([...keys]);
      return originalForgetModels.call(this, keys);
    },
  );

  // 審査で誤検知1件を除外した直後、重複判定で失敗する
  pr.models = [
    ...pr.models,
    {
      ...trackedModel("mistral", "mistral-5-fp"),
      url: "https://github.com/sgl-project/sglang/pull/61386",
      decisionContext: "[Perf] mistral_5_fp: Shard Flash prefill",
    },
    {
      ...trackedModel("mistral", "mistral-5-real"),
      url: "https://github.com/sgl-project/sglang/pull/70000",
      decisionContext: "Add initial modeling code for mistral_5_real",
    },
  ];
  failOnce.add("findOtherKeysKnownByVendor");
  await assert.rejects(
    scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache),
    /findOtherKeysKnownByVendor failed/,
  );

  // 1回目は誤検知だけ、失敗時のロールバックは本物だけが forgetModels に渡される
  assert.deepEqual(forgottenBatches, [["mistral:mistral-5-fp"], ["mistral:mistral-5-real"]]);
  assert.equal(recordedSources.has("mistral:mistral-5-fp"), false);
  assert.equal(recordedSources.has("mistral:mistral-5-real"), false);

  // 次回スキャンでは本物だけが通知される
  await scanModelTracker(ctx, new AbortController().signal, [pr], [pr], rejectedCache);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes("mistral-5-real"));
  assert.ok(!sent[0]!.text.includes("mistral-5-fp"));
});
