import type { Message } from "discord.js";
import type { CoreDeps } from "../../../core/deps.js";
import type { AiProviderRouter } from "../../ai/aiProviderRouter.js";
import type { ExpansionReply } from "./linkExpansionTracker.js";
import type { ExpansionInitialReply } from "./stagedPreview.js";

// リンクプレビュー: サイトごとの処理を、同じ手順で扱うための型。

// リンクプレビュー処理が使う依存。aiRouter は翻訳に使う。
export type LinkPreviewHandlerDeps =
  & Pick<CoreDeps, "config" | "db" | "log" | "client" | "mainPgPool">
  & { aiRouter: AiProviderRouter };

// カードの送り先。どのサイトも共通で使う。
export type LinkPreviewReplyDeps = {
  replyExpansion: ExpansionReply;
  /** 完成前のカードを先に出す。無ければ完成形だけを送る */
  replyInitial?: ExpansionInitialReply;
  /** カードを送らない一時的な失敗を、追跡中の投稿の再試行対象として記録する */
  deferExpansion: (message: Message, key: string) => Promise<void>;
};

// 1件の投稿を展開する間、サイトどうしで受け渡す情報。
export type LinkPreviewRun = {
  /** 公式 Embed の代わりのカードを出してよいか */
  showCards: boolean;
  /** X と YouTube の展開結果に含まれていた Steam リンク。後で展開する Steam に渡す */
  nestedSteamLinks: string[];
  /** 完了を待たずに進める展開 */
  backgroundTasks: Promise<void>[];
  /** 先出ししたカードを完成形へ差し替える処理。onMessage の終わりに待つ */
  finalTasks: Promise<void>[];
  recheckLateEmbeds(): Promise<void>;
};

// 1件の投稿に対する、1サイト分の展開。
export type LinkPreviewSession = {
  hasTargets: boolean;
  /** 公式 Embed を抑制する前に、ほかのサイトより先に済ませる準備 */
  prepare?(): Promise<void>;
  /** 公式 Embed を抑制する前に、ほかのサイトと同時に進めるカードの生成 */
  build?(): Promise<void>;
  /** 公式 Embed を抑制する理由になるか。build の後に呼ぶ */
  shouldSuppress(): boolean;
  /** カードを送る。送り終えた後に遅れて付く Embed の確認が必要なら true を返す */
  expand(run: LinkPreviewRun): Promise<boolean>;
};

// 展開できるサイト。
export type LinkPreviewSite = {
  hasLinks(message: Message): boolean;
  open(message: Message): LinkPreviewSession;
};
