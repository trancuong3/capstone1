import type { PhonemeGardenMessageKey } from "./phoneme_garden_messages.vi";
export {
  phonemeGardenVi,
  type PhonemeGardenMessageKey,
} from "./phoneme_garden_messages.vi";

export const phonemeGardenEn: Record<PhonemeGardenMessageKey, string> = {
  pageTitle: "Vietnamese Phoneme Garden & Reading Passport",
  pageSubtitle:
    "7 Vietnamese phonics flower beds and commemorative book stamps that grow gently at your child's own pace.",
  privacyBadge: "Family Private (PARENT_PRIVATE)",
  calmBanner:
    "This garden only grows — zero virtual coins, zero leaderboards, and flowers never wilt when taking days off.",
  selectChildLabel: "Select child profile",
  childOptionLabel: "{alias} (Grade {grade})",
  hubHeaderBadge: "Phoneme Garden & Stamps",
  openFullGardenLink: "Open full Phoneme Garden",
  viewPassportButton: "Open Book Stamp Album ({count})",
  closePassportButton: "Close album",
  retryAction: "Retry gently",
  loadingGarden: "Tending your child's phoneme garden...",
  errorGarden: "Unable to load the phoneme garden right now. Please try again.",
  noChildrenTitle: "No child profile yet",
  noChildrenDescription:
    "Create a child profile first to start growing the 7 Vietnamese phonics flower beds.",
  createChildAction: "Create child profile",
  browseBooksAction: "Browse books together",
  practiceWordsAction: "Practice tricky words",
  statsBloomedBeds: "{count}/7 beds in bloom",
  statsMasteredWords: "{count} mastered words",
  statsCompletedBooks: "{count} book stamps earned",
  statsCompletedSessions: "{count} cumulative sessions",
  bedsListAria: "7 Vietnamese phonics flower beds",
  stageSeed: "Seed",
  stageSprout: "Sprout",
  stageBud: "Bud",
  stageBloom: "Bloom",
  bedMasteredCount: "{count} mastered words",
  bedPracticedCount: "{count} practiced words",
  bedMasteredWordsLabel: "Bloomed words:",
  bedSeedWaitingHint: "Ready to sprout as your child reads",
  bedNextStageHint: "{count} more mastered word(s) to reach the next stage",
  bedBloomedHint: "In full lasting bloom",
  passportModalTitle: "Reading Passport & Commemorative Stamp Album",
  passportModalSubtitle:
    "Celebrates every distinct book {alias} has finished and calm cumulative reading milestones.",
  bookStampsHeading: "Completed Book Stamps ({count})",
  bookStampsEmpty:
    "No completed book stamps yet — finishing a book awards its own commemorative stamp here.",
  bookStampSessionsBadge: "Finished {count} time(s)",
  bookStampCompletedOn: "Completed: {date}",
  milestoneStampsHeading: "Cumulative Journey Milestones",
  milestoneUnlockedBadge: "Milestone reached",
  milestoneProgressBadge: "Calm progress: {current}/{target}",
};
