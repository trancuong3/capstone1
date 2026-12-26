# ViRead Play & Learn Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development for the independent workstreams.

**Goal:** Connect approved reading practice to playful learning, simplify karaoke import and reduce taps throughout the child experience.

**Architecture:** Preserve the reading and moderation boundaries. Keep the existing authenticated APIs, stable memory scene snapshots and import recovery workflow. Make the entertainment hub a short practice entry point and produce scene objects and questions from one specification.

**Tech Stack:** Next.js App Router, React, TypeScript, Vitest, Playwright, FastAPI, Python unittest.

**Spec:** [Design](../specs/2026-12-21-play-learn-design.md)

## Global Constraints

Use the current ViRead visual language and dictionaries. No live accounts, permission bypass, uploads to live services, hidden microphone activation or auto-publishing. No provider receives child words to create illustrations. Preserve the original controls when advanced settings are needed. Keep the parallel camera branch and the field study untouched.

## Review Focus

- An older child's pending response must never populate another child's screen.
- New words must produce a semantically appropriate scene or an honest non-image exercise.
- A sprite with a fixed coat or texture must not be graded on invented colors.
- Double submission, interrupted imports and missing lyrics must not duplicate a song or expose an unchecked publish action.
- At 375 px and high zoom the child must still reach the primary action, navigation and exit without overlapping controls.

## Tasks

### 1. Karaoke import for adults

- [x] Cover the actual new-song route, list links and recovery with tests in frontend/test/karaoke-simple-admin.test.tsx and the karaoke browser specs.
- [x] Make quick import the default throughout frontend/app/admin/(protected)/karaoke and frontend/components/admin/karaoke. Simplify the drop and review flow. Support accompanying lyrics where possible without new manual steps, keep exact sync and recovery. Preserve the full editor for deliberate advanced work.
- [x] Verify the real upload and review branches with mocked data. Check validation, format, access and the admin dictionaries.

The single-file path reads ordinary MP3 lyrics and timed ID3 fields, reuses an exact matched recording, and uses available server processing. A guarded Vietnamese browser recognizer can finish eligible drafts when the server has no result. A human listens to the current revision and explicitly confirms suitability and rights. A backing track is a separate optional processing result. No claim is made that all singing can be transcribed.

### 2. Child navigation and return from reading

- [x] Test the mobile tabs, dashboard and completed reading actions. Keep existing routes available.
- [x] Improve the shared parent/child navigation in frontend/components/layout and access from dashboard and the reading summary, using /entertainment?practice=1 for immediate practice. Use the already-selected child, no names or words in new URLs. Keep quick scan and progress accessible. Do not edit the pending reading screen, OCR or global CSS from the other branch.
- [x] Verify different sizes, keyboard and locale behavior with the relevant navigation and dashboard tests.

### 3. Play hub and quick practice

- [x] Test a real short round, wrong then correct, repeat/exit, pending data, no words, profile switch and direct /entertainment?practice=1 entry.
- [x] Redesign frontend/components/entertainment/entertainment-screen.tsx and its local components. Group secondary actions, remove duplicated profile choices when the header already serves them, give one primary learning action. Use authorized due words and a genuine interaction with hints, sound and a no-microphone path. Retain standalone games and direct learning entry links. Use the entertainment dictionaries.
- [x] Verify targeted hub tests and browser navigation. Reject stale data across profiles and avoid using a game match as evidence of accurate oral reading.

### 4. Generated memory scenes and language grounding

- [x] Add generator, evaluation and render regressions for concrete words absent from the original set, marked vowels, compounds, adjective combinations, unknown terms and old snapshots.
- [x] Build local Vietnamese-aware illustration composition in backend/app/services/games and frontend/components/entertainment/memory-game, preserving typed scene contracts and reliable question/answer alignment. Use permitted resources with attribution. Keep word and non-picture practice separate.
- [x] Check many seeds, geometry, old scenes, service flow, browser and unit coverage. Verify the assembled feature as one experience with the rest of the app.

### 5. Integrated review

- [x] Review changes independently, resolve issues, re-run checks, verify responsive screens and capture local evidence. No deployment or merge.

Local verification on 21 December 2026 used test profiles and in-memory storage for the upload and playback flow.

- Frontend verification passed all 351 test files with 4,911 tests passed and one optional reading benchmark skipped. The production build generated 38 pages. Eleven dictionaries passed validation. Lint reported nine existing unused imports.
- Backend discovery ran 2,834 tests with 151 skipped. The five repository checks ran first to isolate their Git subprocesses from test environment changes. A separate final run of 75 targeted tests passed.
- Chromium exercised the quick import, recovery, inline correction, explicit approval and playback with a test child profile. A second run restored 138 lines from a 298-second synthetic recording. The separate [recognition measurements](../../karaoke-auto-import/BROWSER-LYRICS-20261221.md) cover 30 short singing excerpts and include failed recognition.
- The practice round used 373 local picture components with 591 names and aliases. Browser checks covered the reading shortcut, profile switch, picture choices, hints, retry and return. No camera branch changes, production accounts or live child sessions were involved.
