import { fetchSourceText, SourceHttpError } from "./fetchSourceJson.js";
import { extractQuotedModelIds } from "./modelIdText.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { guessVendorId } from "./modelTrackerVendors.js";
import { toTrackedModels } from "./trackedModelList.js";

// ログインしていない人にも配られる、ChatGPT のトップページと JavaScript。
// 機能の切り替え設定に、公開前のモデル名が入ることがある。
const PAGE_URL = "https://chatgpt.com/";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// 相手のサイトと Bot の通信量を抑えるため、読む JavaScript は先頭の数個だけにする（全部で約40個、27MB）。
const MAX_SCRIPTS = 8;

/** ページが読み込む JavaScript のうち、先頭の数個の URL を返す。ファイルの一覧表は読まない。 */
export function findChatGptScriptUrls(html: string): string[] {
  const paths = [...html.matchAll(/(?:src|href)="(\/cdn\/assets\/[^"]+\.js)"/g)]
    .map((match) => match[1]!)
    .filter((path) => !/\/(manifest|router-entry)-/.test(path));
  return [...new Set(paths)].slice(0, MAX_SCRIPTS).map((path) => new URL(path, PAGE_URL).href);
}

/**
 * ページか JavaScript の文章から、OpenAI のモデル ID を取り出す。
 * "-wm" や ChatGPT 内部の提供モード名（"-instant"、"-thinking"）は同じモデルなので外す。
 * 切り出した文字列は元の文章をメモリに残し続けるため、複製して切り離してから返す。
 */
export function extractOpenAiModelIds(text: string): string[] {
  const modelIds = extractQuotedModelIds(text)
    .filter((modelId) => guessVendorId(modelId) === "openai")
    .map((modelId) => modelId.replace(/-wm$/, "").replace(/-(?:instant|thinking)$/, ""));
  return structuredClone(modelIds);
}

/** トップページから、モデル ID と、次に読む JavaScript の URL を取り出す。HTML 全文は返さずに手放す。 */
async function fetchChatGptPage(
  signal: AbortSignal,
): Promise<{ modelIds: string[]; scriptUrls: string[] }> {
  const html = await fetchSourceText(PAGE_URL, { maxResponseBytes: MAX_RESPONSE_BYTES }, signal);
  return { modelIds: extractOpenAiModelIds(html), scriptUrls: findChatGptScriptUrls(html) };
}

/**
 * JavaScript を1つ読み、モデル ID を取り出す。ファイルが無ければ（404）null を返す。
 * サイトの更新直後は古いファイルが 404 になるため、それだけは null にして、飛ばすかどうかを呼び出し側で決める。
 * ほかの失敗（503、大きすぎる応答、時間切れなど）は、欠けた一覧を正常として扱わないよう、エラーのままにする。
 */
async function fetchScriptModelIds(url: string, signal: AbortSignal): Promise<string[] | null> {
  try {
    const options = { maxResponseBytes: MAX_RESPONSE_BYTES };
    return extractOpenAiModelIds(await fetchSourceText(url, options, signal));
  } catch (error) {
    if (error instanceof SourceHttpError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/** ChatGPT の公開ページと JavaScript からモデルを探す情報源を作る。 */
export function createChatGptWebSource(): ModelTrackerSource {
  return {
    id: "chatgpt-web",
    label: "ChatGPT の公開ページ",
    badge: "LEAK",
    stage: "leak",
    isInfrequent: true,
    async fetchModels(signal, isBaselineDone = false) {
      // 全文を同時にメモリへ置かないよう、1ファイルずつ読み、モデル ID だけを残す
      const { modelIds, scriptUrls } = await fetchChatGptPage(signal);
      let missingScriptCount = 0;
      for (const url of scriptUrls) {
        const scriptModelIds = await fetchScriptModelIds(url, signal);
        if (scriptModelIds) {
          modelIds.push(...scriptModelIds);
        } else {
          missingScriptCount += 1;
        }
      }
      // JavaScript が1件も見つからない、またはすべて 404 のときは、欠けた一覧を返さず失敗にする
      if (missingScriptCount === scriptUrls.length) {
        throw new Error("ChatGPT Web scripts are all missing");
      }
      // 欠けた一覧を初回の記録にすると、次の確認で既存のモデルが新着として通知されてしまう
      if (!isBaselineDone && missingScriptCount > 0) {
        throw new Error("ChatGPT Web scripts are partly missing before the first complete check");
      }

      return toTrackedModels(
        "ChatGPT Web",
        modelIds.map((modelId) => ({ vendor: "openai", modelId, name: null, url: PAGE_URL })),
      );
    },
  };
}
