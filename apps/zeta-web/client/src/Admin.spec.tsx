// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AdminPage, OwnerDashboard } from "./Admin.js";

afterEach(cleanup);

describe("OwnerDashboard", () => {
  test("dashboard・画像・通報・users・characters・auditを表示する", () => {
    render(React.createElement(OwnerDashboard, {
      dashboard: { pendingUploads: 2, openReports: 1, suspendedUsers: 1, activeSessions: 3 },
      users: [{ discordUserId: "user", displayName: "User", suspendedAt: null }],
      characters: [{ id: "character", name: "夜凪", status: "published" }],
      reports: [{ id: "report", status: "open", reason: "確認" }],
      auditLogs: [{ id: "audit", action: "room.view", reason: "調査" }],
      rooms: [{ id: "room", title: "会話", ownerDiscordUserId: "user" }],
      pendingUploads: [],
    }));
    expect(screen.getByRole("heading", { name: "OWNER管理" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "通報" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "ユーザー" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "キャラクター" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "監査ログ" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "モバイルナビゲーション" })).toBeInTheDocument();
  });

  test("conversationは理由入力後にだけgrant要求する", () => {
    const onOpenConversation = vi.fn();
    render(React.createElement(OwnerDashboard, {
      dashboard: { pendingUploads: 0, openReports: 0, suspendedUsers: 0, activeSessions: 0 },
      users: [],
      characters: [],
      reports: [],
      auditLogs: [],
      rooms: [{ id: "room", title: "会話", ownerDiscordUserId: "user" }],
      pendingUploads: [],
      onOpenConversation,
    }));
    fireEvent.click(screen.getByRole("button", { name: "会話を監査" }));
    expect(onOpenConversation).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("閲覧理由"), { target: { value: "通報内容の確認" } });
    fireEvent.click(screen.getByRole("button", { name: "会話を監査" }));
    expect(onOpenConversation).toHaveBeenCalledWith("room", "通報内容の確認");
  });

  test("管理操作失敗を画面へ通知して再操作できる", async () => {
    render(React.createElement(OwnerDashboard, {
      dashboard: { pendingUploads: 0, openReports: 0, suspendedUsers: 0, activeSessions: 0 },
      users: [],
      characters: [],
      reports: [],
      auditLogs: [],
      rooms: [{ id: "room", title: "会話", ownerDiscordUserId: "user" }],
      pendingUploads: [],
      onOpenConversation: async () => {
        throw new Error("監査要求に失敗しました");
      },
    }));
    fireEvent.change(screen.getByLabelText("閲覧理由"), { target: { value: "確認" } });
    fireEvent.click(screen.getByRole("button", { name: "会話を監査" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("監査要求に失敗しました");
    expect(screen.getByRole("button", { name: "会話を監査" })).not.toBeDisabled();
  });

  test("pending画像は理由入力後に承認・却下・削除できる", () => {
    const onReviewUpload = vi.fn();
    render(React.createElement(OwnerDashboard, {
      dashboard: { pendingUploads: 1, openReports: 0, suspendedUsers: 0, activeSessions: 0 },
      users: [],
      characters: [],
      reports: [],
      auditLogs: [],
      rooms: [],
      pendingUploads: [{ id: "asset", originalFilename: "portrait.png" }],
      onReviewUpload,
    }));
    expect(screen.getByRole("img", { name: "portrait.png" })).toHaveAttribute("src", "/api/assets/asset");
    fireEvent.change(screen.getByLabelText("審査理由"), { target: { value: "問題なし" } });
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    expect(onReviewUpload).toHaveBeenCalledWith("asset", "approve", "問題なし");
  });

  test("0件の管理一覧へempty stateを表示する", () => {
    render(React.createElement(OwnerDashboard, {
      dashboard: { pendingUploads: 0, openReports: 0, suspendedUsers: 0, activeSessions: 0 },
      users: [],
      characters: [],
      reports: [],
      auditLogs: [],
      rooms: [],
      pendingUploads: [],
    }));
    expect(screen.getByText("未処理の通報はありません。")).toBeInTheDocument();
    expect(screen.getByText("停止・確認対象のユーザーはありません。")).toBeInTheDocument();
    expect(screen.getByText("審査待ちの画像はありません。")).toBeInTheDocument();
  });
});

describe("AdminPage states", () => {
  test("非OWNERの403を一般エラーと区別して表示する", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 403 })));
    render(React.createElement(AdminPage));
    expect(await screen.findByRole("heading", { name: "OWNER権限が必要です" })).toBeInTheDocument();
    expect(screen.getByText("403")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
