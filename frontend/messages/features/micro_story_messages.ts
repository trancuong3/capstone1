import type { MessageTree } from "@/lib/i18n/types";
export {
  microStoryVi,
  type MicroStoryMessageKey,
} from "./micro_story_messages.vi";

export const microStoryEn = {
  ctaButton: "Create 4-Page Comic From Tricky Words",
  modalTitle: "{alias}'s Personalized 4-Page Mini Storybook",
  modalTitleDefault: "Create 4-Page Mini Storybook",
  privacyLockLabel: "Household Private (PARENT_PRIVATE)",
  privacyNotice:
    "Saved strictly as a private book in your family's My Books — never published publicly or shared externally.",
  selectChildLabel: "Choose child profile",
  gradeBadge: "Grade {grade}",
  quotaAvailable: "{remaining}/{limit} free stories left today",
  quotaExceededBadge: "0/{limit} free stories left today",
  quotaExceededTitle: "Daily mini-storybook quota reached for today",
  quotaExceededBody:
    "Each child can create up to {limit} stories per day to protect free AI illustration capacity. Enjoy reading saved books with {alias} and come back tomorrow!",
  coldStartNotice:
    "Because tricky-word history is still light, Grade {grade} Vietnamese phonics words were added.",
  targetWordsHeading: "Choose 3–5 target words to weave into the 4-page story",
  selectedCountBadge: "{count}/5 words selected",
  minMaxWordsHint:
    "Keep between 3 and 5 words so the 4-page story stays balanced.",
  sourceWeakWord: "Due review",
  sourceColdStart: "Grade {grade} pick",
  sourceCustom: "Parent custom",
  customWordLabel: "Add a custom Vietnamese word (optional)",
  customWordPlaceholder: "e.g. lung linh, rộn ràng...",
  addCustomWordAction: "Add word",
  themeHintLabel: "Story theme idea (optional)",
  themeHintPlaceholder: "e.g. Morning garden with a friendly kitten...",
  generateAction: "Generate 4-page storybook",
  generatingAction: "Writing & illustrating...",
  cancelAction: "Close",
  retryPreviewAction: "Reload word suggestions",
  noChildrenTitle: "No child profile yet",
  noChildrenBody:
    "Create a child profile first so ViRead can match tricky words and grade level.",
  createChildAction: "Create child profile",
  loadingPreview: "Loading target tricky words and today's quota...",
  progressStageWords: "Selecting 3–5 target words & verifying child safety...",
  progressStageStory: "Writing an age-adapted 4-page Vietnamese story...",
  progressStageArt: "Illustrating 4 consistent text-free panels...",
  progressStageSave: "Saving private book & comprehension questions...",
  createdBadge: "Saved to My Books · Ready to read",
  createdSummary:
    "Created a 4-page illustrated story with {wordCount} target words and {questionCount} comprehension questions for {alias}!",
  fallbackIllustrationNote:
    "Illustrated using built-in child-safe storybook artwork so reading starts right away.",
  safetySanitizedNote:
    "Story content was verified and normalized for elementary child safety.",
  pagePreviewLabel: "Page {page}",
  embeddedWordsLabel: "Target words in this story:",
  openReaderPrimary: "Open & read 4-page story now",
  openMyBooksSecondary: "View in My Books",
  errorSafetyRejected:
    "The suggested word or theme did not pass elementary child-safety checks. Please adjust and try again.",
  errorGeneric:
    "Could not generate the mini-storybook right now. Please try again shortly.",
} as const satisfies MessageTree;
