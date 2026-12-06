import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ProgressReportScreen } from "@/components/reports/progress-report-screen";
import { childFixture } from "@/test/fixtures/report-data-fixture";

const services = vi.hoisted(() => ({
  childService: { list: vi.fn(), get: vi.fn() },
  reportService: { listPeriods: vi.fn(), get: vi.fn() },
}));

vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => services,
}));

describe("Parent progress loading", () => {
  it.each([true, false])(
    "starts the report without waiting for periods (explicit child: %s)",
    async (explicitChild) => {
      services.childService.list.mockResolvedValue([childFixture]);
      services.reportService.listPeriods.mockReturnValue(new Promise(() => {}));
      services.reportService.get.mockReturnValue(new Promise(() => {}));

      const view = render(
        <ProgressReportScreen
          requestedChildId={explicitChild ? childFixture.id : undefined}
        />,
      );

      await waitFor(() =>
        expect(services.reportService.listPeriods).toHaveBeenCalledWith(
          childFixture.id,
        ),
      );
      await waitFor(() =>
        expect(services.reportService.get).toHaveBeenCalledWith(
          childFixture.id,
          undefined,
        ),
      );
      view.unmount();
      vi.clearAllMocks();
    },
  );
});
