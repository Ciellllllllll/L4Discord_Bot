import { githubSdkSource } from "./githubSdkSource.js";
import { createGoogleQuotaSources, type GoogleQuotaSourceConfig } from "./googleQuotaSources.js";
import { huggingFaceSource } from "./huggingFaceSource.js";
import {
  createInferenceCodeSource,
  type InferenceCodeSourceConfig,
} from "./inferenceCodeSource.js";
import { liteLlmSource } from "./liteLlmSource.js";
import { liveBenchSource } from "./liveBenchSource.js";
import { modelsDevSource } from "./modelsDevSource.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { officialDocsSources } from "./officialDocsSources.js";
import { openRouterSource } from "./openRouterSource.js";
import { createVendorApiSources, type VendorApiSourceConfig } from "./vendorApiSources.js";

/**
 * 追跡に使う情報源の一覧。上から順に処理するため、同じモデルが同時に見つかったときは上の情報源の名前で通知する。
 * 公式の情報源を先に、まとめサイト・データベースを後に並べる。
 * 発表前のモデルが載る情報源は最後に置く。ほかに載っていないモデルだけが LEAK として通知される。
 * 新しい情報源は、ModelTrackerSource を返すファイルを作り、ここに1行足す。
 */
export function createModelTrackerSources(
  config: VendorApiSourceConfig & GoogleQuotaSourceConfig & InferenceCodeSourceConfig,
): ModelTrackerSource[] {
  return [
    ...createVendorApiSources(config),
    githubSdkSource,
    ...officialDocsSources,
    huggingFaceSource,
    openRouterSource,
    liteLlmSource,
    modelsDevSource,
    liveBenchSource,
    ...createGoogleQuotaSources(config),
    createInferenceCodeSource(config),
  ];
}
