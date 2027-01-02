import type { MessageTree } from "@/lib/i18n/types";
export { scanInstantVi } from "./scan_instant.vi";

export const scanInstantEn = {
  preparing: "ViRead is getting your new page ready.",
  reviewing: "Checking spelling, content and images…",
  stopWaiting: "Stop waiting",
  stopped: "The edit has no confirmed result yet. Choose an approved book.",
  continueLast: "Continue your last approved reading",
  chooseApproved: "Choose an approved book",
  held: "This page is not ready to read",
  unavailable:
    "ViRead could not complete all checks. You can read another book while you wait.",
  editTooLong:
    "The edit is too long. Check for duplicate text or text pasted from another page. Keep all the words on this page.",
  editUnavailable:
    "ViRead couldn’t finish checking the page. Your edit is still in this tab. Retry the check to send it again with the same photo.",
  editConflict:
    "This scan is being checked or has changed. Open the scan result to see its latest status.",
  viewResult: "View scan result",
  holdHelp:
    "This page needs further review. Choose a book that has passed all checks.",
  retakeMargin:
    "Some letters may be cut off. Take a new photo of the whole page with a little space around the text.",
  retakeClear:
    "ViRead couldn’t confirm some letters or accents. Hold the camera level and tap the text to focus in good light. If the photo is already clear and the issue persists, choose an approved book for now.",
  retakePage: "Retake the whole page",
  checkPrint:
    "Parents can correct spelling errors and submit the text for review again.",
  parentReview: "Review text as a parent",
  parentDraft:
    "Parent draft. All changes must pass a new AI review before reading.",
  recheck: "Check again with AI",
  retry: "Try the checks again",
  approved: "Page approved for reading",
  readNowCta: "Read along with AI now",
  saveToMyBooksCta: "Save to My Books",
  autoOcrCalmNotice:
    "Parents can suggest corrections. Each change needs a new review before reading.",
  compareAccent:
    "Compare the accent marks with the photo. Skip this if you are unsure.",
  printedWord: "Word on the scanned page",
  keepAccent: "Keep",
  changeAccent: "Change to",
  panel: {
    regionAria: "Instant AI Read-Along panel for scanned page",
    heading: "Let’s read together!",
    wordTapHint: "Tap a word to hear it or sound it out.",
    listenPassage: "Listen to the page",
    pausePassage: "Pause audio",
    resumePassage: "Resume audio",
    stopPassage: "Stop audio",
    startMic: "My turn",
    resumeMic: "Keep reading",
    stopMic: "Pause reading",
    starting: "Opening the mic…",
    transcribing: "ViRead is listening back…",
    resetAlignment: "Read again from the start",
    closePanel: "Collapse",
    liveListeningHint: "Read at your own pace.",
    summaryProgress: "ViRead heard {matched}/{total} words",
    summaryGreat: "We reached the end of the page!",
    summaryKeepGoing: "Tap a word to hear it again.",
    ttsError: "Unable to play AI model voice right now. Please try again.",
    micPermissionError:
      "Microphone permission was denied. Please allow microphone access to read aloud.",
    sttEmptyNotice:
      "ViRead couldn’t hear clearly. Keep reading where you left off.",
    sttError: "Unable to recognize speech right now. Please try again.",
  },
  saveModal: {
    dialogAria: "Save scanned page to My Books",
    heading: "Save to My Books",
    privacyBadge: "Household private",
    privacyNotice:
      "This page is saved strictly inside your household's private My Books — never published publicly or shared via external links.",
    modeCreateTab: "Create new private book",
    modeAppendTab: "Add to existing book",
    bookTitleLabel: "Book title",
    bookTitlePlaceholder: "Enter a memorable book title...",
    gradeLabel: "Grade level",
    gradeOption: "Grade {grade}",
    targetBookLabel: "Select a book in My Books",
    targetBookPageCount: "{count} saved pages",
    loadingBooks: "Loading your private books...",
    emptyBooksNotice:
      "You do not have any active private books yet. Choose 'Create new private book' to save your first page.",
    missingFileError:
      "The scanned image file is no longer in memory after reload. Please re-select the page image to save.",
    attachedImageReady:
      "Ready to save '{fileName}' ({wordCount} words) — no second upload needed.",
    submitCreate: "Save as new book",
    submitAppend: "Append as next page",
    saving: "Saving privately...",
    cancel: "Close",
    successTitle: "Saved to My Books!",
    successBody: "Page {pageNumber} of '{title}' is ready to read anytime.",
    openSavedPageCta: "Open Page {pageNumber} to read now",
    viewInMyBooksCta: "View in My Books",
    saveErrorFallback:
      "Unable to save scanned page right now. Please try again.",
    defaultTitleFallback: "Scanned page {date}",
  },
} as const satisfies MessageTree;
