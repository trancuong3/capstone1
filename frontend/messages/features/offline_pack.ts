import type { MessageTree } from "@/lib/i18n/types";
export { offlinePackVi } from "./offline_pack.vi";

export const offlinePackEn = {
  controls: {
    fullReaderHeading: "Offline reading practice for this child",
    fullReaderDescription:
      "Save reviewed reading material for this child, with pictures and sample audio when available. The speech model downloads separately.",
    fullReaderDownload: "Download offline reading practice",
    quietHeading: "Offline text reading",
    quietDescription:
      "Save the reviewed text of this book for the parent account, without pictures or audio. The child records reading progress manually.",
    textReviewNotice:
      "Text reviewed; image safety was not checked by AI for this edition.",
    quietDownload: "Download offline text",
    quietDownloadingText: "Downloading reviewed text…",
    downloadSingle: "Download for offline reading",
    downloadingSingle: "Downloading offline pack...",
    downloadedBadge: "Available offline",
    redownloadSingle: "Refresh offline pack",
    deletePack: "Delete offline pack",
    deletingPack: "Removing...",
    openOfflineNow: "Read offline now",
    weeklyPlanTitle: "This week's offline reading pack",
    weeklyPlanSubtitle:
      "Pre-download up to 3 books from this week's reading plan for Airplane Mode.",
    downloadWeeklyPack: "Download this week's pack",
    downloadingWeeklyPack: "Downloading weekly pack ({done}/{total})...",
    weeklyPackReadyCount: "{count}/{total} weekly books ready offline",
    noWeeklyBooksHint:
      "Link books in your reading plans to pre-download up to 3 books for the week.",
    sizeEstimate: "Est. ~{sizeMb} MB",
    storedSize: "Stored {sizeMb} MB · {pages} pages",
    privateIsolationNote:
      "Strictly isolated per parent & child profile; automatically wiped on sign-out.",
    childRequiredHint: "Select a child profile to download an offline pack.",
    downloadError:
      "Could not download the offline reading pack. Please check your connection and retry.",
  },
  wasmStt: {
    ready: "Offline speech recognition (WASM): Ready",
    cachedPartial: "Offline speech model: {done}/{total} files cached",
    notDownloaded: "Offline speech model (~34 MB): Not cached yet",
    warming: "Preparing offline speech recognition...",
    warmButton: "Preload offline speech model",
    unsupported: "Listen & phonics mode available offline on this device",
  },
  outbox: {
    syncing: "Syncing ({count})",
    synced: "All synced",
    pendingOffline: "Queued for sync ({count})",
    syncError: "Will retry sync ({count})",
    syncNowButton: "Sync now",
  },
  reader: {
    offlineBannerTitle: "Offline reading mode",
    offlineBannerBody:
      "Loaded from {alias}'s downloaded pack. Reading progress will sync automatically once online.",
    offlineAudioUnavailable:
      "Sample audio wasn't pre-cached for this page. Your child can still read aloud and tap words for phonics.",
    offlineAttemptSaved:
      "Saved offline reading progress. It will sync automatically when back online.",
  },
} as const satisfies MessageTree;
