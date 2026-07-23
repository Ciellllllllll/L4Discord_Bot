import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChatPage } from "./Chat.js";
import { AdminPage } from "./Admin.js";
import { modelLabel, type ModelTier } from "./models.js";
import "./styles.css";

interface WorkspaceCharacter {
  id: string;
  name: string;
  summary?: string;
  systemPrompt?: string;
  firstMessage?: string;
  visibility?: "private" | "guild";
  tags?: string[];
  portraitUrl?: string | null;
  portraitAssetId?: string | null;
}

interface PendingUpload {
  id: string;
  originalFilename: string;
  status?: "pending" | "approved" | "rejected";
}

interface ChatProfile {
  displayName: string;
  description: string;
  pronouns: string;
  pinnedNotes: string;
}

interface CharacterDraft {
  name: string;
  summary: string;
  systemPrompt: string;
  firstMessage: string;
  visibility: "private" | "guild";
  tags: string[];
  portraitAssetId: string | null;
}

interface ConsentPolicy {
  policyVersion: string;
  notices: string[];
}

type WorkspaceView = "all" | "discover" | "characters" | "editor" | "settings";

export type ClientRoute =
  | { kind: "landing" }
  | { kind: "consent" }
  | { kind: "discover" }
  | { kind: "characters" }
  | { kind: "character-editor"; characterId?: string }
  | { kind: "rooms" }
  | { kind: "chat"; roomId: string }
  | { kind: "settings" }
  | { kind: "admin" }
  | { kind: "not-found" };

export function resolveClientRoute(pathname: string): ClientRoute {
  if (pathname === "/") return { kind: "landing" };
  if (pathname === "/app/consent") return { kind: "consent" };
  if (pathname === "/app" || pathname === "/app/discover") return { kind: "discover" };
  if (pathname === "/app/characters") return { kind: "characters" };
  if (pathname === "/app/characters/new") return { kind: "character-editor" };
  const characterMatch = pathname.match(/^\/app\/characters\/([^/]+)$/);
  if (characterMatch?.[1]) {
    return { kind: "character-editor", characterId: decodeURIComponent(characterMatch[1]) };
  }
  if (pathname === "/app/rooms") return { kind: "rooms" };
  const roomMatch = pathname.match(/^\/app\/rooms\/([^/]+)$/);
  if (roomMatch?.[1]) return { kind: "chat", roomId: decodeURIComponent(roomMatch[1]) };
  if (pathname === "/app/settings" || pathname === "/app/settings/profile") {
    return { kind: "settings" };
  }
  if (pathname === "/app/admin") return { kind: "admin" };
  return { kind: "not-found" };
}

export function NetworkStatus() {
  const [online, setOnline] = useState(() => (
    typeof navigator === "undefined" ? true : navigator.onLine
  ));
  useEffect(() => {
    const markOnline = () => setOnline(true);
    const markOffline = () => setOnline(false);
    window.addEventListener("online", markOnline);
    window.addEventListener("offline", markOffline);
    return () => {
      window.removeEventListener("online", markOnline);
      window.removeEventListener("offline", markOffline);
    };
  }, []);
  if (online) return null;
  return (
    <div className="network-status" role="status" aria-live="polite">
      オフラインです。接続が戻るまで変更や送信は行えません。
    </div>
  );
}

export function PageState({
  title,
  message,
  status,
  actionHref = "/app/discover",
  actionLabel = "探索へ戻る",
}: {
  title: string;
  message: string;
  status?: number;
  actionHref?: string | null;
  actionLabel?: string;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);
  return (
    <main className="workspace-state">
      {status && <p className="state-code" aria-hidden="true">{status}</p>}
      <h1 ref={headingRef} tabIndex={-1}>{title}</h1>
      <p>{message}</p>
      {actionHref && <a className="primary-action" href={actionHref}>{actionLabel}</a>}
    </main>
  );
}

export function MobileNavigation({
  owner,
  active,
}: {
  owner: boolean;
  active: ClientRoute["kind"];
}) {
  const links = [
    { href: "/app/discover", label: "探索", kind: "discover" },
    { href: "/app/characters", label: "キャラ", kind: "characters" },
    { href: "/app/rooms", label: "会話", kind: "rooms" },
    { href: "/app/settings", label: "設定", kind: "settings" },
    ...(owner ? [{ href: "/app/admin", label: "管理", kind: "admin" }] : []),
  ];
  return (
    <nav className="mobile-navigation" aria-label="モバイルナビゲーション">
      {links.map((link) => (
        <a
          key={link.href}
          href={link.href}
          aria-current={active === link.kind ? "page" : undefined}
        >
          {link.label}
        </a>
      ))}
    </nav>
  );
}

interface CharacterWorkspaceProps {
  characters: WorkspaceCharacter[];
  ownedCharacters?: WorkspaceCharacter[];
  pendingUploads: PendingUpload[];
  reviewUploads?: PendingUpload[];
  owner: boolean;
  nextCursor?: string | null;
  profile?: ChatProfile;
  onCreate?: (value: CharacterDraft) => Promise<void> | void;
  onUpdate?: (id: string, value: CharacterDraft) => Promise<void> | void;
  onDelete?: (id: string) => Promise<void> | void;
  onPublish?: (id: string, published: boolean) => Promise<void> | void;
  onSearch?: (query: string) => Promise<void> | void;
  onLoadMore?: () => Promise<void> | void;
  onUpload?: (file: File) => Promise<void> | void;
  onReview?: (id: string, action: "approve" | "reject" | "delete", reason: string) => Promise<void> | void;
  onProfileSave?: (profile: ChatProfile) => Promise<void> | void;
  onStartChat?: (characterId: string, characterName: string) => Promise<void> | void;
  onWithdrawConsent?: () => Promise<void> | void;
  onDeleteAccount?: () => Promise<void> | void;
  onLogout?: () => Promise<void> | void;
  view?: WorkspaceView;
  initialEditingId?: string;
}

export function CharacterWorkspace({
  characters,
  ownedCharacters = [],
  pendingUploads,
  reviewUploads = pendingUploads,
  owner,
  nextCursor,
  profile,
  onCreate,
  onUpdate,
  onDelete,
  onPublish,
  onSearch,
  onLoadMore,
  onUpload,
  onReview,
  onProfileSave,
  onStartChat,
  onWithdrawConsent,
  onDeleteAccount,
  onLogout,
  view = "all",
  initialEditingId,
}: CharacterWorkspaceProps) {
  const [editingId, setEditingId] = useState<string | null>(initialEditingId ?? null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const editing = ownedCharacters.find((character) => character.id === editingId);
  const runAction = (action: (() => Promise<void> | void) | undefined) => {
    if (!action || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    let result: Promise<void> | void;
    try {
      result = action();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "操作に失敗しました");
      setActionBusy(false);
      return;
    }
    void Promise.resolve(result)
      .catch((caught) => {
        setActionError(caught instanceof Error ? caught.message : "操作に失敗しました");
      })
      .finally(() => setActionBusy(false));
  };
  const submitCharacter = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const draft: CharacterDraft = {
      name: String(data.get("name") ?? ""),
      summary: String(data.get("summary") ?? ""),
      systemPrompt: String(data.get("systemPrompt") ?? ""),
      firstMessage: String(data.get("firstMessage") ?? ""),
      visibility: data.get("visibility") === "guild" ? "guild" : "private",
      tags: String(data.get("tags") ?? "")
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 10),
      portraitAssetId: String(data.get("portraitAssetId") ?? "") || null,
    };
    if (editingId) {
      runAction(() => onUpdate?.(editingId, draft));
      setEditingId(null);
    } else {
      runAction(() => onCreate?.(draft));
    }
  };

  const submitProfile = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    runAction(() => onProfileSave?.({
      displayName: String(data.get("displayName") ?? ""),
      description: String(data.get("description") ?? ""),
      pronouns: String(data.get("pronouns") ?? ""),
      pinnedNotes: String(data.get("pinnedNotes") ?? ""),
    }));
  };

  if (initialEditingId && !editing) {
    return (
      <PageState
        status={404}
        title="キャラクターが見つかりません"
        message="指定されたキャラクターは存在しないか、編集する権限がありません。"
        actionHref="/app/characters"
        actionLabel="マイキャラクターへ戻る"
      />
    );
  }

  return (
    <main className="workspace-shell">
      <header className="workspace-header">
        <a className="brand-mark" href="/" aria-label="Zeta Web ホーム">
          <span>Z</span>
          Zeta Web
        </a>
        <nav className="workspace-nav" aria-label="メインナビゲーション">
          <a href="/app/discover">探索</a>
          <a href="/app/characters">キャラクター</a>
          <a href="/app/rooms">会話</a>
          <a href="/app/settings">設定</a>
          {owner && <a href="/app/admin">管理</a>}
        </nav>
        <a className="profile-button" href="/app/settings" aria-label="会話プロフィールを編集">
          旅人
        </a>
      </header>

      {(view === "all" || view === "discover") && <section className="workspace-hero" aria-labelledby="workspace-title">
        <div>
          <p className="eyebrow">Guild stories</p>
          <h1 id="workspace-title">物語の入口をつくる</h1>
          <p>
            成人の架空キャラクターを作成し、対象Discordサーバーのメンバーと共有できます。
          </p>
        </div>
        <a className="primary-action" href="/app/characters/new">新しいキャラクター</a>
      </section>}

      <div className="workspace-grid">
        {(view === "all" || view === "discover") && <section className="panel explore-panel" id="explore" aria-labelledby="explore-title">
          <div className="panel-heading">
            <div>
              <p className="section-kicker">Discover</p>
              <h2 id="explore-title">キャラクターを探索</h2>
            </div>
            <form
              className="search-field"
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                runAction(() => onSearch?.(String(data.get("query") ?? "")));
              }}
            >
              <span className="sr-only">キャラクターを検索</span>
              <input name="query" type="search" placeholder="名前・紹介・タグで検索" />
            </form>
          </div>
          <div className="character-grid">
            {characters.length === 0 ? (
              <article className="empty-card">
                <div className="empty-orb" aria-hidden="true">✦</div>
                <h3>公開キャラクターはまだありません</h3>
                <p>最初のキャラクターを作成して、ギルドの物語を始めましょう。</p>
              </article>
            ) : characters.map((character) => (
              <article className="character-card" key={character.id}>
                <div
                  className="character-portrait"
                  style={character.portraitUrl
                    ? { backgroundImage: `url(${character.portraitUrl})` }
                    : undefined}
                  aria-hidden="true"
                />
                <div className="character-card-copy">
                  <h3>{character.name}</h3>
                  <p>{character.summary || "紹介文はまだありません。"}</p>
                  <div className="tag-row">
                    {character.tags?.map((tag) => <span key={tag}>#{tag}</span>)}
                  </div>
                  <button
                    className="card-chat-action"
                    type="button"
                    aria-label={`${character.name}と会話を始める`}
                    onClick={() => runAction(() => onStartChat?.(character.id, character.name))}
                  >
                    会話を始める
                  </button>
                </div>
              </article>
            ))}
          </div>
          {nextCursor && (
            <button className="secondary-action load-more" type="button" onClick={() => runAction(onLoadMore)}>
              さらに読み込む
            </button>
          )}
        </section>}

        {(view === "all" || view === "characters" || view === "editor") && <section className="panel editor-panel" id="editor" aria-labelledby="editor-title">
          <p className="section-kicker">Create</p>
          <h2 id="editor-title">キャラクターを作成</h2>
          {ownedCharacters.length > 0 && (
            <ul className="owned-character-list" aria-label="マイキャラクター">
              {ownedCharacters.map((character) => (
                <li key={character.id}>
                  <strong>{character.name}</strong>
                  <div>
                    <button type="button" onClick={() => setEditingId(character.id)}>編集</button>
                    <button
                      type="button"
                      onClick={() => runAction(() => onPublish?.(character.id, character.visibility !== "guild"))}
                    >
                      {character.visibility === "guild" ? "非公開にする" : "公開する"}
                    </button>
                    <button type="button" onClick={() => runAction(() => onDelete?.(character.id))}>削除</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <form className="character-form" key={editing?.id ?? "new"} onSubmit={submitCharacter}>
            <label>
              名前
              <input name="name" maxLength={80} required placeholder="例：夜凪" defaultValue={editing?.name ?? ""} />
            </label>
            <label>
              紹介
              <textarea name="summary" maxLength={500} rows={3} placeholder="一覧に表示する短い紹介" defaultValue={editing?.summary ?? ""} />
            </label>
            <label>
              システム設定
              <textarea name="systemPrompt" maxLength={12000} rows={7} required placeholder="人物像、世界観、話し方を記述" defaultValue={editing?.systemPrompt ?? ""} />
            </label>
            <label>
              最初のメッセージ
              <textarea name="firstMessage" maxLength={4000} rows={4} required placeholder="物語の導入" defaultValue={editing?.firstMessage ?? ""} />
            </label>
            <label>
              タグ
              <input name="tags" placeholder="物語, ファンタジー（最大10件）" defaultValue={editing?.tags?.join(", ") ?? ""} />
            </label>
            <label>
              ポートレート
              <select name="portraitAssetId" defaultValue={editing?.portraitAssetId ?? ""}>
                <option value="">画像なし</option>
                {pendingUploads
                  .filter((upload) => upload.status !== "rejected")
                  .map((upload) => (
                    <option key={upload.id} value={upload.id}>
                      {upload.originalFilename}（{upload.status === "approved" ? "承認済み" : "審査待ち"}）
                    </option>
                  ))}
              </select>
            </label>
            <label className="visibility-row">
              公開範囲
              <select name="visibility" defaultValue={editing?.visibility ?? "private"}>
                <option value="private">自分だけ</option>
                <option value="guild">ギルド内で公開</option>
              </select>
            </label>
            <button className="primary-action" type="submit">
              {editing ? "変更を保存" : "下書きを保存"}
            </button>
          </form>
        </section>}

        {(view === "all" || view === "characters" || view === "editor") && <section className="panel uploads-panel" id="uploads" aria-labelledby="uploads-title">
          <p className="section-kicker">Portraits</p>
          <h2 id="uploads-title">画像アップロード</h2>
          <p className="panel-description">
            JPEG・PNG・WebP、最大10MB。安全確認後に公開キャラクターへ表示されます。
          </p>
          <label className="drop-zone">
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) runAction(() => onUpload?.(file));
              }}
            />
            <span className="drop-icon" aria-hidden="true">↑</span>
            <strong>画像を選択</strong>
            <small>アップロード後はOWNERの審査待ちになります</small>
          </label>
          <ul className="upload-list" aria-label="アップロード状況">
            {pendingUploads.map((upload) => (
              <li key={upload.id}>
                <span>{upload.originalFilename} — 審査待ち</span>
                <span className="status-badge pending">Pending</span>
              </li>
            ))}
          </ul>
        </section>}

        {owner && view === "all" && (
          <section className="panel review-panel" id="review" aria-labelledby="review-title">
            <p className="section-kicker">Owner moderation</p>
            <h2 id="review-title">画像審査</h2>
            {reviewUploads.length === 0 ? (
              <p className="panel-description">現在、審査待ちの画像はありません。</p>
            ) : (
              <ul className="review-list">
                {reviewUploads.map((upload) => (
                  <li key={upload.id}>
                    <img
                      className="review-preview"
                      src={`/api/assets/${encodeURIComponent(upload.id)}`}
                      alt={upload.originalFilename}
                    />
                    <div>
                      <strong>{upload.originalFilename}</strong>
                      <label>
                        審査理由
                        <input name={`review-${upload.id}`} required placeholder="判断理由を入力" />
                      </label>
                    </div>
                    <div className="review-actions">
                      {(["approve", "reject", "delete"] as const).map((action) => (
                        <button
                          className={`${action}-button`}
                          key={action}
                          type="button"
                          onClick={(event) => {
                            const row = event.currentTarget.closest("li");
                            const reason = row?.querySelector<HTMLInputElement>(`[name="review-${upload.id}"]`)?.value.trim() ?? "";
                            if (reason) runAction(() => onReview?.(upload.id, action, reason));
                          }}
                        >
                          {action === "approve" ? "承認" : action === "reject" ? "却下" : "削除"}
                        </button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {(view === "all" || view === "settings") && <section className="panel profile-panel" id="profile" aria-labelledby="profile-title">
          <p className="section-kicker">Role profile</p>
          <h2 id="profile-title">会話プロフィール</h2>
          <form
            className="character-form"
            key={[
              profile?.displayName,
              profile?.description,
              profile?.pronouns,
              profile?.pinnedNotes,
            ].join("\u0000")}
            onSubmit={submitProfile}
          >
            <label>
              表示名
              <input name="displayName" required maxLength={80} defaultValue={profile?.displayName ?? "旅人"} />
            </label>
            <label>
              説明
              <textarea name="description" maxLength={1000} rows={3} defaultValue={profile?.description ?? ""} />
            </label>
            <label>
              代名詞
              <input name="pronouns" maxLength={80} defaultValue={profile?.pronouns ?? ""} />
            </label>
            <label>
              固定設定メモ
              <textarea name="pinnedNotes" maxLength={4000} rows={5} defaultValue={profile?.pinnedNotes ?? ""} />
            </label>
            <button className="primary-action" type="submit">プロフィールを保存</button>
          </form>
          <div className="account-danger-zone">
            <h3>同意とアカウント</h3>
            <p>この端末のセッションを終了します。</p>
            <button type="button" disabled={actionBusy} onClick={() => runAction(onLogout)}>ログアウト</button>
            <p>同意を撤回すると、再同意するまでキャラクターと会話へアクセスできません。</p>
            <button type="button" disabled={actionBusy} onClick={() => runAction(onWithdrawConsent)}>同意を撤回</button>
            <p>アカウント削除後は直ちに非表示となり、監査保持期間90日後に物理削除されます。</p>
            <button
              className="delete-button"
              type="button"
              disabled={owner || actionBusy}
              title={owner ? "OWNERアカウントは削除できません" : undefined}
              onClick={() => runAction(onDeleteAccount)}
            >
              アカウントを削除
            </button>
          </div>
        </section>}
      </div>
      {actionBusy && <p className="action-feedback" role="status">操作中…</p>}
      {actionError && <p className="action-feedback error" role="alert">{actionError}</p>}
      <MobileNavigation
        owner={owner}
        active={view === "settings" ? "settings" : view === "discover" ? "discover" : "characters"}
      />
    </main>
  );
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message = `Request failed (${status})`,
  ) {
    super(message);
  }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw new ApiError(response.status);
  return response.json() as Promise<T>;
}

function ConsentPanel({ policy }: { policy: ConsentPolicy }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="consent-shell">
      <section className="panel consent-panel" aria-labelledby="consent-title">
        <p className="eyebrow">Before you enter</p>
        <h1 id="consent-title">利用を開始する前に</h1>
        <ul>
          {policy.notices.map((notice) => <li key={notice}>{notice}</li>)}
        </ul>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setError(null);
            void apiJson("/api/consent", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                adultConfirmed: true,
                termsAccepted: true,
                policyVersion: policy.policyVersion,
              }),
            }).then(() => {
              window.location.assign("/app");
            }).catch((caught) => {
              setError(caught instanceof Error ? caught.message : "同意を保存できませんでした");
            });
          }}
        >
          <label className="consent-check">
            <input type="checkbox" required />
            私は18歳以上であり、自己申告であることを理解しました
          </label>
          <label className="consent-check">
            <input type="checkbox" required />
            利用規約、データ保持、DeepSeekへの送信に同意します
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="primary-action" type="submit">同意して開始</button>
        </form>
      </section>
    </main>
  );
}

interface WorkspacePageProps {
  view?: WorkspaceView;
  characterId?: string;
}

export function WorkspacePage(props: WorkspacePageProps = {}) {
  const { view = "all", characterId } = props;
  const [characters, setCharacters] = useState<WorkspaceCharacter[]>([]);
  const [ownedCharacters, setOwnedCharacters] = useState<WorkspaceCharacter[]>([]);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [reviewUploads, setReviewUploads] = useState<PendingUpload[]>([]);
  const [profile, setProfile] = useState<ChatProfile>();
  const [owner, setOwner] = useState(false);
  const [consentPolicy, setConsentPolicy] = useState<ConsentPolicy>();
  const [error, setError] = useState<{ message: string; status?: number } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const loadCharacters = async (query = "", cursor?: string, append = false) => {
    const querySuffix = query ? `&q=${encodeURIComponent(query)}` : "";
    const cursorSuffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const result = await apiJson<{ items: WorkspaceCharacter[]; nextCursor: string | null }>(
      `/api/characters?scope=explore${querySuffix}${cursorSuffix}`,
    );
    setSearchQuery(query);
    setNextCursor(result.nextCursor);
    setCharacters((current) => append ? [...current, ...result.items] : result.items);
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const me = await apiJson<{ owner: boolean; consented: boolean }>("/api/me");
        if (!me.consented) {
          const policy = await apiJson<ConsentPolicy>("/api/consent");
          if (!cancelled) setConsentPolicy(policy);
          return;
        }
        const [characterResult, ownedResult, profileResult, ownUploadResult, reviewResult] = await Promise.all([
          apiJson<{ items: WorkspaceCharacter[]; nextCursor: string | null }>("/api/characters?scope=explore"),
          apiJson<{ items: WorkspaceCharacter[] }>("/api/characters?scope=mine"),
          apiJson<ChatProfile>("/api/chat-profile"),
          apiJson<{ items: PendingUpload[] }>("/api/uploads"),
          me.owner
            ? apiJson<{ items: PendingUpload[] }>("/api/admin/uploads")
            : apiJson<{ items: PendingUpload[] }>("/api/uploads"),
        ]);
        if (cancelled) return;
        setOwner(me.owner);
        setCharacters(characterResult.items);
        setNextCursor(characterResult.nextCursor);
        setOwnedCharacters(ownedResult.items);
        setProfile(profileResult);
        setPendingUploads(ownUploadResult.items);
        setReviewUploads(me.owner ? reviewResult.items : []);
        setLoaded(true);
      } catch (caught) {
        if (!cancelled) {
          setError({
            message: caught instanceof Error ? caught.message : "読み込みに失敗しました",
            status: caught instanceof ApiError ? caught.status : undefined,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    if (error.status === 403) {
      return <PageState status={403} title="アクセスできません" message="対象ギルドのアクセスロールが必要です。" />;
    }
    if (error.status === 404) {
      return <PageState status={404} title="ページが見つかりません" message="対象の情報は存在しないか、閲覧できません。" />;
    }
    return <PageState title="ワークスペースを開けませんでした" message={error.message} actionHref="/" actionLabel="ホームへ戻る" />;
  }
  if (consentPolicy) return <ConsentPanel policy={consentPolicy} />;
  if (!loaded) {
    return <PageState title="ワークスペースを読み込んでいます…" message="Discord認証とギルド内データを確認しています。" actionHref={null} />;
  }

  return (
    <CharacterWorkspace
      characters={characters}
      ownedCharacters={ownedCharacters}
      pendingUploads={pendingUploads}
      reviewUploads={reviewUploads}
      owner={owner}
      view={view}
      initialEditingId={characterId}
      profile={profile}
      nextCursor={nextCursor}
      onSearch={loadCharacters}
      onLoadMore={() => nextCursor ? loadCharacters(searchQuery, nextCursor, true) : undefined}
      onCreate={async (draft) => {
        const created = await apiJson<WorkspaceCharacter>("/api/characters", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(draft),
        });
        setOwnedCharacters((current) => [created, ...current]);
        if (created.visibility === "guild") setCharacters((current) => [created, ...current]);
      }}
      onUpdate={async (id, draft) => {
        const updated = await apiJson<WorkspaceCharacter>(`/api/characters/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(draft),
        });
        setOwnedCharacters((current) => current.map((character) => character.id === id ? updated : character));
        setCharacters((current) => (
          updated.visibility === "guild"
            ? current.some((character) => character.id === id)
              ? current.map((character) => character.id === id ? updated : character)
              : [updated, ...current]
            : current.filter((character) => character.id !== id)
        ));
      }}
      onDelete={async (id) => {
        const response = await fetch(`/api/characters/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        setOwnedCharacters((current) => current.filter((character) => character.id !== id));
        setCharacters((current) => current.filter((character) => character.id !== id));
      }}
      onPublish={async (id, published) => {
        const updated = await apiJson<WorkspaceCharacter>(`/api/characters/${encodeURIComponent(id)}/publish`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ published }),
        });
        setOwnedCharacters((current) => current.map((character) => character.id === id ? updated : character));
        setCharacters((current) => (
          published
            ? [updated, ...current.filter((character) => character.id !== id)]
            : current.filter((character) => character.id !== id)
        ));
      }}
      onUpload={async (file) => {
        const body = new FormData();
        body.append("file", file);
        const created = await apiJson<PendingUpload>("/api/uploads", { method: "POST", body });
        setPendingUploads((current) => [created, ...current]);
        if (owner) setReviewUploads((current) => [created, ...current]);
      }}
      onReview={async (id, action, reason) => {
        const reviewed = await apiJson<PendingUpload>(`/api/assets/${encodeURIComponent(id)}/review`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, reason }),
        });
        setReviewUploads((current) => current.filter((upload) => upload.id !== id));
        setPendingUploads((current) => action === "delete"
          ? current.filter((upload) => upload.id !== id)
          : current.map((upload) => upload.id === id ? reviewed : upload));
      }}
      onProfileSave={async (value) => {
        const saved = await apiJson<ChatProfile>("/api/chat-profile", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(value),
        });
        setProfile(saved);
      }}
      onStartChat={async (characterId, characterName) => {
        const created = await apiJson<{ id: string }>("/api/rooms", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            characterId,
            title: `${characterName}との会話`,
            modelTier: "flash",
          }),
        });
        window.location.assign(`/app/rooms/${encodeURIComponent(created.id)}`);
      }}
      onWithdrawConsent={async () => {
        if (!window.confirm("利用同意を撤回しますか？")) return;
        const response = await fetch("/api/consent", { method: "DELETE" });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        window.location.assign("/app");
      }}
      onLogout={async () => {
        const response = await fetch("/auth/logout", { method: "POST" });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        window.location.assign("/");
      }}
      onDeleteAccount={async () => {
        if (!window.confirm("アカウントを削除します。通常画面から直ちに非表示になります。続行しますか？")) return;
        const response = await fetch("/api/me", { method: "DELETE" });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        window.location.assign("/");
      }}
    />
  );
}

interface RoomSummary {
  id: string;
  title: string;
  modelTier: ModelTier;
}

export function RoomsPage() {
  const [rooms, setRooms] = useState<RoomSummary[]>();
  const [error, setError] = useState<{ message: string; status?: number }>();
  useEffect(() => {
    void apiJson<{ items: RoomSummary[] }>("/api/rooms")
      .then((value) => setRooms(value.items))
      .catch((caught) => setError({
        message: caught instanceof Error ? caught.message : "会話一覧を読み込めませんでした",
        status: caught instanceof ApiError ? caught.status : undefined,
      }));
  }, []);
  if (error?.status === 403) {
    return <PageState status={403} title="アクセスできません" message="会話を閲覧する権限がありません。" />;
  }
  if (error) return <PageState title="会話一覧を開けませんでした" message={error.message} />;
  if (!rooms) return <PageState title="会話を読み込んでいます…" message="少しお待ちください。" />;
  return (
    <main className="workspace-shell room-list-shell">
      <header className="workspace-header">
        <a className="brand-mark" href="/app/discover"><span>Z</span>Zeta Web</a>
        <nav className="workspace-nav" aria-label="メインナビゲーション">
          <a href="/app/discover">探索</a>
          <a href="/app/characters">キャラクター</a>
          <a href="/app/rooms" aria-current="page">会話</a>
          <a href="/app/settings">設定</a>
        </nav>
      </header>
      <section className="workspace-hero">
        <div><p className="eyebrow">Private rooms</p><h1>会話履歴</h1><p>会話は本人とOWNERだけが閲覧できます。</p></div>
      </section>
      <section className="panel room-list" aria-labelledby="room-list-title">
        <h2 id="room-list-title">ルーム</h2>
        {rooms.length === 0 ? (
          <div className="empty-card"><h3>会話はまだありません</h3><p>探索画面からキャラクターを選んで始めましょう。</p></div>
        ) : rooms.map((room) => (
          <a className="room-list-item" href={`/app/rooms/${encodeURIComponent(room.id)}`} key={room.id}>
            <strong>{room.title}</strong><span>{modelLabel(room.modelTier)}</span>
          </a>
        ))}
      </section>
      <MobileNavigation owner={false} active="rooms" />
    </main>
  );
}

export function ConsentPage() {
  const [policy, setPolicy] = useState<ConsentPolicy>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    void apiJson<ConsentPolicy>("/api/consent").then(setPolicy).catch((caught) => {
      setError(caught instanceof Error ? caught.message : "利用条件を読み込めませんでした");
    });
  }, []);
  if (error) return <PageState title="利用条件を開けませんでした" message={error} />;
  if (!policy) return <PageState title="利用条件を読み込んでいます…" message="少しお待ちください。" />;
  return <ConsentPanel policy={policy} />;
}

function LandingPage() {
  return (
    <main className="landing-shell">
      <section className="hero" aria-labelledby="service-title">
        <p className="eyebrow">L4 Discord Community</p>
        <h1 id="service-title">Zeta Web</h1>
        <p className="lead">
          キャラクターとの物語を、対象Discordサーバーのメンバーだけで楽しめる会話サービスです。
        </p>
        <a className="discord-login" href="/auth/discord">
          Discordでログイン
        </a>
        <p className="age-notice">
          利用開始時に、18歳以上であることを自己申告し、利用規約への同意が必要です。
        </p>
        <ul className="consent-notices" aria-label="利用前の重要事項">
          <li>自己申告であり、実年齢を検証するものではありません。</li>
          <li>安全管理と監査のため、OWNERが会話を閲覧できる場合があります。</li>
          <li>削除後のデータは監査目的で最大90日間保持されます。</li>
          <li>会話内容は応答生成のためDeepSeekへ送信されます。</li>
        </ul>
      </section>
    </main>
  );
}

export function App() {
  const route = resolveClientRoute(typeof window === "undefined" ? "/" : window.location.pathname);
  let content;
  switch (route.kind) {
    case "landing":
      content = <LandingPage />;
      break;
    case "consent":
      content = <ConsentPage />;
      break;
    case "discover":
      content = <WorkspacePage view="discover" />;
      break;
    case "characters":
      content = <WorkspacePage view="characters" />;
      break;
    case "character-editor":
      content = <WorkspacePage view="editor" characterId={route.characterId} />;
      break;
    case "rooms":
      content = <RoomsPage />;
      break;
    case "chat":
      content = <ChatPage roomId={route.roomId} />;
      break;
    case "settings":
      content = <WorkspacePage view="settings" />;
      break;
    case "admin":
      content = <AdminPage />;
      break;
    default:
      content = <PageState status={404} title="ページが見つかりません" message="URLを確認してください。" />;
  }

  return (
    <>
      <NetworkStatus />
      {content}
    </>
  );
}
