import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ParentVoiceSettings } from "@/components/dashboard/parent-voice-settings";

const voicePanel = vi.hoisted(() => vi.fn());
vi.mock("@/components/dashboard/ai-teacher-voice-section", () => ({
  AiTeacherVoiceSection: (props: unknown) => {
    voicePanel(props);
    return <div>voice controls ready</div>;
  },
}));

describe("Parent voice settings", () => {
  it("mounts voice controls only when opened and releases them when closed", async () => {
    const user = userEvent.setup();
    const onUpdated = vi.fn();
    const view = render(
      <ParentVoiceSettings
        selectedChild={null}
        onChildSettingsUpdated={onUpdated}
      />,
    );

    expect(voicePanel).not.toHaveBeenCalled();
    await user.click(screen.getByText("Giọng đọc cho bé"));
    expect(await screen.findByText("voice controls ready")).toBeVisible();
    expect(voicePanel).toHaveBeenCalledWith({
      selectedChild: null,
      onChildSettingsUpdated: onUpdated,
    });

    await user.click(screen.getByText("Giọng đọc cho bé"));
    await waitFor(() =>
      expect(
        screen.queryByText("voice controls ready"),
      ).not.toBeInTheDocument(),
    );
    view.unmount();
  });
});
