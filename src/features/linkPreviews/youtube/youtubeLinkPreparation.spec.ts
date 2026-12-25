import assert from "node:assert/strict";
import test from "node:test";
import { ComponentType } from "discord.js";
import {
  sendInitialYouTubeDrafts,
  trackSettlement,
  updateDraftWithEarlyVideo,
  type PreparedYouTubeExpansionItem,
  type YouTubeDraft,
} from "./youtubeLinkPreparation.js";

test("trackSettlement reports false while pending and true once settled", async () => {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  const tracked = trackSettlement(promise);
  assert.equal(tracked.isSettled(), false);
  resolve("done");
  assert.equal(await tracked.promise, "done");
  assert.equal(tracked.isSettled(), true);
});

test("updateDraftWithEarlyVideo updates draft only when translation is still pending and media is vps", async () => {
  const calls: Array<{ key: string; payload: unknown }> = [];
  const replyInitial = async (_message: unknown, key: string, payload: unknown): Promise<boolean> => {
    calls.push({ key, payload });
    return true;
  };
  const draftPayload = {
    components: [{ type: ComponentType.Container, components: [] }],
  };

  // 翻訳未完了かつ VPS 動画あり -> 下書きを動画付きで更新する
  await updateDraftWithEarlyVideo(
    replyInitial as never,
    {} as never,
    "youtube:0",
    draftPayload,
    { mediaMode: "vps", mediaUrl: "https://media.example/adhd/vid.mp4", lastError: null },
    () => false,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.key, "youtube:0");
  assert.ok(JSON.stringify(calls[0]!.payload).includes("https://media.example/adhd/vid.mp4"));

  // 翻訳完了済み -> 何もしない
  await updateDraftWithEarlyVideo(
    replyInitial as never,
    {} as never,
    "youtube:0",
    draftPayload,
    { mediaMode: "vps", mediaUrl: "https://media.example/adhd/vid.mp4", lastError: null },
    () => true,
  );
  assert.equal(calls.length, 1);

  // VPS 以外（google / none） -> 何もしない
  await updateDraftWithEarlyVideo(
    replyInitial as never,
    {} as never,
    "youtube:0",
    draftPayload,
    { mediaMode: "google", mediaUrl: "https://rr.googlevideo.com/v.mp4", lastError: null },
    () => false,
  );
  assert.equal(calls.length, 1);
});

test("sendInitialYouTubeDrafts sends the first draft early and keeps order", async () => {
  const draft = (text: string): YouTubeDraft => ({
    payload: { content: text, components: [] },
    steamLinks: [text],
  });
  const items: PreparedYouTubeExpansionItem[] = ["first", "second"].map((id) => ({
    target: {
      kind: "video" as const,
      id,
      canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
      originalUrl: `https://youtu.be/${id}`,
    },
    nativeEmbed: null,
  }));
  const loaders: Array<(value: YouTubeDraft) => void> = [];
  const loading = items.map(() => new Promise<YouTubeDraft>((resolve) => {
    loaders.push(resolve);
  }));
  const sent: string[] = [];
  const steamLinks: string[][] = [];
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  };
  const run = sendInitialYouTubeDrafts(
    {} as never,
    items,
    (item) => loading[item.target.id === "first" ? 0 : 1]!,
    async (_message, key) => {
      sent.push(key);
      return true;
    },
    (links) => {
      steamLinks.push(links);
    },
  );

  // 2件目が未完了でも、1件目の下書きを先に送る
  loaders[0]!(draft("first"));
  await flush();
  assert.deepEqual(sent, ["youtube:0"]);

  // 2件目が届いたら、先頭からの順番で送る
  loaders[1]!(draft("second"));
  await run;
  assert.deepEqual(sent, ["youtube:0", "youtube:1"]);
  assert.deepEqual(steamLinks, [["first", "second"]]);
});
