# Speech and AI reliability

Branch: `linh-speech-ai-reliability`, from clean `main` at `4ba0eaea`.

## Delivered changes

### Karaoke

The scoring search included the previous syllable in its 750 ms lookback
whenever the current text differed. A wrong single syllable then became an
unassessed count mismatch. Equal-count, near-complete coverage of the actual
timed segment now identifies substitutions; tolerance is bounded to 150 ms or
20% of the segment. Vietnamese tones remain significant. Partial speech,
ambiguous repeats, extra words and failed capture are not automatically wrong.

The child view keeps free/scored singing and Start prominent. Extra practice
modes, autopilot/helpers, pitch display, key adjustment and acoustic breakdown
are closed details. Right/wrong/skipped counts, replay and practice stay visible.

### Spelling in reading and difficult-word practice

Removed forced generic-device-voice warmups, preserved the selected named voice
in phonics routing, and removed whole-word audio masquerading as a completed
spelling lesson. Sequential step fallback remains available. The worker now
rejects missing phonemes, empty units and silent/invalid PCM rather than
silently omitting a step. Phonics cache versions were bumped so previously
incomplete audio is not reused.

### Shared voice

Every short, phonics and timed speech request now sends the effective voice ID.
The active session lock reconciles a newer global preference, including a
selection made in another tab. Previously some endpoints silently chose their
own default or sent a stale voice and speed. Actual fallback voice identity is
reported accurately instead of claiming the requested regional voice was used.

### Generated read/delete and chant/delete activities

Both activities reused an assessment request ID when an unclear recording did
not consume a strike. The backend's legitimate idempotency lookup then replayed
that old failed result for new audio. Each actual recording now receives a
fresh UUID, including after remounting the same cached activity; network retries
of the same recording keep their ID.

Both comparisons now retain the shared token-based assessment rather than
overriding an incorrect result with substring matching (for example `lung linhx`
must not match `lung linh`). Final capture quality is read after recording stops.
Capture generations and abort signals prevent a post-TTS cooldown or late
recognition result from reopening a microphone/updating a departed activity.
Empty capture is distinguishable in diagnostics. Existing completion/expiry/
child-switch cleanup of ephemeral content remains in place.

Generated-content cache keys now include teacher gender: changing Cô/Thầy no
longer reuses the other persona's prompts during the 60-second cache window.
No database migration or new hosted service is required.

## Diagnostics

To inspect the actual expected text, final transcript, assessment, capture
quality and errors in this tab, enable this in browser devtools:

```js
sessionStorage.setItem("viread:speech-debug", "1");
```

Console entries use `[ViRead speech assessment]`. Disable with:

```js
sessionStorage.removeItem("viread:speech-debug");
```

Diagnostics default to off, do not upload/store audio, and do not persist
transcripts. Karaoke reports native capture ranges and class counts. Both
generated activities report target/heard text, verdict and empty/error evidence.
These are recognition/comparison diagnostics, not proof of phonetic correctness.

## Verification

- Karaoke: 13 files / 168 tests passed; final UI refinement also passed focused
  stage, mobile and autopilot checks. Three timing/substitution regressions
  failed before the fix.
- Reading/phonics: 8 files / 121 tests passed, plus 3 files / 27 worker/integrity/
  instant-playback tests. Four audio-integrity regressions failed before fixes.
- Voice synchronization: 5 suites / 104 tests passed, plus 15 global/regional
  checks after correcting actual fallback identity. Six request/voice regressions
  failed before the fix.
- Backend AI: 18 tests passed, including two new red-to-green persona-cache
  tests and existing generation fallback, authorization, rate limit, completion
  idempotency and ephemeral-storage contracts. Tests use mock transports/DBs.
- Frontend generated activities/diagnostics: final **23 tests / 3 files passed**,
  including fresh recording IDs after cached remount, cancellation during TTS
  cooldown, recovery after backgrounding during assessment and ignored late
  responses. These six lifecycle regressions failed before the fixes.
- Scoped ESLint/format checks passed for agent changes; final integration
  TypeScript, browser and root gates passed as detailed below.

Final integration checks:

- `npm run typecheck`: exit 0 after the final runtime edits and generated-cache
  cleanup. Scoped ESLint, Prettier and `git diff --check`: exit 0.
- `npm run i18n:check`: all 11 language catalogs complete, exit 0.
- First browser run: 7/10 passed. A book-reading assertion expecting exactly
  one phonics request was stale: selected-voice warmup and playback now request
  the same complete lesson. The assertion now checks the latest lesson's exact
  spoken steps, selected Central voice and privacy mode. The first desktop
  scoring case also timed out during initial actionability; the same mobile
  case passed. No product/force-click workaround was introduced for that timeout.
- Frozen-source rerun in a fresh isolated Next cache: **6/6 passed** on desktop
  and mobile, covering existing scored singing/practice retention, a newly
  added wrong-timed-syllable regression and book-reading voice/spelling. The
  wrong-word case shows `Chưa đúng: 1`, `Bỏ qua: 0` live and in the final card.
  Its mobile screenshot and the simpler desktop karaoke stage were inspected.
- The initial run separately passed desktop/mobile stage controls, difficult-
  word spelling and dashboard voice persistence. They were not repeated after
  the unrelated generated-activity cancellation change.
- Next's automatic instruction/config drift was restored to baseline; no
  dependency pins, secrets, database schema or generated media were added.

Verification used the existing installed Next 16.3.4 / Vitest 5.0.0 environment;
the checkout declares newer versions. No dependency install/lockfile change was
part of this patch. External provider availability and real synthesis/STT remain
separate from the mocked/provider-routing regressions above.

Counts above are separate runs and overlap; they are not a unique grand total.
Backend asyncio tests require loopback access on this Windows sandbox; restricted
execution blocked event-loop setup before test code. Re-running the mock tests
outside that restriction passed. Stale generated Next route validators from the
prior checkout were moved to a local ignored backup and regenerated with
`next typegen` before the final TypeScript gate.

## Limits

Synthetic captures, provider mocks and public/reference text validate routing,
word alignment and lifecycle behavior. Real child-voice accuracy and acoustic
pronunciation quality have not been measured in this task. Offline WASM ships
only Northern male/female voices: a named Central/Southern voice requires its
configured provider/cache. When fallback is needed, the app reports it honestly.
No production deployment, paid-provider call, physical microphone recording or
database migration was performed during verification.

## Checkpoint

- GOAL: Complete the four requested speech/AI fixes on the new linh branch.
- ROOT: Timing-only wrong-word loss; incomplete phonics accepted as success;
  inconsistent voice IDs/locks; duplicate recording IDs and stale async captures.
- VERIFIED: Domain gates above; final AI 23/23, backend 18/18, browser 6/6,
  TypeScript, scoped lint/format, i18n and whitespace checks exit 0.
- NEXT: No remaining implementation/check work in the requested local scope.
  Git publication is tracked in the branch/commit history; no deployment.
- DO_NOT_REPEAT: Do not infer child accuracy from synthetic events, award a
  target substring, reuse recording IDs for new audio, or replace spelling with
  a whole-word recording while claiming all steps completed.
- BASE: `4ba0eaea`.
