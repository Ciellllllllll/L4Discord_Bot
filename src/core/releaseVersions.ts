export const BOT_SEMVER = "2.0.28";

// 常設パネル（panel_kind）ごとの UI 論理バージョン。
// DB に保存された値と一致し、かつメッセージが生きていれば再送信・編集しない。
// レイアウト変更時はここだけ上げると次回起動で編集反映される。

export const PERMANENT_UI_VERSION: Record<string, string> = {
  vc_creator: "1.2.0",
  reaction_role_admin: "1.2.1",
  message_log_panel: "1.2.1",
  user_contact_panel: "1.2.0",
  ai_query_history_admin: "1.2.1",
  reminder_hub: "1.2.2",
  automod_panel: "1.2.2",
};

export function getPermanentUiVersion(panelKind: string): string {
  return PERMANENT_UI_VERSION[panelKind] ?? "1.0.0";
}

// 起動ログ・スラッシュ同期ログ用（DB/JSON ではなくコード由来の版情報）

export function getReleaseBundleForLog(): {
  botSemver: string;
  permanentUiVersion: Record<string, string>;
} {
  return {
    botSemver: BOT_SEMVER,
    permanentUiVersion: { ...PERMANENT_UI_VERSION },
  };
}
