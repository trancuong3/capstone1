"use client";

import { useContext, useEffect, useEffectEvent, useState } from "react";

import { AppStoreContext } from "@/components/providers/app-store-provider";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import type { ChildProfileDTO } from "@/types/child";

// Call only with a profile verified against this account's current family list.
// The caller remounts for a new account or a different requested child.
export function useLinkedReportChild(
  child: ChildProfileDTO | null,
  requestedChildId: string | undefined,
  userId: string | null,
) {
  const store = useContext(AppStoreContext);
  const [selectionAtOpen] = useState(store?.selectedChildId);
  const sync = useEffectEvent((profile: ChildProfileDTO) => {
    if (userId && profile.parent_id !== userId) return;
    if (store && requestedChildId && userId) {
      if (profile.id !== requestedChildId) return;
      // A late response must not overwrite a newer choice in this tab or another.
      if (store.selectedChildId !== profile.id) {
        if (store.selectedChildId !== selectionAtOpen) return;
        store.selectChild(profile.id);
      }
      store.setValidatedSelectedChild(profile);
    }
    hydrateTeacherVoiceFromChildProfile(profile);
  });
  useEffect(() => {
    if (child) sync(child);
  }, [child]);
}
