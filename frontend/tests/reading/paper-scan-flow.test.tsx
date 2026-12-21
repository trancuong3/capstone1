import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PaperReaderTools } from "@/components/reading/paper-reader-tools";
import type { LocalOcrPageScanDTO } from "@/lib/api/page-match-service";
import { scanVerdict } from "@/lib/reading/scan-verdict";
import { scanWords } from "@/test/fixtures/scan-words";
import { installDialogFixture } from "@/test/fixtures/dialog-fixture";

vi.mock("@/hooks/use-api-actor-generation", () => ({
  useApiActorGeneration: () => 1,
}));
vi.mock("@/hooks/use-i18n", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("@/components/reading/paper-reader", () => ({
  PaperReader: ({ file }: { file: File }) => (
    <input data-testid="strip" aria-label={file.name} />
  ),
}));

const photo = () => new File(["page"], "trang.jpg", { type: "image/jpeg" });
const exact: LocalOcrPageScanDTO = {
  scan_job_id: "a",
  request_id: "paper-test",
  message: "Đã kiểm tra trang sách.",
  provenance: {
    engine: "fixture",
    device: "cpu",
    engine_statuses: {},
    cloud_ocr_used: false,
    elapsed_ms: 20,
  },
  status: "SUCCEEDED",
  review_status: "VERIFIED_IMAGE",
  ocr_text: "Bé đi học.",
  words: scanWords("Bé đi học."),
  word_count: 3,
  match_confidence: 1,
  matched: true,
  matched_book_id: "book",
  matched_page: {
    page_id: "page",
    page_revision_id: "revision",
    page_number: 1,
    width: 840,
    height: 900,
    confidence: 1,
    words: scanWords("Bé đi học."),
  },
};

beforeEach(installDialogFixture);
afterEach(() => vi.restoreAllMocks());

describe("The paper reader opens only checked pages", () => {
  it.each([
    { review_status: undefined },
    { review_status: "REVIEW_REQUIRED" },
    { review_status: "UNAVAILABLE" },
    { review_status: "APPROVED" },
    { match_confidence: 0.99 },
    { matched: false },
    { matched_page: null },
    { matched_book_id: "" },
    { scan_job_id: " " },
    { ocr_text: "Bé di học." },
    { word_count: 1 },
    { words: scanWords("Bé đi") },
    { words: scanWords("Bé đi học!") },
    { matched_page: { ...exact.matched_page!, page_revision_id: "" } },
    { matched_page: { ...exact.matched_page!, page_number: 0 } },
    { matched_page: { ...exact.matched_page!, page_number: 1.5 } },
    { matched_page: { ...exact.matched_page!, confidence: 0.5 } },
    {
      matched_page: { ...exact.matched_page!, words: scanWords("Bé đi hoc.") },
    },
    { matched_page: { ...exact.matched_page!, text: "Bé đi hoc." } },
    { parent_draft: { text: "Chưa duyệt", words: [] } },
    { ocr_text: "" },
  ] as Partial<LocalOcrPageScanDTO>[])(
    "holds ambiguous evidence %#",
    (patch) => {
      const result = { ...exact, ...patch };
      expect(scanVerdict(result)).toBe("hold");
      const { container } = render(
        <PaperReaderTools verified={{ file: photo(), result }} />,
      );
      expect(container).toBeEmptyDOMElement();
    },
  );
  it("keeps a reviewed photo closed until asked and closes on page or background change", () => {
    const file = photo();
    const { rerender } = render(
      <PaperReaderTools verified={{ file, result: exact }} />,
    );
    expect(screen.queryByTestId("strip")).toBeNull();
    fireEvent.click(screen.getByTestId("paper-scan-open"));
    expect(screen.getByTestId("strip")).toHaveAttribute(
      "aria-label",
      file.name,
    );
    fireEvent(document, new Event("viread:android-background"));
    expect(screen.queryByTestId("strip")).toBeNull();
    fireEvent.click(screen.getByTestId("paper-scan-open"));
    rerender(
      <PaperReaderTools
        verified={{ file: photo(), result: { ...exact, scan_job_id: "b" } }}
      />,
    );
    expect(screen.queryByTestId("strip")).toBeNull();
    rerender(
      <PaperReaderTools
        verified={{ file, result: { ...exact, review_status: undefined } }}
      />,
    );
    expect(screen.queryByTestId("paper-scan-open")).toBeNull();
  });
  it("never offers a local image picker, even in the lab", () => {
    const { container } = render(
      <PaperReaderTools sample={{ file: photo(), label: "Thử trang mẫu" }} />,
    );
    expect(container.querySelector("input[type=file]")).toBeNull();
    fireEvent.click(screen.getByText("Thử trang mẫu"));
    expect(screen.getByTestId("strip")).toBeInTheDocument();
  });
  it("does not open documents as unverified pictures", () => {
    const file = new File(["a"], "test.pdf", { type: "application/pdf" });
    const { container } = render(
      <PaperReaderTools verified={{ file, result: exact }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
