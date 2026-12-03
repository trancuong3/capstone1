# Child voice playback: implementation and acceptance

Status: **Draft; real-audio acceptance is incomplete. Do not merge based on mocks.**

Base: production `main` `e8c1937f336ff75564af3fb90eb50a79c41bde87`.
The isolated checkout's baseline tree is exactly
`4bb093f9453c239f30d43f3a0f3dc3ccdd48bd90`, matching GitHub's tree for this commit.
PR #246 and the subsequent main changes were read before implementation.
Unrelated dirty worktrees were preserved.

## Findings and changes

| Finding with evidence                                                                                                                                                       | Change                                                                                                                                                                                                             | Limit                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cold WASM was attempted before a usable Vietnamese browser voice, including a four-second initialization timeout. Seven new routing/lifecycle tests failed on the baseline. | Use an already available Vietnamese device voice without waiting for a cold model. Keep a warm matching offline WASM model preferred under `local_only`.                                                           | The dispatch tests do not measure audible output. If no device voice or model is ready, a sub-800ms start is not proven.                                        |
| A pending shared phonics prefetch and fresh backend synthesis could block the entire click path.                                                                            | Share a 250ms foreground source budget when a device fallback is ready; abort the timed-out foreground synthesis request and finish the complete lesson on-device.                                                 | Background shared prefetch is not destroyed solely because one subscriber timed out.                                                                            |
| Playback exclusion existed only inside one `TtsPlayback` instance.                                                                                                          | One guidance lane cancels a prior player before another starts. Aborted lessons do not turn into a misleading locked/busy error.                                                                                   | Parent recordings and karaoke backing tracks use separate playback paths.                                                                                       |
| A preference update called `stop()` on the active player. Sequential fallback could reconsider its engine after each step.                                                  | Retain the operation's voice/rate snapshot, actual browser voice, and device engine for the turn. Apply the new choice to the next turn. A failure after audio starts stops the turn rather than changing engines. | A device without the chosen gender/accent may use an explicitly reported fallback. Voice preview keeps its stricter gender check.                               |
| Browser fallback status reported the requested voice ID. Browser and native speech did not both use shared volume.                                                          | Report the browser voice URI and Android's returned voice name/gender. Apply shared volume to browser utterances and the Android TTS bundle. Preserve pitch instead of lowering it with speed.                     | Physical device output remains unverified. Older installed APKs need the updated native bridge for volume forwarding.                                           |
| The WASM trim function discarded every sample below its threshold at the onset/release, then inserted zeros. A synthetic consonant-margin test failed before the fix.       | Retain up to 60ms of original onset and 80ms of release signal around detected activity. Pad only a missing margin. Increment phonics unit/lesson cache versions.                                                  | This proves a signal-loss defect, not the cause of every reported rasp/crackle. No global volume reduction, new denoiser, or global smoothing filter was added. |
| Some step highlighting ran at request dispatch; single-WAV backup timers advanced by wall clock during buffering/pause.                                                     | Emit device/streamed step changes at playback start, and derive combined-WAV changes from media time.                                                                                                              | Device `onstart`/media events are synchronization signals, not acoustic latency evidence.                                                                       |
| Reading's phonics-error branch left prior microphone intent suspended.                                                                                                      | Restore prior reading/retry capture after a genuine current-turn failure; ignore stale/aborted turns. Practice retains its existing generation/capture cleanup.                                                    | Real microphone restoration on APK requires acceptance.                                                                                                         |

## Offline preference

The user's follow-up explicitly prefers offline TTS. No cloud opt-in was added.
`local_only` prefers a ready matching on-device model/native engine. A local
worker using an offline model remains available for regional voices without a
matching bundled model; it is different from Google/paid cloud synthesis.
Browser voices explicitly marked as network services are excluded under this
policy. Android native voice selection excludes network-only voice packs and
does not silently read with an unverified language-default voice.

The bundled WASM catalog has Northern female and male models. This change does
not claim that it supplies all named Central/Southern voices offline. Model
assets must be downloaded/cached before genuinely disconnected first use.

## Shared guidance inventory

These features already use `useSpeechPlayer`/`TtsPlayback`, so they inherit the
guidance lane, per-turn voice snapshot, routing and volume fixes:

| Feature                        | Entry point                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------- |
| Reading and phonics            | `components/reading/reading-screen.tsx`                                       |
| Difficult words                | `components/reports/difficult-word-practice-panel.tsx`                        |
| AI tutor/coaching              | Reading's guarded speech helpers                                              |
| Comprehension                  | `components/reading/comprehension-question.tsx`                               |
| Word meanings/notebook         | `phonics-lesson-card.tsx`, `vocabulary-notebook-drawer.tsx`                   |
| Entertainment prompts          | `components/entertainment/entertainment-screen.tsx`                           |
| Memory game                    | `components/entertainment/memory-game/memory-game-screen.tsx`                 |
| Picture description            | `components/entertainment/picture-description/picture-description-screen.tsx` |
| Sentence shooter / magic quest | `components/entertainment/sentence-shooter/`                                  |
| Five-minute train              | `components/adaptive/five-minute-reading-train.tsx`                           |
| Chant instruction              | `components/karaoke/magic-rhythm-chant-panel.tsx`                             |
| APK/WebView                    | Same frontend player plus `ViReadNativeSpeechBridge.java`                     |

The offline-pack panel and the main offline reading path now also use the shared
player with `deviceOnly`. They do not play an unidentified saved recording as
the currently chosen teacher, and they cannot call a TTS service even when cloud
fallback was enabled elsewhere. A usable installed device voice or cached WASM
model is therefore required for speech while fully disconnected. Existing packs
and their files remain intact. This deliberately trades unknown-voice recording
playback for the selected shared offline voice. Page/close cleanup cancels it.

Parent encouragement notes and recorded-child replay are deliberate recordings
rather than selectable synthesized teacher voices. Karaoke music was not changed.

## Measurements

Known PCM fixture: 22,050Hz, 300ms, a 200ms vowel-like carrier with a 40ms quiet
onset and 60ms quiet release. This is deterministic generated signal data, not a
recording of a child or of speaker output. The actual worker function was run
against baseline/current source in Node VM.

| Metric                                                      | Baseline |  Changed |
| ----------------------------------------------------------- | -------: | -------: |
| Input samples                                               |    6,615 |    6,615 |
| Output samples                                              |    6,394 |    6,615 |
| Quiet nonzero samples (0.0002 < absolute amplitude < 0.008) |       72 |    2,100 |
| Peak absolute amplitude                                     | 0.519997 | 0.519997 |
| Clipped samples (absolute amplitude >= 0.999)               |        0 |        0 |

| Requested acoustic measurement                               | Before       | After        |
| ------------------------------------------------------------ | ------------ | ------------ |
| Reading: 20 prepared taps, audible-onset p95 <=300ms         | Not captured | Not captured |
| Difficult words: 20 prepared taps, audible-onset p95 <=300ms | Not captured | Not captured |
| First/uncached tap <=800ms                                   | Not captured | Not captured |
| Server unresponsive, audible fallback onset                  | Not captured | Not captured |

Unit tests check dispatch within 100ms of simulated time on the ready-device
path and bounded waiting for a nonresponsive source. These are **not** substitute
measurements for any cell above. No p95 acoustic SLA is marked as passed.

## Real-world access and listening

The signed-in production account was inspected. Searching “Bé Thỏ” across all
grades returned no matching book, so the exact requested production case could
not be completed with that account. No book content or child audio was logged.

ADB twice failed to start/connect to its server at port 5037. Gradle's requested
unit run also could not connect to its daemon; a second daemon configuration
attempt failed at the same boundary. This is not an Android test pass.

The desktop/mobile Playwright command was attempted with the existing isolated
fixture configuration. Its development-server preparation produced no completed
tests and was interrupted; no browser pass is claimed. No approved acoustic
loopback capture facility is installed in the available Python environment.

Chrome Windows and Android APK speaker output: **chưa xác minh âm thanh thật**.
No before/after score is assigned for clarity, tones, rasp/cutoff, or naturalness.

## Verification log

- Baseline focused run: 3 files, 14 tests passed.
- New routing/lifecycle regressions before implementation: 7/7 failed.
- New signal-preservation regression before DSP fix: failed.
- Intermediate targeted routing/signal/recovery run: 3 files, 13 passed.
- Broad domain run: 96 files, 1,226 passed, 2 failed, 1 skipped. The failures were
  a one-shot voice-enumeration fixture and the strict voice-preview fallback
  regression; both were addressed and included in subsequent scoped runs.
- A later 9-file focused run: 91 passed, 1 failed because its media mock emitted
  `ended` before the `play()` promise could signal start. The fixture was changed
  to emit completion in a later task, preserving all highlight assertions.
- TypeScript passed during implementation. Full lint had no errors and ten
  existing warnings after the guidance-lane lint fix. Formatting and all 11
  i18n catalogs passed. Final command receipts are appended before handoff.

Fresh focused receipts after the production edits:

- Five suites / **116 passed**, including `reading-screen`,
  `local-voice-and-phonics-sync`, `vercel-zero-delay-full-voice-sync`,
  `child-voice-playback` and `native-speech-bridge`.
- Full `npm run verify` passed i18n, formatting, lint (ten existing warnings)
  and TypeScript, then entered the complete unit suite. One preview watchdog
  fixture still specified a network voice in `local_only`; changing that
  fixture to an available local voice passed the isolated regression
  (**1 passed, 34 intentionally filtered out**). The suite's remaining results
  are not represented as a full green gate until the command completes.
- GitHub Android CI compiled production and test Java successfully, then ran
  **62 JVM tests, 60 passed / 2 failed**. The two previous tests expected network
  voices to count as offline options and to override an available offline
  fallback. Their expectations now require offline availability, accurate
  mismatch reporting, and selection of a matching offline male voice when one
  exists. The new volume and network-only regressions did not fail. The updated
  Android suite subsequently passed **JVM tests + Java compile + lintDebug** on
  GitHub run `47085059776`, job `144178779048` (`BUILD SUCCESSFUL in 42s`). This
  source is unchanged by the subsequent frontend offline-reader patch.
- Shared voice/preview fixture corrections: **44 passed / 2 files**.
- Offline-reader follow-up: **103 passed / 3 files**, then a fresh **21 passed /
  2 files** after fixing the pack text field/fixture. Fresh TypeScript and scoped
  ESLint passed after this follow-up. Counts overlap; they are not summed.
- The broad frontend run started while remediation was ongoing and used earlier
  fixtures. Its final aggregate is historical evidence, not a frozen-source
  release gate. Fresh scoped runs and CI on the final PR head are the completion
  gates for the patch; neither substitutes for real audio acceptance.
- PR: <https://github.com/trancuong3/capstone1/pull/250>, draft, unmerged.

No deployment configuration, database schema, Supabase/RLS, OCR runtime, hosted
service plan, or dependency manifest was changed. No merge or paid-service setup
is authorized by this report.

## Remaining acceptance

CI follow-up for PR #250 (`a47c68b6`): the three failed frontend jobs all reported
the same two regressions, with 3,921 tests passing and one skipped. The Android
pause/resume fixture awaited a rejection even though offline native playback was
now intentionally available. The warm-WASM fixture still expected a server call.
Both contracts now reflect offline-first playback. Pause/resume and the exact
remaining phrase are retained; a separate cold-model scenario still checks one
failed phonics request followed by every spelling step without per-step HTTP.
Fresh local verification: 11/11 tests passed, TypeScript, scoped ESLint, Prettier
and whitespace checks passed. Runtime code, test timeouts and CI gates were not
changed in this follow-up. New CI results are tracked on the PR.

1. Finish final frontend/CI on the final PR head. Android native compile/tests/lint
   have passed; physical Android playback remains separate.
2. Test the shared offline readers on a disconnected device with voice/model
   assets already prepared, including missing-assets recovery.
3. Make the requested public book available to the testing account, then check
   both buttons using bé, sớm, nắng, thấp, thập and a short punctuated passage.
4. Capture at least 20 prepared speaker-output onsets per flow and separate
   first/uncached/failure trials. Record exceptions; do not count button changes,
   promises or engine callbacks as sound.
5. Listen on laptop and phone speakers with both personas/regions; test rapid
   clicks, word/page/navigation cancellation, offline-after-load and microphone
   restoration. Keep this PR a draft until the real-audio evidence is reviewed.

GOAL: Clear, immediate offline-first child guidance, with honest acoustic gates.
ROOT: Cold-model routing, per-instance exclusion, per-step transport reselection,
premature highlights, mismatched identity/volume, and threshold signal loss.
VERIFIED: Source tree parity, failing baseline regressions, PCM comparison and
command receipts above; acoustic acceptance is explicitly unverified.
NEXT: Complete the listed remaining acceptance; do not merge on mocked evidence.
DO_NOT_REPEAT: Do not infer real latency/voice quality from simulated audio,
replace spelling with a whole-word recording, lower global volume to mask rasp,
or change deployment/OCR/production database settings.
BASE: `e8c1937f336ff75564af3fb90eb50a79c41bde87`.
