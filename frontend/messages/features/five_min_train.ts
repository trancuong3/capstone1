import type { MessageTree } from "@/lib/i18n/types";
export { fiveMinTrainVi } from "./five_min_train.vi";

export const fiveMinTrainEn: MessageTree = {
  pageTitle: "5-Minute Daily Reading Train",
  pageDescription:
    "A calm, personalized 3-car ~5-minute daily reading journey combining word warm-ups, a contextual mini-game, and smooth 0.85x fluency reading.",
  cta: {
    badge: "~5 min · 3 personalized cars",
    title: "5-Minute Daily Reading Train",
    descriptionWithChild:
      "1-tap personalized flow for {alias}: warm up tricky words, play a contextual sentence round, and finish with calm 0.85x fluency reading.",
    descriptionGeneric:
      "Hop on 3 short cars (~5 min): phonics word warm-up, a seeded mini-game round, and a gentle fluency finish.",
    car1Chip: "Car 1 · Word Warm-up (~90s)",
    car2Chip: "Car 2 · Context Game (~120s)",
    car3Chip: "Car 3 · Fluency Finish (~90s)",
    focusWordsLabel: "Today's focus words:",
    launchAction: "Start 5-minute train",
    selectChildAction: "Open 5-minute train",
  },
  header: {
    backToDashboard: "Back to Reading Desk",
    backToReports: "Back to Progress Reports",
    backToEntertainment: "Back to Play Hub",
    selectChildAria: "Select child profile for the 5-minute train",
    childBadge: "{alias} · Grade {grade}",
    completedTodayBadge: "Completed {count} train today",
    coldStartBadge: "Grade-matched starter track",
    noMicToggle: "Temporarily without mic",
    noMicActiveBadge: "Listen & Tap mode active (no mic needed)",
    autoNoMicBanner:
      "Microphone is currently unavailable — the train switched automatically to calm Listen & Tap mode so your child can finish smoothly.",
    manualNoMicBanner:
      '"Temporarily without mic" mode is active: listen to the model voice and tap each step without recording.',
  },
  progress: {
    ariaLabel: "3-car progress for the 5-minute reading train",
    car1Short: "Car 1 · Words",
    car2Short: "Car 2 · Game",
    car3Short: "Car 3 · Fluency",
    finishShort: "Arrival Station",
    paceLabel: "Calm ~5-minute pace · Zero countdown pressure",
  },
  car1: {
    listenWord: "Listen",
    speakWord: "Read aloud",
    recordingWord: "Listening · Press to stop",
    retryReading:
      "We could not match your reading yet. Try again or switch to Listen and Tap.",
    tapConfirmWord: "Listened & practiced this word",
    wordPracticed: "Warmed up",
    sampleSentenceLabel: "Sample sentence:",
    progressStatus: "Warmed up {done}/{total} words",
    advanceToCar2: "Continue to Car 2: Context Game",
  },
  car2: {
    seededWordsLabel: "Carried over from Car 1:",
    listenSentence: "Listen to prompt sentence",
    speakSentence: "Read built sentence aloud",
    tapInstruction:
      "Tap each word chip in order below to build the complete sentence:",
    selectedSentenceLabel: "Your sentence:",
    emptySlotsHint: "Tap the first word chip below to start building...",
    resetSentence: "Reset gently",
    gentleHint:
      "Not the next word yet — try checking the sentence order calmly!",
    roundCompleted:
      "Wonderful! You built the full sentence with today's warmup words.",
    advanceToCar3: "Continue to Car 3: Fluency Finish",
  },
  car3: {
    speedBadge: "Calm 0.85x tempo",
    karaokeBadge: "0.85x Slow Karaoke",
    passageBadge: "Phonics short passage",
    listenSlow085: "Listen at 0.85x",
    speakPassage: "Read / sing along",
    tapRhythmInstruction:
      "Tap each phrase beat below as your child reads silently or follows the model voice:",
    rhythmStepDone: "Phrase {index} done",
    rhythmStepPrompt: "Tap phrase {index}",
    coachingLabel: "Parent & child tip:",
    readyToFinish: "Car 3 fluency practice complete — ready to arrive!",
    finishTrainAction: "Arrive & save 5-minute journey",
    completingAction: "Saving progress...",
  },
  completed: {
    badge: "Arrival Station · Calmly Completed",
    evidenceSummary:
      "Recorded {count} skill evidence entries in your family's private learning profile.",
    noMicEvidenceNote:
      "Listen & Tap completions are recorded honestly as gentle estimated practice with zero score pressure.",
    naturalBreakHeading: "Healthy eye rest after 5 minutes",
    restartOptional: "Review today's track",
  },
  states: {
    loadingTitle: "Preparing your child's personalized 3-car train...",
    noChildrenTitle: "No child profile yet",
    noChildrenDescription:
      "Create a child profile first so ViRead can tailor a grade-appropriate 5-minute reading train.",
    createChildAction: "Create child profile",
    errorTitle: "Could not load today's reading train",
    errorDescription: "Please check your connection and try again calmly.",
    saveErrorTitle: "Could not save your reading train results",
    saveErrorDescription:
      "Your progress is still on this screen. Press the button below to try saving again.",
    retryAction: "Retry",
  },
};
