# Admin Karaoke One-File Simple Mode Automation (G08 P0 — ViRead Play & Learn V4.0)

- **Updated:** 2026-12-03
- **Branch:** `linh-karaoke-auto-import`
- Browser analysis runs locally. Optional Groq transcription uses the configured provider account. Demucs/CTC runs in a separate worker environment, with bounded concurrency and audio-minute reservations. This is not a guarantee of zero hosting or inference costs.

---

## 1. Architecture Overview

Selecting one MP3 starts analysis and import automatically. The system extracts metadata, resolves lyrics, compares supplied lyrics with the recording and queues background processing when a worker is alive. A unique byte-identical published recording can supply its existing synchronized lyrics. Uncertain results remain drafts for review. Source notes and rights/child-safety confirmations can be provided before upload, enabling automatic publication only when the import passes its checks. The advanced editor remains available.

```mermaid
flowchart LR
    A["Admin thả 1 file MP3"] --> B["Browser: lấy mẫu đầu, giữa, cuối<br/>Tự bắt đầu nhập bài"]
    B --> C["POST /api/v1/karaoke/admin/songs/simple-import<br/>(require_admin_id)"]
    C --> D["mutagen ID3v2 Inspector<br/>(TIT2, TPE1/TCOM, APIC→WebP, SYLT, USLT/LRC)"]
    D --> E{"Tìm và đối chiếu lời với bản thu"}
    E -->|1| E1["Embedded SYLT / LRC<br/>(EMBEDDED_SYNCED)"]
    E -->|2| E2["Admin text / USLT<br/>(distributed + NEEDS_TIMING_CHECK)"]
    E -->|3| EM["Bản thu trùng SHA-256 trong thư viện<br/>(MATCHED_RECORDING)"]
    E -->|4| E3["Groq whisper-large-v3-turbo<br/>(verbose_json + NEEDS_REVIEW flags)"]
    E -->|5| E4["Instrumental / No key<br/>(requires_lyrics_input = true)"]
    E1 & E2 & E3 & EM & E4 --> F["Supabase Storage + Draft Version<br/>+ KaraokeMusicalProfile (best-effort)"]
    F --> W["Worker nếu đang hoạt động<br/>Tách giọng, căn lời, tự áp dụng vào bản nháp"]
    F --> P{"Đã xác nhận trước và đủ điều kiện?"}
    P -->|Có| I
    P -->|Không| G["Kiểm tra các câu được đánh dấu"]
    W --> G
    G --> H["Bước 3: 2 Checkbox An Toàn (Unchecked default)<br/>+ Editable source_note / usage_note"]
    H --> I["POST /api/v1/karaoke/admin/songs/{id}/simple-publish<br/>(delegates to KaraokeService.publish)"]
```

---

## 2. Backend Components & Contracts

### 2.1 Rich MP3/ID3v2 & LRC Extraction (`backend/app/services/karaoke_media_service.py`)
Preserves all existing functions (`AudioMetadata`, `read_upload`, `inspect_audio`, `normalize_cover`) unchanged and adds:

- **`extract_mp3_metadata(data: bytes, filename: str = "") -> dict`**:
  - Validates MP3 bytes through existing `inspect_audio()` (enforcing `<= 20 MiB`, valid MPEG Layer III, `1..300,000 ms`, SHA-256).
  - Extracts `TIT2` (title, falling back to cleaned filename via `clean_filename_title()` stripping track prefixes like `01_` / `02 -` and noise tags like `[320kbps]`, `(Official Audio)`).
  - Extracts `TPE1` (artist) with `TCOM` (composer) fallback.
  - Extracts embedded `APIC` cover art, passing raw bytes safely through existing `normalize_cover()` (decompression-bomb guard, `<= 4096 px`, non-animated JPEG/PNG/WebP, EXIF stripping, WebP output `<= 2 MiB`). Corrupt or oversized `APIC` frames are safely skipped without failing MP3 import.
  - Extracts `USLT` unsynced lyrics and `SYLT` synced lyrics (or inline `[mm:ss.xx]` LRC timestamps inside `USLT`) into valid ViRead `lyrics` JSON (`{"format_version": 1, "lines": [...]}`).
- **`parse_lrc_text(lrc: str, duration_ms: int, *, include_syllables: bool = True) -> dict`**:
  - Parses `[mm:ss.xx]`, `[mm:ss.xxx]`, multi-timestamp lines, and `[offset:+/-ms]` headers while stripping metadata tags (`[ti:...]`, `[ar:...]`, etc.).
  - Produces strictly non-overlapping, schema-validated `format_version: 2` syllable-timed ViRead `lyrics` (falling back cleanly to `format_version: 1` if audio duration cannot fit 1 ms per syllable) along with honest `confidence` metadata (`line_starts: "EXACT_LRC"`, `line_ends: "NEXT_LINE_OR_DURATION_ESTIMATE"`, `syllables: "PROPORTIONAL_ESTIMATE"`).

### 2.2 One-File Auto-Import & Compliant Publish (`backend/app/api/routes/karaoke_simple_import.py`, `backend/app/services/karaoke_simple_import_service.py`, `backend/app/schemas/karaoke_simple_import.py`)
Router (`router = APIRouter()`) is mounted under `/karaoke` (full prefix `/api/v1/karaoke`):

1. **`POST /admin/songs/simple-import`** (`201 Created`, protected by `require_admin_id`):
   - Accepts multipart form: required `audio` MP3 file plus optional `title`, `author`, `min_grade`, `max_grade`, `lyrics_text`, `audio_type`, `bpm`, `estimated_bpm`, `auto_transcribe` (default `True`), `source_note`, `usage_note`, `rights_confirmed` (default `False`), `child_safe_confirmed` (default `False`), `auto_publish` (default `False`). Browser BPM is a fallback after explicit and embedded tempo.
   - **Lyrics priority and validation:**
     1. Embedded `SYLT` or LRC timestamps in `USLT` → `lyrics_source = "EMBEDDED_SYNCED"`. Invalid/clamped timestamps require review. For vocal/unknown recordings, enabled transcription also checks supplied words at their recording positions. Unavailable or unreliable recognition leaves review flags.
     2. Admin-provided `lyrics_text` (parsed as LRC if timestamped, otherwise evenly distributed with `NEEDS_TIMING_CHECK` flags) or embedded plain `USLT` → `lyrics_source = "ADMIN_TEXT"` or `"EMBEDDED_UNSYNCED"`.
     3. Without supplied/embedded lyrics, one unique published recording with matching SHA-256, duration and timing binding supplies `MATCHED_RECORDING` lyrics before calling ASR. This identifies the exact file, not a remix or another performance, and does not copy consent.
     4. Optional **Groq `whisper-large-v3-turbo`** (`response_format=verbose_json`, segment/word timestamps, `language=vi`) runs when configured and enabled for vocal/unknown audio. It flags low confidence, estimated timestamps and malformed word alignment, and excludes promotional boilerplate. One bounded retry handles transient 429/502/503/504 responses.
     5. Without usable lyrics, the import retains a draft with `lyrics_source = "NONE"` and `requires_lyrics_input = True`.
   - Persists real `KaraokeSong` + `KaraokeSongVersion` (`DRAFT`) using existing `KaraokeRepository` and `KaraokeStorage` paths (`songs/{song_id}/versions/{version_id}/audio/{uuid}.mp3` and optional `covers/{uuid}.webp`), preserving SHA-256 timing binding (`timed_audio_sha256`), short transactions (Storage I/O always outside DB locks), and orphan cleanup.
   - Saves a compact profile in a separate transaction without replacing a measured worker profile with an estimate. Failed media uploads/initial commits clean up their objects. Queue or publication failures after a successful import return the committed draft.
   - `auto_publish` requires trusted timing, no review flags, no active processing job, notes and both explicit confirmations. `published` reports the actual result. Raw ASR and unreviewed worker output are not automatically published.
2. **`POST /admin/songs/{song_id}/simple-publish`** (`200 OK`, protected by `require_admin_id`):
   - Enforces explicit unchecked-by-default compliance: rejects with HTTP `422` unless `rights_confirmed == True` AND `child_safe_confirmed == True` AND non-empty `source_note` & `usage_note`.
   - Applies inline edits (metadata, notes, reviewed/tap-synced lyrics) via `KaraokeService.save()` and delegates final publication to `KaraokeService.publish()`, preserving `content_issues()`, `_publication_issues()`, `_media_available()`, and optimistic `expected_revision` locking.

---

## 3. Frontend Components & Client DSP

### 3.1 Browser Web Audio Classifier (`frontend/lib/karaoke/audio-type-classifier.ts`)
- Pure TypeScript DSP runs in the Admin's browser without an external DSP dependency.
- Decodes audio via `AudioContext.decodeAudioData()` with cancellation, a bounded UI wait and context cleanup. Samples up to 24 seconds across the beginning, middle and end, and computes:
  - **Mid/Side stereo vocal energy ratio** (`300–3400 Hz` energy in `(L+R)/2` vs `(L-R)/2`).
  - **Vocal-band spectral energy ratio** (`300–3400 Hz` / `50–8000 Hz` via inline 1024-point Hann-windowed radix-2 FFT).
  - **Syllabic dynamic modulation (`2–8 Hz`)** and **voiced pitch periodicity (`140–700 Hz`)**.
  - **Onset-flux BPM estimation (`60–180 BPM`)** with 3-tap smoothing, mild children's-song tempo prior (resolving 60/120 BPM octave ambiguity), and parabolic peak interpolation.
- Returns `{ audioType: 'VOCAL_FULL' | 'INSTRUMENTAL_ONLY' | 'UNKNOWN', estimatedBpm, confidence, guidanceVi, metrics }`.

### 3.2 Simple Mode UI & Workspace Integration
- **`frontend/lib/api/karaoke-simple-import-service.ts`**: Strict Zod-validated client for `/karaoke/admin/songs/simple-import` and `/karaoke/admin/songs/{songId}/simple-publish`.
- **`frontend/components/admin/karaoke/karaoke-simple-upload-screen.tsx`**:
  - **Bước 1 — Chọn 1 file MP3**: Drag-drop/pick MP3 automatically starts import once. Weak instrumental predictions do not suppress transcription. Optional settings include lyrics/grade and source confirmations. Manual retry remains available.
  - **Bước 2 — Kiểm tra nhanh (Review by Exception)**: Audio playback preview, detected metadata & cover art badge, highlights **only** flagged lines (`NEEDS_REVIEW` / `NEEDS_TIMING_CHECK`) with inline text edit & seek-to-play, 1-step inline lyrics box for instrumental tracks, and inline **1-pass Spacebar Tap-to-Sync** mini-mode.
  - **Bước 3 — Xác nhận an toàn & Xuất bản**: Visible pre-filled editable `source_note` & `usage_note` (never hidden in `<details>`), two explicit **unchecked-by-default** compliance checkboxes (`rights_confirmed` & `child_safe_confirmed`), **"Xuất bản ngay"** (disabled until both checked + valid timed lyrics), and 1-click **"Chỉnh sửa nâng cao"**.
- **`frontend/components/admin/karaoke/karaoke-workspace-screen.tsx`**:
  - Makes **Simple Mode** the default on `/admin/karaoke/new` whenever the current backend is reachable (even when offline Demucs worker `capabilities.enabled` is `false`!), while preserving old-backend 404 fallback, 401/403 error alerts, published-song draft gate, existing Wizard Mode for existing processing jobs, and 1-click **"Chỉnh sửa nâng cao"** toggle to `KaraokeEditorScreen`.
- **`frontend/components/admin/karaoke/syllable-timing-editor.tsx`**:
  - Fixed idle 60fps paused `requestAnimationFrame` loop (`L67–76`): rAF now schedules **only** when `player?.playing` is true, cancelling immediately on pause and syncing `setTime()` cleanly on mount/mark.

---

## 4. Security & Safety Invariants Preserved

- **Admin RBAC**: Both endpoints require active database admin via `require_admin_id` plus repository role verification (`403` for parents/inactive accounts).
- **Recognition can be wrong**: Even high-confidence ASR can hallucinate on instrumental audio. Promotional-output filtering, timed transcript comparison and review flags reduce this risk; they do not establish perfect song identification or calibrated accuracy.
- **No Compliance Bypass**: Both checkboxes default to `false` on client and server; `simple_publish` refuses `422` unless both confirmations and non-empty `source_note`/`usage_note` are present, and delegates final checks to `KaraokeService.publish()`.
- **No Secret Leakage**: `GROQ_API_KEY` stays strictly server-side and is never logged or echoed to responses.

## 5. Verification and remaining deployment dependency

Local Demucs rejected the instrumental sample with `NO_USABLE_VOCALS`. The pinned Vietnamese CTC runtime recognized and aligned 17 units from a local voice preview. These are runtime smoke checks, not a representative song-quality benchmark. Live Groq testing exposed confidently hallucinated promotional text, now covered by regression tests.

The local model environment and paths are configured outside Git. The current database connection returns `tenant/user not found`, preventing a real database-backed worker/import run. Restore the configured database connection before testing the complete live flow. No production migration or deployment is performed by these changes.
