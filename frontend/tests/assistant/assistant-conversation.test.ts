import { describe, expect, it } from "vitest";

import {
  assistantFollowUp,
  buildAssistantHistory,
} from "@/lib/assistant/conversation";
import {
  assistantDisplayText,
  resolveOfflineAssistantReply,
} from "@/lib/assistant/page-guides";
import type { AssistantMessage } from "@/types/assistant";

describe("assistant display text", () => {
  it.each([
    ["Mở / help-support.", "Mở Trợ giúp & hỗ trợ."],
    ["Tìm mục help-support.", "Tìm mục Trợ giúp & hỗ trợ."],
    ["Xem trang `book-scanner`.", "Xem trang Quét sách giấy."],
    [
      "Xem /reports và /reports/difficult-words.",
      "Xem Báo cáo tiến bộ và Từ cần luyện.",
    ],
    ["Quay lại / để bắt đầu.", "Quay lại Trang chủ để bắt đầu."],
    ["Dùng 4G / Wi-Fi.", "Dùng 4G / Wi-Fi."],
    ["Xem /sessions/<sessionId>/report.", "Xem Lịch sử buổi đọc."],
    ["Trợ giúp(/help-support)", "Trợ giúp"],
    ["Đọc [tại đây](/help-support?src=nav#contact).", "Đọc tại đây."],
    ["Xem viread.example/help-support?src=nav.", "Xem Trợ giúp & hỗ trợ."],
    ["Xem HTTPS://viread.example/help-support.", "Xem Trợ giúp & hỗ trợ."],
    [
      "https://viread.example/sessions/user-15/report?x=private",
      "Lịch sử buổi đọc",
    ],
    ["Mở /unknown/:personId/preview?hidden=1.", "Mở ViRead."],
    [
      "Dùng Micro / Camera, ảnh/PDF, 1/2, 20/12/2026.",
      "Dùng Micro / Camera, ảnh/PDF, 1/2, 20/12/2026.",
    ],
  ])("formats %s", (source, expected) => {
    const text = assistantDisplayText(source, "vi", "parent");
    expect(text).toBe(expected);
    expect(assistantDisplayText(text, "vi", "parent")).toBe(text);
  });

  it("uses localized page names only in the correct workspace", () => {
    expect(assistantDisplayText("/help-support", "en", "parent")).toBe(
      "Help & Support",
    );
    expect(assistantDisplayText("/admin/health", "vi", "parent")).toBe(
      "ViRead",
    );
    expect(assistantDisplayText("/admin/*", "en", "public")).toBe("ViRead");
  });
});

describe("assistant conversation", () => {
  it("provides the correct help and feedback destination without displaying an address offline", () => {
    for (const question of [
      "Trợ giúp ở đâu?",
      "Gửi phản hồi như thế nào?",
      "/ help-support",
    ]) {
      const result = resolveOfflineAssistantReply(
        question,
        "/dashboard",
        "vi",
        "medium",
      );
      expect(result.reply).toContain("Gửi phản hồi");
      expect(result.reply).not.toContain("/help-support");
      expect(result.navigation_offer).toMatchObject({
        href: "/help-support",
        requires_child_selection: false,
      });
    }
    const blocked = resolveOfflineAssistantReply(
      "Mở /help-support",
      "/login",
      "vi",
      "low",
    );
    expect(blocked.navigation_offer).toBeNull();
    const reporting = resolveOfflineAssistantReply(
      "Báo lỗi sách",
      "/dashboard",
      "vi",
      "low",
    );
    expect(reporting.navigation_offer?.href).toBe("/book-reports");
  });
  const thread: AssistantMessage[] = [
    { id: "1", role: "user", content: "Quét sách giấy" },
    { id: "2", role: "assistant", content: "Cách quét sách" },
    { id: "3", role: "user", content: "Tóm tắt giúp mình" },
    { id: "4", role: "assistant", content: "Bản tóm tắt" },
    { id: "5", role: "user", content: "Chi tiết hơn" },
    { id: "6", role: "assistant", content: "Chi tiết" },
  ];

  it("keeps the topic even when all recent questions are follow-ups on a slow connection", () => {
    const history = buildAssistantHistory(thread, "Mở ở đâu?", "low");
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual({ role: "user", content: "Quét sách giấy" });
    expect(
      resolveOfflineAssistantReply(
        "Mở ở đâu?",
        "/dashboard",
        "vi",
        "low",
        history,
      ).navigation_offer?.href,
    ).toBe("/book-scanner");
    expect(assistantFollowUp("Mở báo cáo ở đâu?")).toBeNull();
    expect(assistantFollowUp("Bạn ơi, mở ở đâu vậy?")).toBe("navigate");
  });

  it("replays only the history before the original question and stops at a guard", () => {
    const before = buildAssistantHistory(
      thread,
      "Tóm tắt giúp mình",
      "high",
      "4",
    );
    expect(before.map((t) => t.content)).toEqual([
      "Quét sách giấy",
      "Cách quét sách",
    ]);
    expect(
      buildAssistantHistory(thread, "Tóm tắt giúp mình", "high", "missing"),
    ).toEqual([]);
    const afterGuard: AssistantMessage[] = [
      ...thread,
      {
        id: "7",
        role: "assistant",
        providerId: "viread_domain_guard",
        content: "Ngoài phạm vi",
      },
      { id: "8", role: "user", content: "Tóm tắt" },
      {
        id: "9",
        role: "assistant",
        liveGrounded: true,
        content: "Số liệu riêng",
      },
    ];
    expect(buildAssistantHistory(afterGuard, "Ở đâu?", "high")).toEqual([
      { role: "user", content: "Tóm tắt" },
    ]);
  });

  it("gives the scanner's actual steps offline, while keeping comparison and permission help distinct", () => {
    const question = "Làm sao quét sách giấy bằng camera?";
    const answer = resolveOfflineAssistantReply(
      question,
      "/dashboard",
      "vi",
      "high",
    );
    expect(answer.reply).toContain("Bật camera để quét");
    expect(answer.reply).toContain("Chụp & Quét ngay");
    expect(answer.reply).toMatch(/\n1\. .+\n2\. .+\n3\. /);
    expect(answer.reply).not.toContain("Smart Studio");
    const short = resolveOfflineAssistantReply(
      "Tóm tắt",
      "/dashboard",
      "vi",
      "low",
      [{ role: "user", content: question }],
    );
    expect(short.reply).toContain("Chụp & Quét ngay");
    expect(short.reply.length).toBeLessThan(answer.reply.length);
    const english = resolveOfflineAssistantReply(
      "How do I scan a paper book?",
      "/dashboard",
      "en",
      "medium",
    );
    expect(english.reply).toContain("Capture & Scan now");
    const comparison = resolveOfflineAssistantReply(
      "Khác nhau giữa Quét sách và Sách của tôi?",
      "/dashboard",
      "vi",
      "high",
    );
    expect(comparison.reply).toContain("Sách của tôi");
    const permissions = resolveOfflineAssistantReply(
      "Camera không mở được khi quét sách",
      "/book-scanner",
      "vi",
      "high",
    );
    expect(permissions.reply).toContain("Cho phép");
  });
  it.each([
    [
      "Làm sao xem sách tôi vừa quét xong?",
      "vi",
      "Lưu vào Sách của tôi",
      "Đã lưu vào Sách của tôi!",
    ],
    [
      "Where are my newly scanned books?",
      "en",
      "Save to My Books",
      "Saved to My Books!",
    ],
    [
      "Tôi quét xong nhưng chưa lưu",
      "vi",
      "Lưu vào Sách của tôi",
      "Đã lưu vào Sách của tôi!",
    ],
    [
      "Tôi quét xong và đã lưu",
      "vi",
      "Lưu vào Sách của tôi",
      "Đã lưu vào Sách của tôi!",
    ],
  ])(
    "gives conditional scan-save guidance for %s",
    (question, locale, save, success) => {
      const answer = resolveOfflineAssistantReply(
        question,
        "/studio/tasks",
        locale,
        "high",
      );
      expect(answer.reply).toContain(save);
      expect(answer.reply).toContain(success);
      expect(answer.reply).toMatch(locale === "vi" ? /Nếu/ : /If/);
      expect(answer.live_grounded).toBe(false);
      expect(answer.quick_actions.map((action) => action.href)).toEqual([
        "/book-scanner",
        "/my-books",
      ]);
    },
  );
});
