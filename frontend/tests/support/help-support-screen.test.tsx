import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HelpSupportScreen } from "@/components/support/help-support-screen";
import {
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";

const { submitFeedbackMock } = vi.hoisted(() => ({
  submitFeedbackMock: vi.fn(),
}));

vi.mock("@/lib/api/support-service", () => ({
  createSupportService: () => ({ submitFeedback: submitFeedbackMock }),
  SupportFeedbackError: class SupportFeedbackError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

describe("HelpSupportScreen", () => {
  beforeEach(() => {
    submitFeedbackMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens device checks instead of the legacy child selection redirect", () => {
    render(withAuthFixture(<HelpSupportScreen />, createAuthServiceFixture()));
    expect(
      screen.getByRole("link", { name: "Kiểm tra thiết bị" }),
    ).toHaveAttribute("href", "/device-permissions/check");
  });

  it("prefills the parent's email and clears the message after an accepted submission", async () => {
    const user = userEvent.setup();
    submitFeedbackMock.mockResolvedValue({
      accepted: true,
      delivery_status: "accepted_by_smtp",
      detail: "SMTP accepted",
    });

    render(withAuthFixture(<HelpSupportScreen />, createAuthServiceFixture()));

    expect(
      screen.getByRole("link", { name: "vireadforyou@gmail.com" }),
    ).toHaveAttribute("href", "mailto:vireadforyou@gmail.com");

    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));
    const subject = screen.getByRole("textbox", { name: "Tiêu đề" });
    const message = screen.getByRole("textbox", { name: "Nội dung" });
    const contactEmail = screen.getByRole("textbox", { name: "Email liên hệ" });

    await waitFor(() => expect(contactEmail).toHaveValue("parent@example.com"));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Loại yêu cầu" }),
      "account_support",
    );
    await user.type(subject, "Không thể cập nhật hồ sơ");
    await user.type(message, "Tôi gặp lỗi khi lưu thông tin phụ huynh.");

    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));

    await waitFor(() =>
      expect(submitFeedbackMock).toHaveBeenCalledWith({
        category: "account_support",
        subject: "Không thể cập nhật hồ sơ",
        message: "Tôi gặp lỗi khi lưu thông tin phụ huynh.",
        contact_email: "parent@example.com",
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "đã tiếp nhận phản hồi",
    );
    expect(subject).toHaveValue("");
    expect(message).toHaveValue("");
    expect(contactEmail).toHaveValue("parent@example.com");
  });

  it("preserves entered values when feedback submission fails", async () => {
    const user = userEvent.setup();
    submitFeedbackMock.mockRejectedValue(new Error("Temporary error"));

    render(withAuthFixture(<HelpSupportScreen />, createAuthServiceFixture()));

    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));
    const subject = screen.getByRole("textbox", { name: "Tiêu đề" });
    const message = screen.getByRole("textbox", { name: "Nội dung" });
    const contactEmail = screen.getByRole("textbox", { name: "Email liên hệ" });

    await waitFor(() => expect(contactEmail).toHaveValue("parent@example.com"));
    await user.type(subject, "Không nhận được mã");
    await user.type(message, "Vui lòng kiểm tra giúp.");
    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Chưa gửi được phản hồi",
    );
    expect(subject).toHaveValue("Không nhận được mã");
    expect(message).toHaveValue("Vui lòng kiểm tra giúp.");
  });

  it("rejects whitespace-only required content without calling the API", async () => {
    const user = userEvent.setup();

    render(withAuthFixture(<HelpSupportScreen />, createAuthServiceFixture()));

    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));
    const subject = screen.getByRole("textbox", { name: "Tiêu đề" });
    const message = screen.getByRole("textbox", { name: "Nội dung" });
    const contactEmail = screen.getByRole("textbox", { name: "Email liên hệ" });
    await waitFor(() => expect(contactEmail).toHaveValue("parent@example.com"));

    fireEvent.change(subject, { target: { value: "   " } });
    fireEvent.change(message, { target: { value: "   " } });
    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("điền tiêu đề");
    expect(submitFeedbackMock).not.toHaveBeenCalled();
  });

  it("renders mobile support layout on < 768px with >= 44px FAQ summaries and focuses feedback editor", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: () => true,
      })),
    );

    const user = userEvent.setup();
    const { container } = render(
      withAuthFixture(<HelpSupportScreen />, createAuthServiceFixture()),
    );

    expect(
      screen.getByRole("heading", { name: "Trợ giúp & hỗ trợ" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "vireadforyou@gmail.com" }).className,
    ).toContain("min-h-11");

    const summaries = container.querySelectorAll("summary");
    expect(summaries.length).toBeGreaterThan(0);
    for (const summary of summaries) {
      expect(summary.className).toContain("min-h-11");
    }

    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));

    const feedbackHeading = await screen.findByRole("heading", {
      name: "Gửi phản hồi",
    });
    expect(feedbackHeading).toHaveFocus();
    expect(
      screen.getByRole("combobox", { name: "Loại yêu cầu" }).className,
    ).toContain("min-h-11");
    expect(
      screen.getByRole("textbox", { name: "Tiêu đề" }).className,
    ).toContain("min-h-11");
    expect(
      screen.getByRole("textbox", { name: "Email liên hệ" }).className,
    ).toContain("min-h-11");
    expect(
      screen.getByRole("button", { name: "Quay lại" }).className,
    ).toContain("min-h-11");

    await user.click(screen.getByRole("button", { name: "Quay lại" }));
    expect(
      await screen.findByRole("heading", { name: "Câu hỏi thường gặp" }),
    ).toBeInTheDocument();
  });
});
