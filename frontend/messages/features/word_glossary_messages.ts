import type { MessageTree } from "@/lib/i18n/types";
export {
  wordGlossaryVi,
  type WordGlossaryMessageKey,
} from "./word_glossary_messages.vi";

export const wordGlossaryEn = {
  tabPhonics: "Phonics",
  tabMeaning: "Meaning & Example",
  meaningTitle: "Meaning of “{word}”",
  tabsAria: "Word learning mode",
  loadingMeaning: "Finding a kid-friendly explanation…",
  grade12Badge: "Grades 1–2 Meaning",
  grade35Badge: "Grades 3–5 Meaning",
  definitionLabel: "Kid-friendly meaning",
  exampleLabel: "Warm example sentence",
  nuanceLabel: "Word nuance tip",
  listenExplanation: "Listen to meaning & example",
  stopListeningExplanation: "Stop audio",
  saveToNotebook: "Save to Favorite Words",
  savingToNotebook: "Saving…",
  savedInNotebook: "Saved in Favorite Words",
  saveError: "We couldn't save this word. Please try saving it again.",
  openNotebookDrawer: "Open Favorite Words",
  selectChildHint:
    "Select a child profile to save private favorite words to the notebook.",
  explainError: "Could not load the word explanation right now. Please retry!",
  retryExplain: "Retry",
  drawerTitle: "Child's Favorite Words",
  drawerSubtitle:
    "Private to your family • Listen again or bring words into storytelling games",
  privateBadge: "Parent Private",
  loadingNotebook: "Loading Favorite Words…",
  notebookLoadError: "Could not load Favorite Words. Please try again!",
  wordCountBadge: "{count} saved words",
  emptyTitle: "No favorite words saved yet",
  emptyDescription:
    "While reading, tap any word, switch to “Meaning & Example”, and tap “Save to Favorite Words”!",
  listenItem: "Listen to meaning",
  removeItem: "Remove",
  removingItem: "Removing…",
  closeDrawer: "Close notebook",
  storyPromptBanner: "Today's bonus storytelling words:",
  playPictureStoryCta: "Tell a Picture Story with these words",
  playMemoryStoryCta: "Play Memory & Creative Story",
  hubNotebookButton: "Favorite Words ({count})",
  hubNotebookButtonEmpty: "Favorite Words",
  bonusStoryWordsLabel: "Bonus words from Favorite Notebook:",
  bonusStoryWordsHint:
    "Try weaving 1–2 of your saved favorite words into your story!",
} as const satisfies MessageTree;
