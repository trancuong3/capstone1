# ACTIVE STATE

STATUS: COMMITTED_MAIN
GOAL: Improve ViRead reading accessibility, speed, camera scanning and Vietnamese OCR/ASR under noise. Deliver reproducible research and a local demo for school and startup discussions.
ROOT: Phone JPEG EXIF was applied twice. Fixed waits delayed feedback. Fast first page, verified text by revision, strict actor changes, and opt-in camera comfort belong in separate flows. ASR filter improvements vary by scene. Never interpret machine uncertainty as a reading error or infer disease.
VERIFIED: OCR repeated words reproduced on 15 generated pages, 18 wrong transfers down to 0, 287 correct retained. Primary OCR held 93/5752 character errors. All 14 real-engine gates passed. Simulated Chromium checks cover one deliberate start, interruption, 320px controls, self-paced feedback and catalog text lookahead. See docs/research/viread-reading-lab/README.md.
NEXT: Team handoff in docs/research/viread-reading-lab/PROMPT_NHOM.md. Field research belongs to the collaborator working under docs/research/field-pilot/. Check model rights before commercial distribution.
DO_NOT_REPEAT: Preserve dirty work. Do not deploy, change .env, commit private data, activate real sensors in automation, or alter the existing A/B protocol. Keep local model caches and ViMD assets out of Git.
BASE: 49dccf4c2d4180e4e6610c7fe978979558b0f849 on main after pull, 2026-12-16.
