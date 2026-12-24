import type { MessageTree } from "@/lib/i18n/types";
export {
  regionalDialectVi,
  type RegionalDialectMessageKey,
} from "./regional_dialect_messages.vi";

export const regionalDialectEn = {
  // Profile card & dual-score fairness preview
  profileCardTitle: "Regional Phonetic Profile",
  profileCardSubtitle:
    "Warm regional accent tolerance while keeping standard SGK spelling goals transparent for parents.",
  privateBadge: "Family Private",
  profileStrictSgk: "Standard Orthography (SGK)",
  profileStrictSgkDesc:
    "Scores strictly by standard Vietnamese SGK spelling with no regional tolerance.",
  profileNorthTolerant: "Northern Accent Tolerance",
  profileNorthTolerantDesc:
    "Accepts l/n, s/x, tr/ch, and r/d/gi onset variants when rhyme and tone match.",
  profileCentralTolerant: "Central Accent Tolerance",
  profileCentralTolerantDesc:
    "Accepts hoi/nga (and acoustic sac/nang) tones plus n/ng and t/c codas when onset and nucleus match.",
  profileSouthTolerant: "Southern Accent Tolerance",
  profileSouthTolerantDesc:
    "Accepts v/d onsets, hoi/nga tones, and n/ng, t/c, n/nh codas when the syllable skeleton matches.",
  dualScoreHeading: "Side-by-side dual-score fairness preview",
  dualScoreInfo:
    "Parents always see both Standard SGK Accuracy and Regional-Tolerant Accuracy side by side so children stay encouraged while true spelling goals are never hidden.",
  dualScoreStrictLabel: "Standard SGK",
  dualScoreTolerLabel: "Regional Tolerant",
  previewReferenceLabel: "Book reference line:",
  previewSpokenLabel: "Sample child speech:",
  previewVariantsLabel: "Accepted regional variants:",
  previewTrueErrorsLabel: "True errors / omissions kept:",
  previewNoVariants: "No regional variants are tolerated in this mode.",
  previewNoTrueErrors: "No omissions or unrelated word errors.",
  saveProfile: "Save phonetic profile",
  savingProfile: "Saving…",
  savedProfile: "Regional phonetic profile saved!",
  profileSaveError: "Could not save phonetic profile. Please try again!",
  openEarTrainerFromCard: "Open 30s Ear-Before-Voice Drill",

  // 30s Ear-Before-Voice minimal-pair trainer modal
  earTrainerTitle: "Ear Before Voice (30 Seconds)",
  earTrainerSubtitle:
    "Listen first, speak second — calm Vietnamese minimal-pair practice immune to STT errors!",
  earTrainerRound: "Round {current} of {total}",
  earTrainerTimeLeft: "{seconds}s calm timer",
  earTrainerTimeGentleDone: "Take your time to finish",
  earTrainerPhaseALabel: "Step 1 · Sharp Ear (STT-free)",
  earTrainerPhaseAInstruction:
    "Listen to the sample audio and tap the matching minimal-pair card!",
  earTrainerListenBtn: "Listen to word",
  earTrainerListening: "Playing sample…",
  earTrainerCardAria: "Select word {word}",
  earTrainerCorrect: "Sharp ear! You picked «{word}»!",
  earTrainerGentleRetry:
    "Close listen! The spoken word was «{word}» — notice the sound contrast.",
  earTrainerPhaseBLabel: "Step 2 · Clear Voice (Optional echo or calm tap)",
  earTrainerPhaseBInstruction:
    "Echo «{word}» aloud if you like, or continue calmly without a microphone.",
  earTrainerSpeakBtn: "Echo «{word}»",
  earTrainerStopSpeakBtn: "Stop & check",
  earTrainerTranscribing: "Listening to your echo…",
  earTrainerEchoFeedback: "Clear voice heard: «{transcript}»!",
  earTrainerEchoFallbackFeedback:
    "Voice practice recorded! Ready for the next minimal pair.",
  earTrainerCalmNextBtn: "Next round (no mic needed)",
  earTrainerCalmFinishBtn: "Finish calmly (no mic needed)",
  earTrainerCompleteTitle: "30s Ear-Before-Voice Complete!",
  earTrainerScore: "{correct}/{total} minimal pairs matched",
  earTrainerModeVoiceBadge: "With Voice Echo",
  earTrainerModeCalmBadge: "Calm Listening Mode",
  earTrainerPlayAgain: "Practice 3 more pairs",
  earTrainerClose: "Close",
  earTrainerLoading: "Preparing 3 minimal pairs…",
  earTrainerError: "Could not load minimal-pair drill. Please try again!",
  earTrainerRetry: "Retry",

  // Entertainment hub & Difficult Word panel triggers
  entertainmentCardBadge: "Ear First · Voice Second · 30s",
  entertainmentCardTitle: "Ear Before Voice",
  entertainmentCardDesc:
    "30-second Vietnamese minimal-pair listening game immune to microphone errors.",
  entertainmentCardCta: "Play 30s Ear Drill",
  practiceDialectBtn: "30s Ear Drill",
  practiceProfileToggle: "Regional phonetic profile",
} as const satisfies MessageTree;
