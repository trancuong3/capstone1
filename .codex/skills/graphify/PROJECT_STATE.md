# ACTIVE STATE

STATUS: COMMITTED_MAIN
GOAL: Reduce waiting and taps from shelf to first verified Vietnamese text. Keep repeated speech, warn about OCR digit artifacts, and provide reproducible evidence for the ViRead research demo.
ROOT: Opening through details required three requests. Word/layout reads shared four DB trips. Tesseract page pixels can be read during batched VietOCR. A quote can resemble a stray digit. A stale ASR tail can erase a real repeated syllable after an empty turn.
VERIFIED: Chromium shelf 3 GETs to 1, first visible word 1636.5 to 457 ms at 390px with 350 ms simulated delay. Recheck 1612 to 442.5 ms. PG17 checks protect owner, approval and revision, first text only through 120 pages. OCR on 63 synthetic pages preserved 93/5752 errors and matched all 126 pairs, total time down 7.83% on warm Windows. New number layouts kept 39 original groups, flagged 3/4 extras. ASR controller 35/35, replay statistics unchanged across 504 FLEURS mixtures, 189 ViMD clips and 16 single-word trials. Evidence and offline demo in docs/research/viread-reading-lab/README.md.
NEXT: Use docs/research/viread-reading-lab/PROMPT_NHOM.md for the independent school and family pilot under docs/research/field-pilot/. Recheck real devices, permitted photos and model rights before making deployment or efficacy claims.
DO_NOT_REPEAT: Preserve dirty work. No Vercel tests, deployment, .env edits, real sensors in automation, private data, local model caches or ViMD assets in Git. Keep A/B protocol, 320 ms overlap and noise defaults. Do not infer reading errors or diagnose vision from uncertain signals.
BASE: 19b124e93775cced0fdec480bcafb2d9e533301e, PR #306 on main after pull, 2026-12-17 in Vietnam.
