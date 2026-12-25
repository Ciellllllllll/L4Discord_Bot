import { arxivSource } from "./arxivSource.js";
import { azurePriceSource } from "./azurePriceSource.js";
import { createBedrockPriceSource } from "./bedrockPriceSource.js";
import { benchmarkSources } from "./benchmarkSources.js";
import { createChatGptWebSource } from "./chatGptWebSource.js";
import { falSource } from "./falSource.js";
import { githubSdkSource } from "./githubSdkSource.js";
import { createGoogleQuotaSources, type GoogleQuotaSourceConfig } from "./googleQuotaSources.js";
import { createHuggingFaceSources, type HuggingFaceSourceLog } from "./huggingFaceSource.js";
import {
  createInferenceCodeSource,
  type InferenceCodeSourceConfig,
} from "./inferenceCodeSource.js";
import { createInferenceRepositorySource } from "./inferenceRepositorySource.js";
import { liteLlmSource } from "./liteLlmSource.js";
import { liveBenchSource } from "./liveBenchSource.js";
import { modelDefinitionSources } from "./modelDefinitionSources.js";
import { modelGatewaySources } from "./modelGatewaySources.js";
import { createModelProbeSources } from "./modelProbeSources.js";
import { modelsDevSource } from "./modelsDevSource.js";
import type { ModelTrackerSource } from "./modelTrackerTypes.js";
import { officialDocsSources } from "./officialDocsSources.js";
import { openRouterSource } from "./openRouterSource.js";
import { createPackageSources } from "./packageSources.js";
import { shareSourceModels } from "./sharedSourceModels.js";
import { sitemapSources } from "./sitemapSources.js";
import { statusPageSources } from "./statusPageSources.js";
import { createVendorApiSources, type VendorApiSourceConfig } from "./vendorApiSources.js";

/**
 * 追跡に使う情報源の一覧。上から順に処理するため、同じモデルが同時に見つかったときは上の情報源の名前で通知する。
 * 公式の情報源を先に、まとめサイト・データベースを後に並べる。
 * 発表前のモデルが載る情報源は最後に置く。ほかに載っていないモデルだけが LEAK として通知される。
 * 新しい情報源は、ModelTrackerSource を返すファイルを作り、ここに1行足す。
 */
export function createModelTrackerSources(
  config: VendorApiSourceConfig & GoogleQuotaSourceConfig & InferenceCodeSourceConfig,
  log?: HuggingFaceSourceLog,
): ModelTrackerSource[] {
  // 同じ確認の中で、公開済みの一覧など同じ情報源の取得結果をほかの情報源から再利用できるようにする
  return [
    ...createVendorApiSources(config),
    githubSdkSource,
    ...officialDocsSources,
    ...sitemapSources,
    ...statusPageSources,
    ...createHuggingFaceSources(log),
    openRouterSource,
    liteLlmSource,
    modelsDevSource,
    ...modelGatewaySources,
    falSource,
    ...modelDefinitionSources,
    liveBenchSource,
    ...benchmarkSources,
    arxivSource,
    ...createModelProbeSources(config),
    ...createPackageSources(),
    createChatGptWebSource(),
    azurePriceSource,
    createBedrockPriceSource(),
    ...createGoogleQuotaSources(config),
    createInferenceCodeSource(config),
    createInferenceRepositorySource(config),
  ].map(shareSourceModels);
}
