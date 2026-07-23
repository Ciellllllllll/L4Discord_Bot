// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { ChatPage, ChatWorkspace } from "./Chat.js";

afterEach(cleanup);

describe("ChatWorkspace", () => {
  test("stream中のdelta表示、停止、再生成、分岐、snapshot、model切替を操作できる", () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    const onRegenerate = vi.fn();
    const onBranch = vi.fn();
    const onSnapshot = vi.fn();
    const onModelChange = vi.fn();
    const onSuggestions = vi.fn();
    const onEditResend = vi.fn();
    const onSaveMemories = vi.fn();
    const onRestoreSnapshot = vi.fn();
    const { rerender } = render(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "flash", generating: true },
      messages: [
        { id: "user", role: "user", content: "こんばんは", status: "completed" },
        { id: "assistant", role: "assistant", content: "こん", status: "streaming" },
      ],
      onSend,
      onStop,
      onRegenerate,
      onBranch,
      onSnapshot,
      onModelChange,
      onSuggestions,
      memories: ["成人の旅人"],
      snapshots: [{ id: "snapshot", title: "保存点" }],
      onEditResend,
      onSaveMemories,
      onRestoreSnapshot,
    }));

    expect(screen.getByText("こん")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "再生成" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "ここから分岐" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "スナップショット" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    rerender(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "flash", generating: false },
      messages: [
        { id: "user", role: "user", content: "こんばんは", status: "completed" },
        { id: "assistant", role: "assistant", content: "こん", status: "completed" },
      ],
      onSend,
      onStop,
      onRegenerate,
      onBranch,
      onSnapshot,
      onModelChange,
      onSuggestions,
      memories: ["成人の旅人"],
      snapshots: [{ id: "snapshot", title: "保存点" }],
      onEditResend,
      onSaveMemories,
      onRestoreSnapshot,
    }));
    fireEvent.click(screen.getByRole("button", { name: "再生成" }));
    fireEvent.click(screen.getByRole("button", { name: "ここから分岐" }));
    fireEvent.click(screen.getByRole("button", { name: "スナップショット" }));
    fireEvent.change(screen.getByLabelText("モデル"), { target: { value: "pro" } });
    fireEvent.click(screen.getByRole("button", { name: "発話候補" }));
    fireEvent.click(screen.getByRole("button", { name: "編集して再送" }));
    fireEvent.change(screen.getByLabelText("編集内容"), { target: { value: "編集済み" } });
    fireEvent.click(screen.getByRole("button", { name: "編集を送信" }));
    fireEvent.change(screen.getByLabelText("固定メモリ"), { target: { value: "成人\n青い鍵" } });
    fireEvent.click(screen.getByRole("button", { name: "メモリを保存" }));
    fireEvent.change(screen.getByLabelText("保存点"), { target: { value: "snapshot" } });
    fireEvent.click(screen.getByRole("button", { name: "保存点を復元" }));
    expect(onStop).toHaveBeenCalled();
    expect(onRegenerate).toHaveBeenCalledWith("assistant");
    expect(onBranch).toHaveBeenCalled();
    expect(onSnapshot).toHaveBeenCalled();
    expect(onModelChange).toHaveBeenCalledWith("pro");
    expect(onSuggestions).toHaveBeenCalled();
    expect(onEditResend).toHaveBeenCalledWith("user", "編集済み");
    expect(onSaveMemories).toHaveBeenCalledWith(["成人", "青い鍵"]);
    expect(onRestoreSnapshot).toHaveBeenCalledWith("snapshot");
  });

  test("mobile composerで送信しsuggestionは自動投稿されない", () => {
    const onSend = vi.fn();
    render(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "flash", generating: false },
      messages: [],
      suggestions: ["続きを聞く", "周囲を見る", "名前を尋ねる"],
      onSend,
    }));
    expect(screen.getByRole("button", { name: "続きを聞く" })).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("メッセージ"), { target: { value: "進みます" } });
    fireEvent.click(screen.getByRole("button", { name: "送信" }));
    expect(onSend).toHaveBeenCalledWith("進みます");
  });

  test("補助操作中はcomposer・memory・snapshotを無効化するが停止は可能", () => {
    const onStop = vi.fn();
    const { rerender } = render(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "flash", generating: false },
      messages: [],
      memories: ["成人"],
      snapshots: [{ id: "snapshot", title: "保存点" }],
      operationBusy: true,
    }));
    expect(screen.getByLabelText("メッセージ")).toBeDisabled();
    expect(screen.getByRole("button", { name: "送信" })).toBeDisabled();
    expect(screen.getByLabelText("固定メモリ")).toBeDisabled();
    expect(screen.getByRole("button", { name: "メモリを保存" })).toBeDisabled();
    expect(screen.getByLabelText("保存点")).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存点を復元" })).toBeDisabled();

    rerender(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "flash", generating: true },
      messages: [],
      operationBusy: true,
      onStop,
    }));
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onStop).toHaveBeenCalled();
  });

  test("cancelled状態を日本語で通知する", () => {
    render(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "flash", generating: false },
      messages: [{
        id: "assistant",
        role: "assistant",
        content: "途中まで",
        status: "cancelled",
        errorCode: "cancelled",
      }],
    }));

    expect(screen.getByRole("status")).toHaveTextContent("生成を停止しました");
    expect(screen.getByText("キャンセル済み")).toBeInTheDocument();
  });

  test("保存済みのローカルモデルが利用不可なら選択値を保持して警告する", () => {
    render(React.createElement(ChatWorkspace, {
      room: { id: "room", title: "夜の物語", modelTier: "sniffy", generating: false },
      messages: [],
      modelOptions: [
        { key: "flash", label: "Flash", provider: "deepseek" },
        { key: "pro", label: "Pro", provider: "deepseek" },
      ],
    }));

    expect(screen.getByLabelText("モデル")).toHaveValue("sniffy");
    expect(screen.getByRole("option", { name: "SniffyOtter 7B（現在利用不可）" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("ローカルモデルを利用できません");
  });

  test("停止操作はstreaming中の応答をcancelledへ即時遷移する", async () => {
    const { cancelStreamingMessages } = await import("./Chat.js");
    expect(cancelStreamingMessages([
      { id: "user", role: "user", content: "続けて", status: "completed" },
      { id: "assistant", role: "assistant", content: "途中", status: "streaming" },
    ])).toEqual([
      { id: "user", role: "user", content: "続けて", status: "completed" },
      {
        id: "assistant",
        role: "assistant",
        content: "途中",
        status: "cancelled",
        errorCode: "cancelled",
      },
    ]);
  });
});

describe("ChatPage API integration", () => {
  test("model APIで利用可能なSniffyOtterを表示しルームへ保存する", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/api/models") {
        return new Response(JSON.stringify({
          items: [
            { key: "flash", label: "Flash", provider: "deepseek" },
            { key: "pro", label: "Pro", provider: "deepseek" },
            { key: "sniffy", label: "SniffyOtter 7B（ローカル）", provider: "ollama" },
          ],
        }), { status: 200 });
      }
      if (url === "/api/rooms/room") {
        if (init?.method === "PATCH") {
          return new Response(JSON.stringify({
            id: "room",
            title: "夜の物語",
            modelTier: "sniffy",
            generationState: "idle",
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          id: "room",
          title: "夜の物語",
          modelTier: "flash",
          generationState: "idle",
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(React.createElement(ChatPage, { roomId: "room" }));

    expect(await screen.findByRole("option", { name: "SniffyOtter 7B（ローカル）" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("モデル"), { target: { value: "sniffy" } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/rooms/room",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ modelTier: "sniffy" }),
      }),
    ));
    expect(screen.getByLabelText("モデル")).toHaveValue("sniffy");
    vi.unstubAllGlobals();
  });

  test("room/messagesを読み込みSSE deltaを画面へ反映する", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/api/rooms/room") {
        return new Response(JSON.stringify({
          id: "room",
          title: "夜の物語",
          modelTier: "flash",
          generationState: "idle",
        }), { status: 200 });
      }
      if (url === "/api/rooms/room/messages" && !init?.method) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/rooms/room/messages" && init?.method === "POST") {
        return new Response([
          'event: meta\ndata: {"userMessageId":"user","assistantMessageId":"assistant"}',
          "",
          'event: delta\ndata: {"delta":"こんばんは"}',
          "",
          'event: done\ndata: {"actualModel":"deepseek-v4-flash"}',
          "",
        ].join("\n"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(null, { status: 404 });
    }));
    render(React.createElement(ChatPage, { roomId: "room" }));
    expect(await screen.findByRole("heading", { name: "夜の物語" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("メッセージ"), { target: { value: "進む" } });
    fireEvent.click(screen.getByRole("button", { name: "送信" }));
    await waitFor(() => expect(screen.getByText("こんばんは")).toBeInTheDocument());
    vi.unstubAllGlobals();
  });

  test("blocked eventで受信済みpartialを画面から消す", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/api/rooms/room") {
        return new Response(JSON.stringify({
          id: "room", title: "夜の物語", modelTier: "flash", generationState: "idle",
        }), { status: 200 });
      }
      if (url === "/api/rooms/room/messages" && !init?.method) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/rooms/room/messages" && init?.method === "POST") {
        return new Response([
          'event: meta\ndata: {"userMessageId":"user","assistantMessageId":"assistant"}',
          "",
          'event: delta\ndata: {"delta":"未成年との"}',
          "",
          'event: blocked\ndata: {"code":"content_blocked"}',
          "",
        ].join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }));
    render(React.createElement(ChatPage, { roomId: "room" }));
    await screen.findByRole("heading", { name: "夜の物語" });
    fireEvent.change(screen.getByLabelText("メッセージ"), { target: { value: "進む" } });
    fireEvent.click(screen.getByRole("button", { name: "送信" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("対応できません"));
    expect(screen.queryByText("未成年との")).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  test("補助操作APIの失敗を未処理rejectionにせず通知する", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/api/rooms/room") {
        if (init?.method === "PATCH") return new Response(null, { status: 500 });
        return new Response(JSON.stringify({
          id: "room", title: "夜の物語", modelTier: "flash", generationState: "idle",
        }), { status: 200 });
      }
      if (url === "/api/rooms/room/messages") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }));
    render(React.createElement(ChatPage, { roomId: "room" }));
    await screen.findByRole("heading", { name: "夜の物語" });
    fireEvent.change(screen.getByLabelText("モデル"), { target: { value: "pro" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Request failed (500)");
    vi.unstubAllGlobals();
  });

  test("pending補助操作後に生成状態へ遷移しても停止POSTを送る", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const { requestGenerationStop } = await import("./Chat.js");
    const pendingOperation = vi.fn(() => new Promise<void>(() => undefined));
    function BusyStopHarness() {
      const [busy, setBusy] = React.useState(false);
      const [generating, setGenerating] = React.useState(false);
      return React.createElement(React.Fragment, null,
        React.createElement("button", {
          type: "button",
          onClick: () => {
            setBusy(true);
            void pendingOperation();
          },
        }, "補助操作を開始"),
        React.createElement("button", {
          type: "button",
          onClick: () => setGenerating(true),
        }, "生成状態へ遷移"),
        React.createElement(ChatWorkspace, {
          room: { id: "room", title: "夜の物語", modelTier: "flash", generating },
          messages: [],
          operationBusy: busy,
          onStop: () => void requestGenerationStop("room", fetcher),
        }),
      );
    }
    render(React.createElement(BusyStopHarness));
    fireEvent.click(screen.getByRole("button", { name: "補助操作を開始" }));
    expect(pendingOperation).toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("操作中");
    fireEvent.click(screen.getByRole("button", { name: "生成状態へ遷移" }));
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(fetcher).toHaveBeenCalledWith("/api/rooms/room/stop", { method: "POST" });
  });
});
