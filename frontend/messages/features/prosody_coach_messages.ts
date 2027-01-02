import type { MessageTree } from "@/lib/i18n/types";
export {
  prosodyCoachVi,
  type ProsodyCoachMessageKey,
} from "./prosody_coach_messages.vi";

export const prosodyCoachEn = {
  barToggleLabel: "Breathing Rhythm & Punctuation Pauses",
  barShowHint: "Show guide",
  barHideHint: "Hide guide",
  legendCommaPause: "Short breath",
  legendPeriodPause: "Long breath",
  legendRisingCue: "Gentle rise",
  legendExpressiveCue: "Expressive read",
  legendCommaSubLabel: "comma",
  legendPeriodSubLabel: "period",
  legendQuestionSubLabel: "question mark",
  legendExclaimSubLabel: "exclamation",
  barEmptyHint:
    "No text to display yet. Start reading to see the rhythm guide!",
  barTipPrefix: "Reading tip:",
  barTipBody:
    "At • take a short breath, at •• pause a little longer, at ↗ lift your voice gently, and at ✦ read with warm expression!",
  cardTitle: "Expressive Reading Coach",
  cardSubtitle: "Punctuation Pauses & Intonation · Grade 2–5",
  cardOverallLabel: "Prosody score",
  cardGradeRange: "Grade 2–5",
  cardMeterComma: "Comma pause (,)",
  cardMeterPeriod: "Period pause (.)",
  cardMeterIntonation: "Expressive intonation (↗ ✦)",
  clauseBreakdownTitle: "Clause-by-clause rhythm",
  gradeBandExcellent: "Excellent",
  gradeBandGood: "Good",
  gradeBandDeveloping: "Developing",
  gradeBandNeedsPractice: "Needs practice",
  insufficientAudio:
    "There isn’t enough audio to score your intonation. Open the guide below to practice pauses at punctuation.",
  sessionCardHeading: "Expressive Reading & Punctuation Rhythm",
  sessionCardPrompt:
    "Check gentle feedback on comma pauses, period breaths, and sentence intonation.",
  runSampleAction: "Analyze reading rhythm",
  analyzingAction: "Analyzing reading rhythm...",
  retryAction: "Analyze again",
  errorNotice: "Could not analyze reading rhythm right now — please try again!",
} as const satisfies MessageTree;
