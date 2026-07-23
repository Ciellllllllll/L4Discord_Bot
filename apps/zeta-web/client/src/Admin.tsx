import { useEffect, useState } from "react";

interface DashboardCounts {
  pendingUploads: number;
  openReports: number;
  suspendedUsers: number;
  activeSessions: number;
}

interface AdminUser {
  discordUserId: string;
  displayName: string;
  suspendedAt: string | null;
}

interface AdminCharacter {
  id: string;
  name: string;
  status: string;
}

interface AdminReport {
  id: string;
  status: string;
  reason: string;
  characterId?: string | null;
  characterOwnerDiscordUserId?: string | null;
}

interface AdminAudit {
  id: string;
  action: string;
  reason: string | null;
}

interface AdminRoom {
  id: string;
  title: string;
  ownerDiscordUserId: string;
}

interface PendingUpload {
  id: string;
  originalFilename: string;
}

interface Conversation {
  room: { id: string; title: string };
  messages: Array<{ id: string; role: string; content: string }>;
}

export interface OwnerDashboardProps {
  dashboard: DashboardCounts;
  users: AdminUser[];
  characters: AdminCharacter[];
  reports: AdminReport[];
  auditLogs: AdminAudit[];
  rooms: AdminRoom[];
  pendingUploads: PendingUpload[];
  conversation?: Conversation | null;
  onOpenConversation?: (roomId: string, reason: string) => Promise<void> | void;
  onSuspend?: (userId: string, suspended: boolean, reason: string) => Promise<void> | void;
  onCharacterAction?: (id: string, action: "suspend" | "unpublish" | "delete", reason: string) => Promise<void> | void;
  onReport?: (
    id: string,
    status: "resolved" | "dismissed",
    reason: string,
    moderationAction?: { type: "suspend_character" | "suspend_user" },
  ) => Promise<void> | void;
  onReviewUpload?: (id: string, action: "approve" | "reject" | "delete", reason: string) => Promise<void> | void;
}

function ReasonAction(props: {
  label: string;
  reasonLabel: string;
  onAction?: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <div className="admin-reason-action">
      <label>
        {props.reasonLabel}
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </label>
      <button type="button" onClick={() => reason.trim() && props.onAction?.(reason.trim())}>
        {props.label}
      </button>
    </div>
  );
}

function ReportActions(props: {
  characterId?: string | null;
  characterOwnerDiscordUserId?: string | null;
  onAction?: (
    status: "resolved" | "dismissed",
    reason: string,
    moderationAction?: { type: "suspend_character" | "suspend_user" },
  ) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <div className="admin-reason-action">
      <label>
        解決理由
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </label>
      <div className="admin-button-row">
        <button type="button" onClick={() => reason.trim() && props.onAction?.("resolved", reason.trim())}>解決</button>
        <button type="button" onClick={() => reason.trim() && props.onAction?.("dismissed", reason.trim())}>却下</button>
        {props.characterId && (
          <button
            type="button"
            onClick={() => reason.trim() && props.onAction?.(
              "resolved",
              reason.trim(),
              { type: "suspend_character" },
            )}
          >
            キャラ停止＋解決
          </button>
        )}
        {props.characterOwnerDiscordUserId && (
          <button
            type="button"
            onClick={() => reason.trim() && props.onAction?.(
              "resolved",
              reason.trim(),
              { type: "suspend_user" },
            )}
          >
            所有者停止＋解決
          </button>
        )}
      </div>
    </div>
  );
}

function CharacterActions(props: {
  onAction?: (action: "suspend" | "unpublish" | "delete", reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [action, setAction] = useState<"suspend" | "unpublish" | "delete">("suspend");
  return (
    <div className="admin-reason-action">
      <label>
        操作理由
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </label>
      <select aria-label="キャラクター操作" value={action} onChange={(event) => setAction(event.target.value as typeof action)}>
        <option value="suspend">公開停止</option>
        <option value="unpublish">非公開化</option>
        <option value="delete">削除</option>
      </select>
      <button type="button" onClick={() => reason.trim() && props.onAction?.(action, reason.trim())}>実行</button>
    </div>
  );
}

function UploadActions(props: {
  onAction?: (action: "approve" | "reject" | "delete", reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <div className="admin-reason-action">
      <label>
        審査理由
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </label>
      <div className="admin-button-row">
        {(["approve", "reject", "delete"] as const).map((action) => (
          <button key={action} type="button" onClick={() => reason.trim() && props.onAction?.(action, reason.trim())}>
            {action === "approve" ? "承認" : action === "reject" ? "却下" : "削除"}
          </button>
        ))}
      </div>
    </div>
  );
}

export function OwnerDashboard(props: OwnerDashboardProps) {
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const runAction = (action: (() => Promise<void> | void) | undefined) => {
    if (!action || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    let result: Promise<void> | void;
    try {
      result = action();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "管理操作に失敗しました");
      setActionBusy(false);
      return;
    }
    void Promise.resolve(result)
      .catch((caught) => {
        setActionError(caught instanceof Error ? caught.message : "管理操作に失敗しました");
      })
      .finally(() => setActionBusy(false));
  };
  return (
    <main className="workspace-shell admin-shell" aria-busy={actionBusy}>
      <header className="workspace-header">
        <a className="brand-mark" href="/app"><span>Z</span>Zeta Web</a>
        <nav className="workspace-nav" aria-label="管理ナビゲーション">
          <a href="#reports">通報</a>
          <a href="#users">ユーザー</a>
          <a href="#characters">キャラクター</a>
          <a href="#conversations">会話監査</a>
          <a href="#audit">監査ログ</a>
        </nav>
      </header>
      <section className="workspace-hero">
        <div>
          <p className="eyebrow">Owner operations</p>
          <h1>OWNER管理</h1>
          <p>対象ギルドのモデレーションと監査を、理由付き操作で管理します。</p>
        </div>
      </section>
      <section className="admin-metrics" aria-label="管理状況">
        <article><strong>{props.dashboard.pendingUploads}</strong><span>画像審査待ち</span></article>
        <article><strong>{props.dashboard.openReports}</strong><span>未処理通報</span></article>
        <article><strong>{props.dashboard.suspendedUsers}</strong><span>停止ユーザー</span></article>
        <article><strong>{props.dashboard.activeSessions}</strong><span>有効セッション</span></article>
      </section>
      <div className="workspace-grid admin-grid">
        <section className="panel" id="reports">
          <h2>通報</h2>
          {props.reports.length === 0 && <p className="panel-description">未処理の通報はありません。</p>}
          {props.reports.map((report) => (
            <article className="admin-row" key={report.id}>
              <div><strong>{report.status}</strong><p>{report.reason}</p></div>
              <ReportActions
                characterId={report.characterId}
                characterOwnerDiscordUserId={report.characterOwnerDiscordUserId}
                onAction={(status, reason, moderationAction) => (
                  runAction(() => props.onReport?.(report.id, status, reason, moderationAction))
                )}
              />
            </article>
          ))}
        </section>
        <section className="panel" id="users">
          <h2>ユーザー</h2>
          {props.users.length === 0 && <p className="panel-description">停止・確認対象のユーザーはありません。</p>}
          {props.users.map((user) => (
            <article className="admin-row" key={user.discordUserId}>
              <div><strong>{user.displayName}</strong><p>{user.discordUserId}</p></div>
              <ReasonAction
                label={user.suspendedAt ? "停止解除" : "停止"}
                reasonLabel="操作理由"
                onAction={(reason) => runAction(() => props.onSuspend?.(user.discordUserId, !user.suspendedAt, reason))}
              />
            </article>
          ))}
        </section>
        <section className="panel" id="characters">
          <h2>キャラクター</h2>
          {props.characters.length === 0 && <p className="panel-description">管理対象のキャラクターはありません。</p>}
          {props.characters.map((character) => (
            <article className="admin-row" key={character.id}>
              <div><strong>{character.name}</strong><p>{character.status}</p></div>
              <CharacterActions
                onAction={(action, reason) => runAction(() => props.onCharacterAction?.(character.id, action, reason))}
              />
            </article>
          ))}
        </section>
        <section className="panel" id="conversations">
          <h2>会話監査</h2>
          {props.rooms.length === 0 && <p className="panel-description">監査対象の会話はありません。</p>}
          {props.rooms.map((room) => (
            <article className="admin-row" key={room.id}>
              <div><strong>{room.title}</strong><p>{room.ownerDiscordUserId}</p></div>
              <ReasonAction
                label="会話を監査"
                reasonLabel="閲覧理由"
                onAction={(reason) => runAction(() => props.onOpenConversation?.(room.id, reason))}
              />
            </article>
          ))}
          {props.conversation && (
            <div className="admin-conversation" aria-live="polite">
              <h3>{props.conversation.room.title}</h3>
              {props.conversation.messages.map((message) => (
                <article key={message.id}>
                  <strong>{message.role}</strong>
                  <p>{message.content}</p>
                </article>
              ))}
            </div>
          )}
        </section>
        <section className="panel" id="uploads">
          <h2>画像審査</h2>
          {props.pendingUploads.length === 0 && <p className="panel-description">審査待ちの画像はありません。</p>}
          {props.pendingUploads.map((upload) => (
            <article className="admin-row" key={upload.id}>
              <div>
                <img className="review-preview" src={`/api/assets/${encodeURIComponent(upload.id)}`} alt={upload.originalFilename} />
                <strong>{upload.originalFilename}</strong>
              </div>
              <UploadActions onAction={(action, reason) => runAction(() => props.onReviewUpload?.(upload.id, action, reason))} />
            </article>
          ))}
        </section>
        <section className="panel" id="audit">
          <h2>監査ログ</h2>
          {props.auditLogs.length === 0 && <p className="panel-description">監査ログはありません。</p>}
          <ul>
            {props.auditLogs.map((entry) => (
              <li key={entry.id}><strong>{entry.action}</strong> {entry.reason}</li>
            ))}
          </ul>
        </section>
      </div>
      {actionBusy && <p className="action-feedback" role="status">管理操作を実行中…</p>}
      {actionError && <p className="action-feedback error" role="alert">{actionError}</p>}
      <nav className="mobile-navigation" aria-label="モバイルナビゲーション">
        <a href="/app/discover">探索</a>
        <a href="/app/characters">キャラ</a>
        <a href="/app/rooms">会話</a>
        <a href="/app/settings">設定</a>
        <a href="/app/admin" aria-current="page">管理</a>
      </nav>
    </main>
  );
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const error = new Error(`Request failed (${response.status})`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return response.json() as Promise<T>;
}

export function AdminPage() {
  const [state, setState] = useState<Omit<OwnerDashboardProps, "onOpenConversation"> | null>(null);
  const [error, setError] = useState<{ message: string; status?: number } | null>(null);

  const reload = async () => {
    const [dashboard, users, characters, reports, auditLogs, rooms, uploads] = await Promise.all([
      apiJson<DashboardCounts>("/api/admin/dashboard"),
      apiJson<{ items: AdminUser[] }>("/api/admin/users").then((value) => value.items),
      apiJson<{ items: AdminCharacter[] }>("/api/admin/characters").then((value) => value.items),
      apiJson<{ items: AdminReport[] }>("/api/admin/reports?status=open").then((value) => value.items),
      apiJson<{ items: AdminAudit[] }>("/api/admin/audit").then((value) => value.items),
      apiJson<{ items: AdminRoom[] }>("/api/admin/rooms").then((value) => value.items),
      apiJson<{ items: PendingUpload[] }>("/api/admin/uploads").then((value) => value.items),
    ]);
    setState({ dashboard, users, characters, reports, auditLogs, rooms, pendingUploads: uploads });
  };

  useEffect(() => {
    void reload().catch((caught) => setError({
      message: caught instanceof Error ? caught.message : "管理画面を開けませんでした",
      status: typeof caught === "object" && caught !== null && "status" in caught
        ? Number(caught.status)
        : undefined,
    }));
  }, []);

  if (error?.status === 403) {
    return <main className="workspace-state" role="alert"><p className="state-code">403</p><h1>OWNER権限が必要です</h1><p>この画面はOWNERだけが利用できます。</p></main>;
  }
  if (error) return <main className="workspace-state" role="alert"><h1>管理画面を開けませんでした</h1><p>{error.message}</p></main>;
  if (!state) return <main className="workspace-state"><p>読み込み中…</p></main>;
  return (
    <OwnerDashboard
      {...state}
      onOpenConversation={async (roomId, reason) => {
        const grant = await apiJson<{ grantId: string }>(`/api/admin/rooms/${encodeURIComponent(roomId)}/access`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason }),
        });
        const conversation = await apiJson<Conversation>(
          `/api/admin/rooms/${encodeURIComponent(roomId)}/conversation`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ grant: grant.grantId }),
          },
        );
        setState((current) => current ? { ...current, conversation } : current);
      }}
      onSuspend={async (userId, suspended, reason) => {
        await apiJson(`/api/admin/users/${encodeURIComponent(userId)}/suspend`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ suspended, reason }),
        });
        await reload();
      }}
      onCharacterAction={async (id, action, reason) => {
        await apiJson(`/api/admin/characters/${encodeURIComponent(id)}/moderate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, reason }),
        });
        await reload();
      }}
      onReport={async (id, status, reason, moderationAction) => {
        await apiJson(`/api/admin/reports/${encodeURIComponent(id)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status, reason, moderationAction }),
        });
        await reload();
      }}
      onReviewUpload={async (id, action, reason) => {
        await apiJson(`/api/assets/${encodeURIComponent(id)}/review`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, reason }),
        });
        await reload();
      }}
    />
  );
}
