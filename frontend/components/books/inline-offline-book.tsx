"use client";

import { ArrowLeft } from "lucide-react";

import { Button } from "@/components/common/button";
import { ReadingScreen } from "@/components/reading/reading-screen";

// Stay inside the authenticated screen. Opening a new dynamic route would
// require a server response even when every page is stored on this device.
export function InlineOfflineBook({
  title,
  sessionId,
  onClose,
}: {
  title: string;
  sessionId: string;
  onClose: () => void;
}) {
  return (
    <div data-testid="inline-offline-book">
      <Button type="button" variant="quiet" fullWidth={false} onClick={onClose}>
        <ArrowLeft aria-hidden="true" className="size-4" />
        {title}
      </Button>
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={sessionId}
        syncPageToUrl={false}
      />
    </div>
  );
}
