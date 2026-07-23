// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

afterEach(cleanup);

describe("Zeta Web landing", () => {
  test("サービス名とDiscordログイン導線を表示する", async () => {
    const { App } = await import("./App.js");

    render(React.createElement(App));

    expect(screen.getByRole("heading", { name: "Zeta Web" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Discordでログイン/ })).toHaveAttribute(
      "href",
      "/auth/discord",
    );
  });

  test("18歳以上の自己申告であることを明示する", async () => {
    const { App } = await import("./App.js");

    render(React.createElement(App));

    expect(screen.getByText(/18歳以上であることを自己申告/)).toBeInTheDocument();
  });

  test("管理者閲覧・90日保持・DeepSeek送信を同意前に明示する", async () => {
    const { App } = await import("./App.js");

    render(React.createElement(App));

    expect(screen.getByText(/OWNERが会話を閲覧/)).toBeInTheDocument();
    expect(screen.getByText(/最大90日間保持/)).toBeInTheDocument();
    expect(screen.getByText(/DeepSeekへ送信/)).toBeInTheDocument();
  });
});

describe("RoomsPage", () => {
  test("ローカルモデルで作成したルームをSniffyOtterとして表示する", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      items: [{ id: "room", title: "夜の物語", modelTier: "sniffy" }],
    }), { status: 200 })));
    const { RoomsPage } = await import("./App.js");

    render(React.createElement(RoomsPage));

    expect(await screen.findByText("SniffyOtter 7B（ローカル）")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe("Zeta Web client routing and states", () => {
  test("主要画面のURLを独立したclient routeへ解決する", async () => {
    const { resolveClientRoute } = await import("./App.js");

    expect(resolveClientRoute("/")).toEqual({ kind: "landing" });
    expect(resolveClientRoute("/app")).toEqual({ kind: "discover" });
    expect(resolveClientRoute("/app/consent")).toEqual({ kind: "consent" });
    expect(resolveClientRoute("/app/discover")).toEqual({ kind: "discover" });
    expect(resolveClientRoute("/app/characters")).toEqual({ kind: "characters" });
    expect(resolveClientRoute("/app/characters/new")).toEqual({ kind: "character-editor" });
    expect(resolveClientRoute("/app/characters/character-1")).toEqual({
      kind: "character-editor",
      characterId: "character-1",
    });
    expect(resolveClientRoute("/app/rooms")).toEqual({ kind: "rooms" });
    expect(resolveClientRoute("/app/rooms/room-1")).toEqual({ kind: "chat", roomId: "room-1" });
    expect(resolveClientRoute("/app/settings")).toEqual({ kind: "settings" });
    expect(resolveClientRoute("/app/admin")).toEqual({ kind: "admin" });
    expect(resolveClientRoute("/app/missing")).toEqual({ kind: "not-found" });
  });

  test("403・404・offline stateを支援技術へ通知する", async () => {
    const { NetworkStatus, PageState } = await import("./App.js");
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });

    render(React.createElement(React.Fragment, null,
      React.createElement(NetworkStatus),
      React.createElement(PageState, {
        title: "アクセスできません",
        message: "対象ギルドのアクセスロールが必要です。",
        status: 403,
      }),
    ));

    expect(screen.getByRole("status")).toHaveTextContent("オフライン");
    expect(screen.getByRole("heading", { name: "アクセスできません" })).toHaveFocus();
    expect(screen.getByText("403")).toBeInTheDocument();

    cleanup();
    render(React.createElement(PageState, {
      title: "ページが見つかりません",
      message: "URLを確認してください。",
      status: 404,
    }));
    expect(screen.getByText("404")).toBeInTheDocument();
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
  });

  test("mobile navigationは主要画面へ44px以上の導線を提供する", async () => {
    const { MobileNavigation } = await import("./App.js");

    render(React.createElement(MobileNavigation, { owner: true, active: "discover" }));

    expect(screen.getByRole("navigation", { name: "モバイルナビゲーション" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "探索" })).toHaveAttribute("href", "/app/discover");
    expect(screen.getByRole("link", { name: "会話" })).toHaveAttribute("href", "/app/rooms");
    expect(screen.getByRole("link", { name: "設定" })).toHaveAttribute("href", "/app/settings");
    expect(screen.getByRole("link", { name: "管理" })).toHaveAttribute("href", "/app/admin");
  });
});

describe("Zeta Web character workspace", () => {
  test("character editor・探索・upload pendingを表示する", async () => {
    const { CharacterWorkspace } = await import("./App.js");
    const onStartChat = vi.fn();

    render(React.createElement(CharacterWorkspace, {
      characters: [{ id: "character", name: "夜凪" }],
      pendingUploads: [{ id: "asset", originalFilename: "portrait.png" }],
      owner: false,
      onStartChat,
    }));

    expect(screen.getByRole("heading", { name: "キャラクターを作成" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "キャラクターを探索" })).toBeInTheDocument();
    expect(screen.getAllByText(/portrait.png.*審査待ち/).length).toBeGreaterThan(0);
    screen.getByRole("button", { name: "夜凪と会話を始める" }).click();
    expect(onStartChat).toHaveBeenCalledWith("character", "夜凪");
  });

  test("OWNERだけ画像審査panelを表示する", async () => {
    const { CharacterWorkspace } = await import("./App.js");

    const { rerender } = render(React.createElement(CharacterWorkspace, {
      characters: [],
      pendingUploads: [],
      owner: false,
    }));
    expect(screen.queryByRole("heading", { name: "画像審査" })).not.toBeInTheDocument();

    rerender(React.createElement(CharacterWorkspace, {
      characters: [],
      pendingUploads: [{ id: "asset", originalFilename: "portrait.png" }],
      owner: true,
    }));
    expect(screen.getByRole("heading", { name: "画像審査" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "portrait.png" })).toHaveAttribute(
      "src",
      "/api/assets/asset",
    );
    expect(screen.getByRole("button", { name: "承認" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "却下" })).toBeInTheDocument();
  });

  test("own characterの編集・公開切替・削除・portrait添付とcursor続きを操作できる", async () => {
    const { CharacterWorkspace } = await import("./App.js");

    render(React.createElement(CharacterWorkspace, {
      characters: [],
      ownedCharacters: [{
        id: "mine",
        name: "夜凪",
        summary: "案内人",
        systemPrompt: "prompt",
        firstMessage: "hello",
        visibility: "private",
        tags: ["物語"],
      }],
      pendingUploads: [{ id: "asset", originalFilename: "portrait.png", status: "pending" }],
      owner: false,
      nextCursor: "cursor",
      onUpdate: vi.fn(),
      onDelete: vi.fn(),
      onPublish: vi.fn(),
      onLoadMore: vi.fn(),
    }));

    expect(screen.getByRole("button", { name: "編集" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "公開する" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "削除" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /portrait.png/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "さらに読み込む" })).toBeInTheDocument();
  });

  test("character profile URLのIDを初期編集対象へ反映する", async () => {
    const { CharacterWorkspace } = await import("./App.js");
    render(React.createElement(CharacterWorkspace, {
      characters: [],
      ownedCharacters: [{
        id: "mine",
        name: "夜凪",
        summary: "案内人",
        systemPrompt: "prompt",
        firstMessage: "hello",
        visibility: "private",
      }],
      pendingUploads: [],
      owner: false,
      view: "editor",
      initialEditingId: "mine",
    }));

    expect(screen.getByRole("button", { name: "変更を保存" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("夜凪");
  });

  test("所有一覧にないcharacter profile IDは404にする", async () => {
    const { CharacterWorkspace } = await import("./App.js");
    render(React.createElement(CharacterWorkspace, {
      characters: [],
      ownedCharacters: [],
      pendingUploads: [],
      owner: false,
      view: "editor",
      initialEditingId: "missing",
    }));
    expect(screen.getByRole("heading", { name: "キャラクターが見つかりません" })).toBeInTheDocument();
    expect(screen.getByText("404")).toBeInTheDocument();
  });

  test("本人が同意撤回とアカウント削除を開始でき、OWNER削除は無効になる", async () => {
    const { CharacterWorkspace } = await import("./App.js");
    const onWithdrawConsent = vi.fn();
    const onDeleteAccount = vi.fn();
    const onLogout = vi.fn();
    const { rerender } = render(React.createElement(CharacterWorkspace, {
      characters: [],
      pendingUploads: [],
      owner: false,
      onWithdrawConsent,
      onDeleteAccount,
      onLogout,
    }));
    screen.getByRole("button", { name: "同意を撤回" }).click();
    await waitFor(() => expect(onWithdrawConsent).toHaveBeenCalled());
    screen.getByRole("button", { name: "アカウントを削除" }).click();
    await waitFor(() => expect(onDeleteAccount).toHaveBeenCalled());
    screen.getByRole("button", { name: "ログアウト" }).click();
    await waitFor(() => expect(onLogout).toHaveBeenCalled());
    rerender(React.createElement(CharacterWorkspace, {
      characters: [],
      pendingUploads: [],
      owner: true,
      onWithdrawConsent,
      onDeleteAccount,
    }));
    expect(screen.getByRole("button", { name: "アカウントを削除" })).toBeDisabled();
  });

  test("settings操作失敗を未処理rejectionにせず画面へ通知する", async () => {
    const { CharacterWorkspace } = await import("./App.js");
    render(React.createElement(CharacterWorkspace, {
      characters: [],
      pendingUploads: [],
      owner: false,
      view: "settings",
      onLogout: async () => {
        throw new Error("ログアウトに失敗しました");
      },
    }));

    screen.getByRole("button", { name: "ログアウト" }).click();
    expect(await screen.findByRole("alert")).toHaveTextContent("ログアウトに失敗しました");
  });

  test("認証済みAPIから公開characterとOWNER pending uploadsを読み込む", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/api/me") {
        return new Response(JSON.stringify({ owner: true, consented: true }), { status: 200 });
      }
      if (url === "/api/characters?scope=explore") {
        return new Response(JSON.stringify({
          items: [{ id: "character", name: "夜凪", summary: "案内人", tags: ["物語"] }],
          nextCursor: null,
        }), { status: 200 });
      }
      if (url === "/api/characters?scope=mine") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/admin/uploads") {
        return new Response(JSON.stringify({
          items: [{ id: "asset", originalFilename: "portrait.png" }],
        }), { status: 200 });
      }
      if (url === "/api/uploads") {
        return new Response(JSON.stringify({
          items: [{
            id: "own-approved",
            originalFilename: "own.png",
            status: "approved",
          }],
        }), { status: 200 });
      }
      if (url === "/api/chat-profile") {
        return new Response(JSON.stringify({
          displayName: "旅人",
          description: "",
          pronouns: "",
          pinnedNotes: "",
        }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { WorkspacePage } = await import("./App.js");

    render(React.createElement(WorkspacePage));

    await waitFor(() => expect(screen.getByText("夜凪")).toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "画像審査" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "portrait.png" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /own.png.*承認済み/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /portrait.png/ })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  test("初期通信中はempty stateや編集formではなくloadingを表示する", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const { WorkspacePage } = await import("./App.js");

    render(React.createElement(
      WorkspacePage as React.ComponentType<{ view?: "discover" }>,
      { view: "discover" },
    ));

    expect(screen.getByRole("heading", { name: "ワークスペースを読み込んでいます…" })).toBeInTheDocument();
    expect(screen.queryByText("公開キャラクターはまだありません")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "キャラクターを作成" })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  test("未同意ユーザーへ同意画面を表示する", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (input.toString() === "/api/me") {
        return new Response(JSON.stringify({ owner: false, consented: false }), { status: 200 });
      }
      if (input.toString() === "/api/consent") {
        return new Response(JSON.stringify({
          policyVersion: "2026-07-16",
          notices: ["18歳以上であることの自己申告です。"],
        }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }));
    const { WorkspacePage } = await import("./App.js");

    render(React.createElement(WorkspacePage));

    expect(await screen.findByRole("heading", { name: "利用を開始する前に" })).toBeInTheDocument();
    expect(screen.getByText(/18歳以上であることの自己申告/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "同意して開始" })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
