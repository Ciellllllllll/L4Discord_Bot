import type { FeatureModule } from "../core/featureModule.js";
import type { BotContextDeps } from "./context.js";

// 機能モジュールの登録一覧（正本）。機能を移行するときは、この一覧へ1行ずつ追加する。
export const FEATURE_MODULES: readonly FeatureModule<BotContextDeps>[] = [];
