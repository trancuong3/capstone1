import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { EntertainmentLearningSummary } from "@/components/reports/entertainment-learning-summary";
import type { ParentEntertainmentAnalyticsDTO } from "@/types/adaptive-learning";

describe("entertainment skill evidence", () => {
  it("distinguishes unassessed reading fluency from a scored game and does not equate missing assessment with no practice", () => {
    const data: ParentEntertainmentAnalyticsDTO = {
      child_id: "demo",
      child_alias: "Bé Demo",
      child_grade: 2,
      window_days: 30,
      is_diagnostic: false,
      disclaimer_vi:
        "Điểm đọc trôi chảy dựa trên kết quả đối chiếu lời đọc; nghe mẫu, chạm hoặc hoàn thành toa luyện đọc không thay thế lượt đánh giá lời đọc.",
      observed_skills_count: 0,
      estimated_skills_count: 1,
      unknown_skills_count: 1,
      skills: [
        {
          skill_key: "reading_fluency",
          label_vi: "Đọc trôi chảy",
          domain: "READING_WORDS",
          status: "UNKNOWN",
          mastery_pct: null,
          confidence: 0,
          evidence_count: 0,
          high_confidence_count: 0,
          last_observed_at: null,
          source_modules: [],
        },
        {
          skill_key: "sentence_ordering",
          label_vi: "Sắp xếp trật tự câu",
          domain: "LANGUAGE_GRAMMAR",
          status: "ESTIMATED",
          mastery_pct: 70,
          confidence: 0.85,
          evidence_count: 1,
          high_confidence_count: 1,
          last_observed_at: "2026-12-25T02:00:00Z",
          source_modules: ["SENTENCE_SHOOTER"],
        },
      ],
      practiced_difficult_words: [],
      module_activities: [],
      karaoke_weak_segments: [],
      home_support_tips_vi: [],
      generated_at: "2026-12-25T02:00:00Z",
    };
    render(
      <EntertainmentLearningSummary
        childId="demo"
        childName="Bé Demo"
        initialData={data}
      />,
    );
    const fluency = screen.getByText("Đọc trôi chảy").closest("li")!;
    expect(within(fluency).getByText("0 bằng chứng")).toBeInTheDocument();
    expect(within(fluency).getByText("Chưa đủ dữ liệu")).toBeInTheDocument();
    expect(within(fluency).queryByText(/%/)).not.toBeInTheDocument();
    expect(
      within(fluency).queryByText(/Bé chưa luyện/),
    ).not.toBeInTheDocument();
    expect(screen.getByText("70%")).toBeInTheDocument();
    expect(screen.getByText(data.disclaimer_vi)).toBeInTheDocument();
  });
});
