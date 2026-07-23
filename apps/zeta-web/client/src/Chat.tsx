import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  DEFAULT_MODEL_OPTIONS,
  modelLabel,
  type ModelOption,
  type ModelTier,
} from "./models.js";

export interface ChatRoomView {
  id: string;
  title: string;
  modelTier: ModelTier;
  generating: boolean;
}

export interface ChatMessageView {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  status: "pending" | "streaming" | "completed" | "failed" | "cancelled" | "blocked";
  actualModel?: string | null;
  errorCode?: string | null;
}

export function cancelStreamingMessages(messages: ChatMessageView[]): ChatMessageView[] {
  return messages.map((message) => (
    message.status === "streaming"
      ? { ...message, status: "cancelled", errorCode: "cancelled" }
      : message
  ));
}

interface ChatWorkspaceProps {
  room: ChatRoomView;
  messages: ChatMessageView[];
  modelOptions?: ModelOption[];
  suggestions?: string[];
  memories?: string[];
  snapshots?: Array<{ id: string; title: string }>;
  operationBusy?: boolean;
  operationError?: string | null;
  onSend?: (content: string) => void;
  onStop?: () => void;
  onRegenerate?: (messageId: string) => void;
  onBranch?: (messageId: string) => void;
  onSnapshot?: (messageId: string) => void;
  onModelChange?: (tier: ModelTier) => void;
  onSuggestions?: () => void;
  onEditResend?: (messageId: string, content: string) => void;
  onSaveMemories?: (facts: string[]) => void;
  onRestoreSnapshot?: (snapshotId: string) => void;
}

export function ChatWorkspace({
  room,
  messages,
  modelOptions = DEFAULT_MODEL_OPTIONS,
  suggestions = [],
  memories = [],
  snapshots = [],
  operationBusy = false,
  operationError,
  onSend,
  onStop,
  onRegenerate,
  onBranch,
  onSnapshot,
  onModelChange,
  onSuggestions,
  onEditResend,
  onSaveMemories,
  onRestoreSnapshot,
}: ChatWorkspaceProps) {
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null);
  const interactionLocked = room.generating || operationBusy;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || interactionLocked) return;
    onSend?.(content);
    setDraft("");
  };
  const latest = messages.at(-1);
  const selectedModelAvailable = modelOptions.some((option) => option.key === room.modelTier);
  const renderedModelOptions = selectedModelAvailable
    ? modelOptions
    : [{
        key: room.modelTier,
        label: `${modelLabel(room.modelTier).replace("（ローカル）", "")}（現在利用不可）`,
        provider: room.modelTier === "sniffy" ? "ollama" as const : "deepseek" as const,
      }, ...modelOptions];
  const statusLabel: Record<ChatMessageView["status"], string> = {
    pending: "送信待ち",
    streaming: "生成中",
    completed: "完了",
    failed: "失敗",
    cancelled: "キャンセル済み",
    blocked: "安全上の理由で停止",
  };

  return (
    <main className="chat-shell" aria-busy={operationBusy}>
      <header className="chat-header">
        <a href="/app" className="chat-back" aria-label="ワークスペースへ戻る">←</a>
        <div>
          <p className="section-kicker">Private room</p>
          <h1>{room.title}</h1>
        </div>
        <label className="model-switch">
          モデル
          <select
            aria-label="モデル"
            value={room.modelTier}
            disabled={room.generating || operationBusy}
            onChange={(event) => onModelChange?.(event.target.value as ModelTier)}
          >
            {renderedModelOptions.map((option) => (
              <option
                value={option.key}
                key={option.key}
                disabled={!selectedModelAvailable && option.key === room.modelTier}
              >
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </header>
      {!selectedModelAvailable && (
        <p className="action-feedback error" role="status">
          選択中のローカルモデルを利用できません。Ollamaとモデルの状態を確認するか、別のモデルへ切り替えてください。
        </p>
      )}

      <section className="message-timeline" aria-live="polite" aria-label="会話">
        {messages.map((entry) => (
          <article className={`chat-message ${entry.role}`} key={entry.id}>
            <p>{entry.content || (entry.status === "pending" ? "…" : "")}</p>
            <small>{statusLabel[entry.status]}</small>
            {entry.actualModel && <small>model: {entry.actualModel}</small>}
            {entry.errorCode && <small>error: {entry.errorCode}</small>}
            {entry.role === "user" && (
              <div className="message-actions">
                <button type="button" disabled={interactionLocked} onClick={() => setEditing({ id: entry.id, content: entry.content })}>
                  編集して再送
                </button>
              </div>
            )}
            {entry.role === "assistant" && entry.status !== "pending" && (
              <div className="message-actions">
                <button type="button" disabled={interactionLocked} onClick={() => onRegenerate?.(entry.id)}>再生成</button>
                <button type="button" disabled={interactionLocked} onClick={() => onBranch?.(entry.id)}>ここから分岐</button>
                <button type="button" disabled={interactionLocked} onClick={() => onSnapshot?.(entry.id)}>スナップショット</button>
              </div>
            )}
          </article>
        ))}
      </section>

      {editing && (
        <form
          className="edit-message-panel"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const content = String(data.get("editedContent") ?? "").trim();
            if (content) onEditResend?.(editing.id, content);
            setEditing(null);
          }}
        >
          <label>
            編集内容
            <textarea
              aria-label="編集内容"
              name="editedContent"
              rows={3}
              disabled={interactionLocked}
              defaultValue={editing.content}
            />
          </label>
          <button type="submit" disabled={interactionLocked}>編集を送信</button>
          <button type="button" onClick={() => setEditing(null)}>キャンセル</button>
        </form>
      )}

      {suggestions.length > 0 && (
        <div className="suggestion-row" aria-label="次の発話候補">
          {suggestions.map((suggestion) => (
            <button key={suggestion} type="button" disabled={interactionLocked} onClick={() => setDraft(suggestion)}>
              {suggestion}
            </button>
          ))}
        </div>
      )}

      <div className="chat-tools">
        <button type="button" disabled={interactionLocked} onClick={onSuggestions}>発話候補</button>
      </div>

      <details className="chat-memory-panel">
        <summary>記憶と保存点</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const facts = String(data.get("memories") ?? "")
              .split(/\r?\n/)
              .map((value) => value.trim())
              .filter(Boolean);
            onSaveMemories?.(facts);
          }}
        >
          <label>
            固定メモリ
            <textarea
              aria-label="固定メモリ"
              name="memories"
              rows={4}
              disabled={interactionLocked}
              defaultValue={memories.join("\n")}
            />
          </label>
          <button type="submit" disabled={interactionLocked}>メモリを保存</button>
        </form>
        <label>
          保存点
          <select aria-label="保存点" defaultValue="" disabled={interactionLocked}>
            <option value="">選択してください</option>
            {snapshots.map((snapshot) => (
              <option key={snapshot.id} value={snapshot.id}>{snapshot.title}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={interactionLocked}
          onClick={(event) => {
            const panel = event.currentTarget.closest("details");
            const id = panel?.querySelector<HTMLSelectElement>('[aria-label="保存点"]')?.value;
            if (id) onRestoreSnapshot?.(id);
          }}
        >
          保存点を復元
        </button>
      </details>

      <form className="chat-composer" onSubmit={submit}>
        <label className="sr-only" htmlFor="chat-message">メッセージ</label>
        <textarea
          id="chat-message"
          aria-label="メッセージ"
          rows={2}
          value={draft}
          disabled={interactionLocked}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="物語の続きを入力…"
        />
        {room.generating ? (
          <button className="stop-action" type="button" onClick={onStop}>停止</button>
        ) : (
          <button className="primary-action" type="submit" disabled={interactionLocked}>送信</button>
        )}
      </form>
      {latest?.status === "blocked" && <p role="alert">この内容には対応できません。</p>}
      {latest?.status === "cancelled" && <p role="status">生成を停止しました。途中までの応答を表示しています。</p>}
      {operationBusy && <p className="action-feedback" role="status">操作中…</p>}
      {operationError && <p className="action-feedback error" role="alert">{operationError}</p>}
    </main>
  );
}

interface ApiRoom {
  id: string;
  title: string;
  modelTier: ModelTier;
  generationState: "idle" | "generating";
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json() as Promise<T>;
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function requestGenerationStop(
  roomId: string,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const response = await fetcher(
    `/api/rooms/${encodeURIComponent(roomId)}/stop`,
    { method: "POST" },
  );
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
}

async function consumeSse(
  response: Response,
  onEvent: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  if (!response.ok || !response.body) throw new Error(`Request failed (${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const result = await reader.read();
    buffer += decoder.decode(result.value, { stream: !result.done });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    if (result.done && buffer.trim()) {
      blocks.push(buffer);
      buffer = "";
    }
    for (const block of blocks) {
      let event = "message";
      let data = "{}";
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) data = line.slice(5).trim();
      }
      onEvent(event, JSON.parse(data) as Record<string, unknown>);
    }
    if (result.done) break;
  }
}

export function ChatPage({ roomId }: { roomId: string }) {
  const [room, setRoom] = useState<ApiRoom>();
  const [modelOptions, setModelOptions] = useState<ModelOption[]>(DEFAULT_MODEL_OPTIONS);
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [memories, setMemories] = useState<string[]>([]);
  const [snapshots, setSnapshots] = useState<Array<{ id: string; title: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [operationBusy, setOperationBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    void apiJson<{ items: ModelOption[] }>("/api/models")
      .then((value) => {
        if (!cancelled && value.items.length > 0) setModelOptions(value.items);
      })
      .catch(() => undefined);
    void Promise.all([
      apiJson<ApiRoom>(`/api/rooms/${encodeURIComponent(roomId)}`),
      apiJson<{ items: ChatMessageView[] }>(`/api/rooms/${encodeURIComponent(roomId)}/messages`),
    ]).then(([loadedRoom, loadedMessages]) => {
      if (cancelled) return;
      setRoom(loadedRoom);
      setMessages(loadedMessages.items);
      void Promise.all([
        apiJson<{ items: Array<{ content: string }> }>(`/api/rooms/${encodeURIComponent(roomId)}/memories`),
        apiJson<{ items: Array<{ id: string; title: string }> }>(`/api/rooms/${encodeURIComponent(roomId)}/snapshots`),
      ]).then(([memoryResult, snapshotResult]) => {
        if (cancelled) return;
        setMemories(memoryResult.items.map((value) => value.content));
        setSnapshots(snapshotResult.items);
      }).catch(() => undefined);
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : "会話を読み込めませんでした");
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [roomId]);

  const runStream = async (url: string, init?: RequestInit, refreshBranch = false) => {
    const controller = new AbortController();
    abortRef.current = controller;
    setRoom((current) => current ? { ...current, generationState: "generating" } : current);
    let assistantId = "";
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      await consumeSse(response, (event, data) => {
        if (event === "meta") {
          if (data.blocked === true) return;
          const userMessageId = String(data.userMessageId ?? "");
          assistantId = String(data.assistantMessageId ?? "");
          const body = init?.body ? JSON.parse(String(init.body)) as { content?: string } : {};
          setMessages((current) => [
            ...current,
            ...(body.content ? [{
              id: userMessageId,
              role: "user" as const,
              content: body.content,
              status: "completed" as const,
            }] : []),
            {
              id: assistantId,
              role: "assistant",
              content: "",
              status: "streaming",
            },
          ]);
        } else if (event === "delta") {
          const delta = String(data.delta ?? "");
          setMessages((current) => current.map((entry) => (
            entry.id === assistantId ? { ...entry, content: entry.content + delta, status: "streaming" } : entry
          )));
        } else if (event === "done") {
          const actualModel = typeof data.actualModel === "string" ? data.actualModel : null;
          setMessages((current) => current.map((entry) => (
            entry.id === assistantId ? { ...entry, status: "completed", actualModel } : entry
          )));
        } else if (event === "blocked" || event === "error") {
          const errorCode = typeof data.code === "string" ? data.code : "generation_failed";
          const actualModel = typeof data.actualModel === "string" ? data.actualModel : null;
          setMessages((current) => {
            if (!assistantId) {
              return [...current, {
                id: `local-${event}-${Date.now()}`,
                role: "assistant",
                content: "",
                status: event === "blocked" ? "blocked" : data.code === "cancelled" ? "cancelled" : "failed",
                errorCode,
                actualModel,
              }];
            }
            return current.map((entry) => (
              entry.id === assistantId
                ? {
                    ...entry,
                    content: event === "blocked" ? "" : entry.content,
                    status: event === "blocked" ? "blocked" : data.code === "cancelled" ? "cancelled" : "failed",
                    errorCode,
                    actualModel,
                  }
                : entry
            ));
          });
        }
      });
      if (refreshBranch) {
        const refreshed = await apiJson<{ items: ChatMessageView[] }>(
          `/api/rooms/${encodeURIComponent(roomId)}/messages`,
        );
        setMessages(refreshed.items);
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(caught instanceof Error ? caught.message : "生成に失敗しました");
      }
    } finally {
      abortRef.current = null;
      setRoom((current) => current ? { ...current, generationState: "idle" } : current);
    }
  };

  const runOperation = (action: () => Promise<unknown> | unknown) => {
    if (operationBusy) return;
    setOperationBusy(true);
    setOperationError(null);
    let result: Promise<unknown> | unknown;
    try {
      result = action();
    } catch (caught) {
      setOperationError(caught instanceof Error ? caught.message : "操作に失敗しました");
      setOperationBusy(false);
      return;
    }
    void Promise.resolve(result)
      .catch((caught) => {
        setOperationError(caught instanceof Error ? caught.message : "操作に失敗しました");
      })
      .finally(() => setOperationBusy(false));
  };

  if (error) return <main className="workspace-state" role="alert"><p>{error}</p></main>;
  if (!room) return <main className="workspace-state"><p>会話を読み込んでいます…</p></main>;

  return (
    <ChatWorkspace
      room={{
        id: room.id,
        title: room.title,
        modelTier: room.modelTier,
        generating: room.generationState === "generating",
      }}
      messages={messages}
      modelOptions={modelOptions}
      suggestions={suggestions}
      memories={memories}
      snapshots={snapshots}
      operationBusy={operationBusy}
      operationError={operationError}
      onSend={(content) => {
        setSuggestions([]);
        void runStream(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content }),
        });
      }}
      onStop={() => {
        abortRef.current?.abort();
        setMessages(cancelStreamingMessages);
        setOperationError(null);
        void requestGenerationStop(roomId)
          .catch((caught) => {
            setOperationError(caught instanceof Error ? caught.message : "停止要求に失敗しました");
          });
      }}
      onRegenerate={(messageId) => {
        void runStream(
          `/api/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}/regenerate`,
          { method: "POST" },
          true,
        );
      }}
      onBranch={(messageId) => {
        runOperation(() => apiJson(`/api/rooms/${encodeURIComponent(roomId)}/branches`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messageId }),
        }).then(() => window.location.reload()));
      }}
      onSnapshot={(messageId) => {
        runOperation(() => apiJson(`/api/rooms/${encodeURIComponent(roomId)}/snapshots`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messageId, title: "保存点" }),
        }));
      }}
      onModelChange={(modelTier) => {
        runOperation(() => apiJson<ApiRoom>(`/api/rooms/${encodeURIComponent(roomId)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelTier }),
        }).then(setRoom));
      }}
      onSuggestions={() => {
        runOperation(() => apiJson<{ suggestions: string[] }>(
          `/api/rooms/${encodeURIComponent(roomId)}/suggestions`,
          { method: "POST" },
        ).then((value) => setSuggestions(value.suggestions)));
      }}
      onEditResend={(messageId, content) => {
        void runStream(`/api/rooms/${encodeURIComponent(roomId)}/branches`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messageId, content }),
        }, true);
      }}
      onSaveMemories={(facts) => {
        runOperation(() => apiJson<{ items: Array<{ content: string }> }>(
          `/api/rooms/${encodeURIComponent(roomId)}/memories`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ facts }),
          },
        ).then((value) => setMemories(value.items.map((memory) => memory.content))));
      }}
      onRestoreSnapshot={(snapshotId) => {
        runOperation(() => apiJson(`/api/rooms/${encodeURIComponent(roomId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
          method: "POST",
        }).then(() => window.location.reload()));
      }}
    />
  );
}
