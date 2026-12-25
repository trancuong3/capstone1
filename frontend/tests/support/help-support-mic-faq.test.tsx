import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HelpSupportScreen } from "@/components/support/help-support-screen";
import {
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";

afterEach(() => vi.unstubAllGlobals());

describe("HelpSupportScreen microphone FAQ", () => {
  it("explains why read-aloud uses mic and the no-mic option without requesting hardware", async () => {
    const requestMic = vi.fn();
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), {
        mediaDevices: { getUserMedia: requestMic },
      }),
    );
    const user = userEvent.setup();
    render(withAuthFixture(<HelpSupportScreen />, createAuthServiceFixture()));
    await user.click(
      screen.getByText("Tại sao trình duyệt cần quyền microphone?"),
    );
    const answer = screen.getByText(/nhận diện lời đọc/);
    expect(answer).toBeVisible();
    expect(answer).toHaveTextContent("Đọc thử không cần micro");
    expect(answer).toHaveTextContent("từ chối quyền");
    expect(answer).toHaveTextContent("không ghi âm, không chấm điểm");
    expect(requestMic).not.toHaveBeenCalled();
  });
});
