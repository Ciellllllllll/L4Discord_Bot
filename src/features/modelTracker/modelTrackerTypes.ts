// AI モデル追跡の、情報源と見つかったモデルの型。

// 情報源から見えたモデル1件。key は、情報源をまたいで同じモデルを見分けるための値。
export type TrackedModel = {
  key: string;
  vendor: string;
  modelId: string;
  name: string | null;
  url: string | null;
  // 今公開されたのではなく、以前から公開されていたモデルか。見分けられる情報源だけが入れる
  // （Hugging Face と、公開済みの一覧と照合する推論ソフトのファイル名）。
  isOldModel?: boolean;
  // テキスト抽出系の情報源が添える、誤検知判定用の元文脈（PR 題名、論文題名、前後行など）。
  decisionContext?: string;
};

// 1回の確認の中で、同じ ID の情報源の取得結果を1回だけ取得して共有するキャッシュ。
export type SharedSourceModels = {
  get(sourceId: string, fetch: () => Promise<TrackedModel[]>): Promise<TrackedModel[]>;
};

// モデル一覧を取得できる情報源。新しい情報源は、この形のオブジェクトを1つ作って一覧に足す。
export type ModelTrackerSource = {
  id: string;
  label: string;
  // 通知カードに出す情報源の種類（「公式API」「集約データ」など）。どれだけ確かな情報かの目安になる。
  badge: string;
  // leak: 発表前のモデルが載る情報源。release: 載ったら公開済みとみなせる情報源。
  // leak で見つけたモデルが release に載ると、正式公開として知らせる。
  stage?: "leak" | "release";
  // 応答が大きい、または相手のサイトに負荷をかけたくない情報源。確認の間隔を長くする。
  isInfrequent?: boolean;
  fetchModels(
    signal: AbortSignal,
    isBaselineDone?: boolean,
    sharedModels?: SharedSourceModels,
  ): Promise<TrackedModel[]>;
};
