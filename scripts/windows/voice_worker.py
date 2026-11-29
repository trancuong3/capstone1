"""ViRead Local Windows Voice Worker (Loopback 127.0.0.1:8010).

Runs completely isolated from the OCR Python environment so OCR ABI pins
(`numpy==1.26.4`, `protobuf==3.20.2`, `opencv-python-headless==4.10.0.84`,
`pytesseract==0.3.13`) remain untouched.

Provides:
  - Local Vietnamese STT: `sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`
  - Local 3-region Vietnamese TTS (`Bắc · Trung · Nam`): `VieNeu-TTS v3 Turbo` (ONNX CPU, 48 kHz)
  - Pitch-preserving speed control (`0.85x · 1.0x · 1.15x`) applied once at generation
  - Content-addressed WAV cache keyed by `(provider, voice_id, model_version, speed, mode, text_nfc)`
  - Sample-accurate step-timed phonics synthesis (`POST /tts/phonics`) for Grade-1 `Đánh vần`
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import io
import json
import logging
import math
import os
import re
import struct
import threading
import time
import unicodedata
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

try:
    import av
except ImportError:  # pragma: no cover - optional in backend unit-test venv
    av = None  # type: ignore[assignment]
try:
    import librosa
except ImportError:  # pragma: no cover
    librosa = None  # type: ignore[assignment]
import numpy as np
try:
    from scipy import signal as scipy_signal
except ImportError:  # pragma: no cover
    scipy_signal = None  # type: ignore[assignment]
try:
    import sherpa_onnx
except ImportError:  # pragma: no cover
    sherpa_onnx = None  # type: ignore[assignment]
try:
    import soundfile as sf
except ImportError:  # pragma: no cover
    sf = None  # type: ignore[assignment]
from fastapi import (
    FastAPI,
    File,
    Form,
    HTTPException,
    Request,
    Response,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

VOICE_RUNTIME_ROOT = Path(
    os.environ.get("VIREAD_VOICE_RUNTIME_DIR", r"F:\c1\tools\voice-runtime")
)
HF_CACHE_DIR = Path(
    os.environ.get("HF_HOME", str(VOICE_RUNTIME_ROOT / "hf-cache"))
)
os.environ.setdefault("HF_HOME", str(HF_CACHE_DIR))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
if (HF_CACHE_DIR / "hub").is_dir() and any((HF_CACHE_DIR / "hub").iterdir()):
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

try:
    from vieneu import Vieneu  # noqa: E402
    from vieneu_utils.core_utils import gaps_to_silence  # noqa: E402
    from vieneu_utils.phonemize_text import (  # noqa: E402
        _EMOTION_SPLIT_RE,
        _emotion_tag_token,
        _phonemize_cached,
        normalize_to_chunks_v3_with_gaps,
    )
except ImportError:  # pragma: no cover - optional in backend unit-test venv
    Vieneu = None  # type: ignore[assignment]
    gaps_to_silence = None  # type: ignore[assignment]
    _EMOTION_SPLIT_RE = re.compile(r"(\[[^\]]+\]|<\|emotion_\d+\|>)")
    _emotion_tag_token = None  # type: ignore[assignment]
    _phonemize_cached = None  # type: ignore[assignment]
    normalize_to_chunks_v3_with_gaps = None  # type: ignore[assignment]

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [voice_worker] %(message)s",
)
logger = logging.getLogger("viread.voice_worker")

SHERPA_MODEL_DIR = Path(
    os.environ.get(
        "VIREAD_SHERPA_MODEL_DIR",
        str(
            VOICE_RUNTIME_ROOT
            / "models"
            / "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
        ),
    )
)
STT_MODE = os.environ.get("VIREAD_STT_MODE", "ws").strip().lower()
if STT_MODE not in ("ws", "http"):
    STT_MODE = "ws"
STT_MODEL_VERSION = (
    os.environ.get("VIREAD_SHERPA_MODEL_VERSION", "").strip()
    or SHERPA_MODEL_DIR.name.lower()
)
TTS_PRECISION = os.environ.get("VIREAD_VOICE_TTS_PRECISION", "hybrid").strip().lower()
if TTS_PRECISION not in ("hybrid", "fp32", "int8"):
    TTS_PRECISION = "hybrid"
TTS_MODEL_VERSION = f"vieneu-v3-turbo-onnx-{TTS_PRECISION}-3.8.5"
TTS_THREADS = int(os.environ.get("VIREAD_VOICE_TTS_THREADS", "6"))
TTS_CACHE_DIR = Path(
    os.environ.get(
        "VIREAD_VOICE_TTS_CACHE_DIR", str(VOICE_RUNTIME_ROOT / "tts-cache")
    )
)
TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)

MAX_AUDIO_BYTES = 15 * 1024 * 1024
MAX_TEXT_CHARS = 8000
QUEUE_WAIT_SECONDS = 40.0
TTS_MEM_CACHE_MAX_ENTRIES = 192
_TTS_MEM_CACHE: OrderedDict[str, tuple[bytes, float]] = OrderedDict()
# Precompute 80Hz high-pass SOS filter once instead of solving filter design per STT call.
_HIGHPASS_80HZ_SOS = (
    scipy_signal.butter(2, 80.0, btype="highpass", fs=16000.0, output="sos")
    if scipy_signal is not None
    else None
)
_LATEST_INTERIM_SEQ_BY_SESSION: dict[str, int] = {}
_INTERIM_COUNTER = 0


def _mem_cache_get(key: str) -> tuple[bytes, float] | None:
    hit = _TTS_MEM_CACHE.get(key)
    if hit is not None:
        _TTS_MEM_CACHE.move_to_end(key)
    return hit


def _mem_cache_put(key: str, value: tuple[bytes, float]) -> None:
    _TTS_MEM_CACHE[key] = value
    _TTS_MEM_CACHE.move_to_end(key)
    while len(_TTS_MEM_CACHE) > TTS_MEM_CACHE_MAX_ENTRIES:
        _TTS_MEM_CACHE.popitem(last=False)


@dataclass(frozen=True, slots=True)
class LocalVoicePreset:
    voice_id: str
    preset_name: str
    display_name: str
    region: Literal["north", "central", "south"]
    region_label: str
    gender: Literal["female", "male"]
    style_label: str
    is_default: bool = False


CURATED_VOICES: tuple[LocalVoicePreset, ...] = (
    LocalVoicePreset(
        voice_id="local_north_truc_ly",
        preset_name="Trúc Ly",
        display_name="Cô Trúc Ly",
        region="north",
        region_label="Miền Bắc",
        gender="female",
        style_label="Tự nhiên, ấm áp",
        is_default=True,
    ),
    LocalVoicePreset(
        voice_id="local_north_ngoc_linh",
        preset_name="Ngọc Linh",
        display_name="Cô Ngọc Linh",
        region="north",
        region_label="Miền Bắc",
        gender="female",
        style_label="Kể chuyện dịu dàng",
    ),
    LocalVoicePreset(
        voice_id="local_north_thien_minh",
        preset_name="Thiện Minh",
        display_name="Thầy Thiện Minh",
        region="north",
        region_label="Miền Bắc",
        gender="male",
        style_label="Kể chuyện truyền cảm",
    ),
    LocalVoicePreset(
        voice_id="local_central_ngoc_tran",
        preset_name="Ngọc Trân",
        display_name="Cô Ngọc Trân",
        region="central",
        region_label="Miền Trung",
        gender="female",
        style_label="Tự nhiên, dịu dàng",
    ),
    LocalVoicePreset(
        voice_id="local_central_quang_son",
        preset_name="Quang Sơn",
        display_name="Thầy Quang Sơn",
        region="central",
        region_label="Miền Trung",
        gender="male",
        style_label="Tự nhiên, rõ chữ",
    ),
    LocalVoicePreset(
        voice_id="local_south_thuc_doan",
        preset_name="Thục Đoan",
        display_name="Cô Thục Đoan",
        region="south",
        region_label="Miền Nam",
        gender="female",
        style_label="Kể chuyện ấm áp",
    ),
    LocalVoicePreset(
        voice_id="local_south_my_duyen",
        preset_name="Mỹ Duyên",
        display_name="Cô Mỹ Duyên",
        region="south",
        region_label="Miền Nam",
        gender="female",
        style_label="Đọc truyện thiếu nhi",
    ),
    LocalVoicePreset(
        voice_id="local_south_thai_son",
        preset_name="Thái Sơn",
        display_name="Thầy Thái Sơn",
        region="south",
        region_label="Miền Nam",
        gender="male",
        style_label="Kể chuyện rõ ràng",
    ),
)

VOICE_BY_ID: dict[str, LocalVoicePreset] = {v.voice_id: v for v in CURATED_VOICES}
DEFAULT_VOICE_ID = "local_north_truc_ly"

WORD_TOKEN_RE = re.compile(r"\S+", re.UNICODE)


class TtsSynthesisRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    voice_id: str = Field(default=DEFAULT_VOICE_ID, min_length=1, max_length=128)
    speed: float = Field(default=1.0, ge=0.7, le=1.3)
    word_sample: bool = False
    stream: bool = False
    redact_quiz_blanks: bool = False
    format: Literal["wav", "pcm_f32le"] = "wav"
    words: list[str] | None = None


class TtsStreamRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    voice_id: str = Field(default=DEFAULT_VOICE_ID, min_length=1, max_length=128)
    speed: float = Field(default=1.0, ge=0.7, le=1.3)
    word_sample: bool = False
    redact_quiz_blanks: bool = False
    format: Literal["pcm_f32le", "wav"] = "pcm_f32le"


class TtsPrewarmRequest(BaseModel):
    voice_id: str | None = Field(default=DEFAULT_VOICE_ID, max_length=128)
    speed: float = Field(default=0.9, ge=0.7, le=1.3)
    texts: list[str] = Field(default_factory=list, max_length=32)


class PhonicsStepRequestItem(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    spoken_text: str = Field(min_length=1, max_length=240)
    pause_after_ms: int = Field(default=400, ge=80, le=2000)


class PhonicsSynthesisRequest(BaseModel):
    steps: list[PhonicsStepRequestItem] = Field(min_length=1, max_length=12)
    voice_id: str = Field(default=DEFAULT_VOICE_ID, min_length=1, max_length=128)
    speed: float = Field(default=1.0, ge=0.7, le=1.3)


class VoiceRuntimeEngine:
    def __init__(self) -> None:
        self.stt_recognizer: sherpa_onnx.OfflineRecognizer | None = None
        self.bpe_vocab: dict[str, float] = {}
        self.bpe_max_token_len: int = 1
        self.valid_tokens: set[str] = set()
        self.tts_engine: Any | None = None
        self.tts_engine_fp32: Any | None = None
        self.tts_engine_int8: Any | None = None
        self.stt_semaphore = asyncio.Semaphore(2)
        self.stt_decode_semaphore = threading.Semaphore(2)
        self.tts_semaphore = asyncio.Semaphore(1)
        self._load_lock = asyncio.Lock()
        self.active_stt_jobs = 0
        self.active_tts_jobs = 0
        self._prewarm_task: asyncio.Task[None] | None = None

    def _load_bpe_vocab_sync(self, model_dir: Path) -> None:
        tokens_path = model_dir / "tokens.txt"
        bpe_vocab_path = model_dir / "bpe.vocab"
        valid_tokens: set[str] = set()
        if tokens_path.is_file():
            for line in tokens_path.read_text(encoding="utf-8").splitlines():
                parts = line.split()
                if parts:
                    valid_tokens.add(parts[0])
        bpe_vocab: dict[str, float] = {}
        max_len = 1
        if bpe_vocab_path.is_file():
            for line in bpe_vocab_path.read_text(encoding="utf-8").splitlines():
                parts = line.split()
                if len(parts) < 2:
                    continue
                tok = parts[0]
                if tok in ("<blk>", "<sos/eos>", "<unk>"):
                    continue
                if valid_tokens and tok not in valid_tokens:
                    continue
                try:
                    score = float(parts[1])
                except ValueError:
                    continue
                bpe_vocab[tok] = score
                if len(tok) > max_len:
                    max_len = len(tok)
        self.valid_tokens = valid_tokens
        self.bpe_vocab = bpe_vocab
        self.bpe_max_token_len = max_len

    def encode_hotwords(
        self,
        keyterms: list[str] | None,
        *,
        max_phrases: int = 30,
    ) -> str | None:
        """Encode Vietnamese keyterms into valid uppercase Sherpa BPE token phrases separated by '/'."""
        if not keyterms or not self.bpe_vocab:
            return None
        encoded_phrases: list[str] = []
        seen: set[str] = set()
        for raw in keyterms:
            if len(encoded_phrases) >= max_phrases:
                break
            if not isinstance(raw, str):
                continue
            cleaned = unicodedata.normalize("NFC", raw).strip()
            if not cleaned:
                continue
            words = re.findall(r"[A-Za-zÀ-ỹĐđ0-9]+", cleaned.upper())
            if not words:
                continue
            phrase_tokens: list[str] = []
            ok = True
            for w in words[:8]:
                s = "\u2581" + w
                n = len(s)
                # Minimize token count first so whole words (▁TẤM, ▁Ô, ▁ĐƯỜNG) and
                # multi-char BPE prefixes (▁G + Ạ + O) match Sherpa's exact tokens
                # instead of splitting into standalone '▁' + single characters (which
                # bpe.vocab's negative rank scores would otherwise prefer).
                # Break equal-token ties by highest vocab score (earliest BPE rank).
                dp: list[tuple[int, float]] = [(10**9, -1e18)] * (n + 1)
                back: list[tuple[int, str] | None] = [None] * (n + 1)
                dp[0] = (0, 0.0)
                for i in range(n):
                    if dp[i][0] >= 10**9:
                        continue
                    end_lim = min(n, i + self.bpe_max_token_len)
                    for j in range(i + 1, end_lim + 1):
                        sub = s[i:j]
                        sc = self.bpe_vocab.get(sub)
                        if sc is None:
                            continue
                        cand_cnt = dp[i][0] + 1
                        cand_sc = dp[i][1] + sc
                        cur_cnt, cur_sc = dp[j]
                        if cand_cnt < cur_cnt or (
                            cand_cnt == cur_cnt and cand_sc > cur_sc
                        ):
                            dp[j] = (cand_cnt, cand_sc)
                            back[j] = (i, sub)
                if back[n] is None:
                    ok = False
                    break
                word_pieces: list[str] = []
                cur = n
                while cur > 0:
                    prev_entry = back[cur]
                    assert prev_entry is not None
                    prev_i, piece = prev_entry
                    word_pieces.append(piece)
                    cur = prev_i
                word_pieces.reverse()
                phrase_tokens.extend(word_pieces)
            if not ok or not phrase_tokens:
                continue
            phrase_str = " ".join(phrase_tokens)
            if phrase_str not in seen:
                seen.add(phrase_str)
                encoded_phrases.append(phrase_str)
        return "/".join(encoded_phrases) if encoded_phrases else None

    def select_tts_engine(
        self,
        *,
        word_sample: bool = False,
        is_phonics: bool = False,
        word_count: int = 0,
        region: str | None = None,
    ) -> tuple[Any, str]:
        del word_sample, is_phonics, word_count, region
        if self.tts_engine_fp32 is not None:
            return self.tts_engine_fp32, "fp32"
        if self.tts_engine_int8 is not None:
            return self.tts_engine_int8, "int8"
        assert self.tts_engine is not None
        return self.tts_engine, ("int8" if TTS_PRECISION == "int8" else "fp32")

    def load_models_sync(self) -> None:
        if self.stt_recognizer is None:
            if sherpa_onnx is None:
                raise RuntimeError("sherpa_onnx is not installed in this Python environment")
            encoder_path = SHERPA_MODEL_DIR / "encoder.int8.onnx"
            if not encoder_path.is_file():
                encoder_path = SHERPA_MODEL_DIR / "encoder.onnx"
            joiner_path = SHERPA_MODEL_DIR / "joiner.int8.onnx"
            if not joiner_path.is_file():
                joiner_path = SHERPA_MODEL_DIR / "joiner.onnx"
            decoder_path = SHERPA_MODEL_DIR / "decoder.onnx"
            if not decoder_path.is_file():
                decoder_path = SHERPA_MODEL_DIR / "decoder.int8.onnx"
            if not encoder_path.is_file() or not decoder_path.is_file():
                raise RuntimeError(
                    f"Missing Sherpa-ONNX Vietnamese STT model at {SHERPA_MODEL_DIR}"
                )
            t0 = time.perf_counter()
            self._load_bpe_vocab_sync(SHERPA_MODEL_DIR)
            bpe_vocab_path = SHERPA_MODEL_DIR / "bpe.vocab"
            recognizer_kwargs: dict[str, Any] = {
                "encoder": str(encoder_path),
                "decoder": str(decoder_path),
                "joiner": str(joiner_path),
                "tokens": str(SHERPA_MODEL_DIR / "tokens.txt"),
                "num_threads": 4,
                "sample_rate": 16000,
                "feature_dim": 80,
                "decoding_method": "modified_beam_search",
                "max_active_paths": 4,
                "blank_penalty": -0.05,
            }
            if bpe_vocab_path.is_file():
                recognizer_kwargs["modeling_unit"] = "bpe"
                recognizer_kwargs["bpe_vocab"] = str(bpe_vocab_path)
                recognizer_kwargs["hotwords_score"] = 1.5
            self.stt_recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
                **recognizer_kwargs
            )
            logger.info(
                "Loaded STT (%s, mode=%s) in %.2fs",
                STT_MODEL_VERSION,
                STT_MODE,
                time.perf_counter() - t0,
            )

        if Vieneu is None:
            raise RuntimeError("vieneu is not installed in this Python environment")
        need_fp32 = TTS_PRECISION in ("hybrid", "fp32") and self.tts_engine_fp32 is None
        if need_fp32:
            t0 = time.perf_counter()
            self.tts_engine_fp32 = Vieneu(
                mode="v3turbo",
                backend="onnx",
                precision="fp32",
                threads=TTS_THREADS,
            )
            _ = self.tts_engine_fp32.infer(
                "Xin chào.",
                voice="Trúc Ly",
                temperature=0.34,
                top_k=15,
                apply_watermark=False,
            )
            for _chunk in self.tts_engine_fp32.infer_stream(
                "Xin chào.",
                voice="Trúc Ly",
                temperature=0.34,
                top_k=15,
                apply_watermark=False,
            ):
                pass
            logger.info(
                "Loaded TTS fp32 (threads=%d, stream warmed) in %.2fs",
                TTS_THREADS,
                time.perf_counter() - t0,
            )
        need_int8 = (
            TTS_PRECISION == "int8" or self.tts_engine_fp32 is None
        ) and self.tts_engine_int8 is None
        if need_int8:
            t0 = time.perf_counter()
            self.tts_engine_int8 = Vieneu(
                mode="v3turbo",
                backend="onnx",
                precision="int8",
                threads=TTS_THREADS,
                babble_retries=0,
            )
            _ = self.tts_engine_int8.infer(
                "Xin chào.",
                voice="Trúc Ly",
                temperature=0.34,
                top_k=15,
                apply_watermark=False,
            )
            for _chunk in self.tts_engine_int8.infer_stream(
                "Xin chào.",
                voice="Trúc Ly",
                temperature=0.34,
                top_k=15,
                apply_watermark=False,
            ):
                pass
            logger.info(
                "Loaded TTS int8 (threads=%d, babble_retries=0, stream warmed) in %.2fs",
                TTS_THREADS,
                time.perf_counter() - t0,
            )
        self.tts_engine = self.tts_engine_fp32 or self.tts_engine_int8

    async def ensure_loaded(self) -> None:
        if self.stt_recognizer is not None and self.tts_engine is not None:
            return
        async with self._load_lock:
            if self.stt_recognizer is not None and self.tts_engine is not None:
                return
            await asyncio.to_thread(self.load_models_sync)


_FEMALE_COACHING_PHRASES: tuple[str, ...] = (
    "Con đọc tốt lắm, cô khen con!",
    "Con đọc tốt lắm.",
    "Mình cùng đọc tiếp nhé.",
    "Bây giờ con nghe câu hỏi nhé.",
    "Con trả lời đúng rồi, giỏi quá!",
    "Con chọn lại câu trả lời khác nhé.",
    "Con nghe cô đọc mẫu nhé.",
)
_MALE_COACHING_PHRASES: tuple[str, ...] = (
    "Con đọc tốt lắm, thầy khen con!",
    "Con đọc tốt lắm.",
    "Mình cùng đọc tiếp nhé.",
    "Bây giờ con nghe câu hỏi nhé.",
    "Con trả lời đúng rồi, giỏi quá!",
    "Con chọn lại câu trả lời khác nhé.",
    "Con nghe thầy đọc mẫu nhé.",
)
_PREWARM_COACHING_PHRASES: tuple[str, ...] = _FEMALE_COACHING_PHRASES
try:
    DEFAULT_PREWARM_SPEED = round(
        min(1.3, max(0.7, float(os.environ.get("VIREAD_VOICE_PREWARM_SPEED", "0.9")))),
        2,
    )
except ValueError:
    DEFAULT_PREWARM_SPEED = 0.9

_PREWARM_PENDING_KEYS: set[str] = set()
_PREWARM_ITEMS: OrderedDict[str, tuple[LocalVoicePreset, float, str]] = OrderedDict()
_PREWARM_WAKE_EVENT: asyncio.Event | None = None


def _core_coaching_phrases_for_preset(preset: LocalVoicePreset) -> tuple[str, ...]:
    return (
        _MALE_COACHING_PHRASES
        if preset.gender == "male"
        else _FEMALE_COACHING_PHRASES
    )


async def _prewarm_worker_loop() -> None:
    """Drain queued multi-voice prewarm items strictly when live TTS jobs are idle."""
    global _PREWARM_WAKE_EVENT
    if _PREWARM_WAKE_EVENT is None:
        _PREWARM_WAKE_EVENT = asyncio.Event()
    loop = asyncio.get_running_loop()
    while True:
        if not _PREWARM_ITEMS:
            _PREWARM_WAKE_EVENT.clear()
            await _PREWARM_WAKE_EVENT.wait()
            continue

        await asyncio.sleep(0.05)
        try:
            await runtime.ensure_loaded()
        except Exception as exc:
            logger.debug("TTS prewarm ensure_loaded skipped: %s", type(exc).__name__)
            _PREWARM_ITEMS.clear()
            _PREWARM_PENDING_KEYS.clear()
            continue

        if runtime.tts_engine is None:
            _PREWARM_ITEMS.clear()
            _PREWARM_PENDING_KEYS.clear()
            continue

        while runtime.active_tts_jobs > 0:
            await asyncio.sleep(0.20)

        if not _PREWARM_ITEMS:
            continue
        cache_key, (preset, prewarm_speed, phrase) = _PREWARM_ITEMS.popitem(last=False)
        _PREWARM_PENDING_KEYS.discard(cache_key)

        if _mem_cache_get(cache_key) is not None:
            continue
        wav_cache = TTS_CACHE_DIR / f"{cache_key}.wav"
        meta_cache = TTS_CACHE_DIR / f"{cache_key}.json"
        disk_hit = _read_disk_cache_entry(wav_cache, meta_cache)
        if disk_hit is not None:
            _mem_cache_put(cache_key, (disk_hit[0], float(disk_hit[1]["duration_seconds"])))
            continue

        try:
            await runtime.tts_semaphore.acquire()
            try:
                if runtime.active_tts_jobs > 0:
                    # Re-queue at front if a foreground user job arrived simultaneously
                    _PREWARM_ITEMS[cache_key] = (preset, prewarm_speed, phrase)
                    _PREWARM_ITEMS.move_to_end(cache_key, last=False)
                    _PREWARM_PENDING_KEYS.add(cache_key)
                    continue
                word_count = len(WORD_TOKEN_RE.findall(phrase))
                engine, active_prec = runtime.select_tts_engine(
                    word_sample=word_count <= 2,
                    is_phonics=False,
                    word_count=word_count,
                    region=preset.region,
                )
                wav_bytes, duration_s, cacheable = await asyncio.to_thread(
                    synthesize_single_utterance_sync,
                    engine,
                    phrase,
                    preset,
                    prewarm_speed,
                    word_count == 1,
                    active_prec,
                    loop,
                    False,
                )
                if cacheable:
                    _mem_cache_put(cache_key, (wav_bytes, duration_s))
            finally:
                runtime.tts_semaphore.release()
        except Exception as exc:
            logger.debug("TTS prewarm item skipped: %s", type(exc).__name__)


def enqueue_tts_prewarm(
    preset: LocalVoicePreset,
    speed: float,
    supplied_texts: list[str] | None = None,
) -> int:
    """Queue uncached phrases for background TTS synthesis and return count in < 5ms."""
    global _PREWARM_WAKE_EVENT
    norm_spd = normalize_speed(speed)
    active_prec = "int8" if (TTS_PRECISION == "int8" and runtime.tts_engine_fp32 is None) else "fp32"
    candidates: list[str] = []
    seen_texts: set[str] = set()

    for raw in (supplied_texts or [])[:16]:
        if not isinstance(raw, str):
            continue
        cleaned = unicodedata.normalize("NFC", raw).replace("\r\n", "\n").replace("\r", "\n").strip()
        if not cleaned or len(cleaned) > MAX_TEXT_CHARS or cleaned in seen_texts:
            continue
        seen_texts.add(cleaned)
        candidates.append(cleaned)

    for core_phrase in _core_coaching_phrases_for_preset(preset):
        cleaned = unicodedata.normalize("NFC", core_phrase).strip()
        if cleaned and cleaned not in seen_texts:
            seen_texts.add(cleaned)
            candidates.append(cleaned)

    queued = 0
    for phrase in candidates:
        word_count = len(WORD_TOKEN_RE.findall(phrase))
        cache_mode = "word" if word_count <= 3 else "sentence"
        cache_key = make_cache_key(
            voice_id=preset.voice_id,
            speed=norm_spd,
            mode=cache_mode,
            payload=phrase,
            precision=active_prec,
        )
        if _mem_cache_get(cache_key) is not None:
            continue
        if cache_key in _PREWARM_PENDING_KEYS:
            continue
        wav_cache = TTS_CACHE_DIR / f"{cache_key}.wav"
        meta_cache = TTS_CACHE_DIR / f"{cache_key}.json"
        if wav_cache.is_file() and meta_cache.is_file():
            # Still schedule fast memory-cache warm without counting as cold synthesis if desired,
            # or count queued warm-up cleanly when not yet in memory:
            _PREWARM_PENDING_KEYS.add(cache_key)
            _PREWARM_ITEMS[cache_key] = (preset, norm_spd, phrase)
            queued += 1
            continue
        _PREWARM_PENDING_KEYS.add(cache_key)
        _PREWARM_ITEMS[cache_key] = (preset, norm_spd, phrase)
        queued += 1

    try:
        loop = asyncio.get_running_loop()
        if _PREWARM_WAKE_EVENT is None:
            _PREWARM_WAKE_EVENT = asyncio.Event()
        if runtime._prewarm_task is None or runtime._prewarm_task.done():
            runtime._prewarm_task = loop.create_task(_prewarm_worker_loop())
        if queued > 0:
            _PREWARM_WAKE_EVENT.set()
    except RuntimeError:
        pass
    return queued


def _enqueue_startup_prewarm() -> int:
    """Queue core coaching phrases on startup and spawn `_prewarm_worker_loop` cleanly."""
    preset = VOICE_BY_ID[DEFAULT_VOICE_ID]
    return enqueue_tts_prewarm(preset, DEFAULT_PREWARM_SPEED, [])


async def _prewarm_coaching_phrases() -> None:
    """Pre-warm top deterministic coaching/quiz phrases in background when idle."""
    _enqueue_startup_prewarm()


runtime = VoiceRuntimeEngine()
app = FastAPI(title="ViRead Local Voice Worker", version="1.0.0")


def _get_worker_auth_token() -> str:
    return (os.environ.get("VIREAD_LOCAL_VOICE_WORKER_TOKEN") or "").strip()


def _is_authorized_headers(headers: Any, expected_token: str) -> bool:
    if not expected_token:
        return True
    direct = (headers.get("x-viread-worker-token") or "").strip()
    if direct and hmac.compare_digest(direct, expected_token):
        return True
    auth = (headers.get("authorization") or "").strip()
    if auth.lower().startswith("bearer "):
        candidate = auth[7:].strip()
        if candidate and hmac.compare_digest(candidate, expected_token):
            return True
    return False


@app.middleware("http")
async def _enforce_worker_token_middleware(request: Request, call_next: Any) -> Response:
    expected = _get_worker_auth_token()
    if expected and request.url.path != "/health":
        if not _is_authorized_headers(request.headers, expected):
            return JSONResponse(
                status_code=401,
                content={
                    "detail": {
                        "code": "WORKER_UNAUTHORIZED",
                        "message": "Unauthorized voice worker request.",
                    }
                },
            )
    return await call_next(request)


@app.on_event("startup")
async def _startup() -> None:
    eager = os.environ.get("VIREAD_VOICE_EAGER_LOAD", "1").strip() != "0"
    if eager:
        await runtime.ensure_loaded()
        if os.environ.get("VIREAD_VOICE_PREWARM", "1").strip() != "0":
            _enqueue_startup_prewarm()


def resolve_strict_voice(voice_id: str) -> LocalVoicePreset:
    normalized = (voice_id or "").strip()
    if not normalized:
        normalized = DEFAULT_VOICE_ID
    preset = VOICE_BY_ID.get(normalized)
    if preset is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "VOICE_NOT_FOUND",
                "message": f"Giọng đọc '{normalized}' không tồn tại trên máy này.",
            },
        )
    return preset


_VIET_DIACRITIC_RE = re.compile(
    r"[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
    r"ÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ]"
)
_VIET_ONSETS = (
    "ngh", "ng", "nh", "ch", "gh", "gi", "kh", "ph", "qu", "th", "tr",
    "b", "c", "d", "đ", "g", "h", "k", "l", "m", "n", "p", "q", "r", "s", "t", "v", "x", "",
)
_VIET_CODAS = ("nh", "ng", "ch", "c", "m", "n", "p", "t", "")
_VIET_VOWELS = set("aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ")
_LATIN_LETTER_VIET_NAMES: dict[str, str] = {
    "A": "a", "B": "bê", "C": "xê", "D": "đê", "E": "e", "F": "ép",
    "G": "gờ", "H": "hát", "I": "i", "J": "di", "K": "ca", "L": "lờ",
    "M": "mờ", "N": "nờ", "O": "o", "P": "pê", "Q": "quy", "R": "rờ",
    "S": "ét", "T": "tê", "U": "u", "V": "vê", "W": "vê kép", "X": "ích",
    "Y": "i", "Z": "dét",
}
_KNOWN_ACRONYMS = {
    "LEC", "LAB", "PDF", "AI", "TTS", "STT", "OCR", "API",
    "LAN", "APK", "URL", "HTTP", "HTTPS", "WIFI", "CPU", "GPU", "RAM",
    "THCS", "THPT", "USB", "SIM", "OTP", "QR",
}
_VIET_WORD_ABBREVIATIONS: dict[str, str] = {
    "SGK": "sách giáo khoa",
    "NXB": "nhà xuất bản",
}
_YEAR_RANGE_RE = re.compile(r"\b((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2})\b")
_CODE_HYPHEN_RE = re.compile(r"\b([A-Z]{2,5})-(\d{1,5})\b")
_PROGRESS_SLASH_RE = re.compile(
    r"\b(Câu|câu|Bài|bài|Trang|trang|Phần|phần|Mục|mục)\s+(\d{1,3})\s*/\s*(\d{1,3})\b",
    re.UNICODE,
)
_VIET_DATE_SLASH_RE = re.compile(
    r"\b(Ngày|ngày)\s+(\d{1,2})\s*/\s*(\d{1,2})(?:\s*/\s*(\d{4}))?\b",
    re.UNICODE,
)
_PERCENT_RE = re.compile(r"(?<=\d)\s*%(?!\w)")
_ALPHA_TOKEN_RE = re.compile(r"[A-Za-zÀ-ỹĐđ]+")
_PHONICS_SINGLE_CHAR_FIX: dict[str, str] = {
    "ă": "á",
    "â": "ớ",
    "đ": "đờ",
}


def _is_likely_vietnamese_syllable(word: str) -> bool:
    lower = unicodedata.normalize("NFC", word).lower()
    if not lower or len(lower) > 8:
        return False
    if _VIET_DIACRITIC_RE.search(lower):
        return True
    if word.upper() in _KNOWN_ACRONYMS:
        return False
    for onset in _VIET_ONSETS:
        if onset and not lower.startswith(onset):
            continue
        rest = lower[len(onset):]
        if not rest:
            continue
        for coda in _VIET_CODAS:
            if coda and not rest.endswith(coda):
                continue
            nucleus = rest[: len(rest) - len(coda)] if coda else rest
            if not nucleus or len(nucleus) > 3:
                continue
            if all(ch in _VIET_VOWELS for ch in nucleus):
                return True
    return False


def _spell_acronym_vietnamese(code: str) -> str:
    return " ".join(_LATIN_LETTER_VIET_NAMES.get(ch, ch.lower()) for ch in code.upper())


_QUIZ_CHOICE_LABEL_RE = re.compile(
    r"\b(Đáp án|đáp án|Câu|câu|Phương án|phương án)\s+([ABCD])\s*[:.\-–—]\s*",
    re.UNICODE,
)
_LEADING_CHOICE_LABEL_RE = re.compile(r"(?:^|(?<=\n))([ABCD])\s*[:.\-–—]\s*", re.UNICODE)
_MID_ELLIPSIS_RE = re.compile(
    r'(?:^|(?<=\s)|(?<=["“\'‘\(]))(?:…|\.{3,})(?=\s|["”\'’\),.!?]|$)',
    re.UNICODE,
)
_ASCII_ELLIPSIS_RE = re.compile(r"\.{3,}")
_TRAILING_QUOTE_DASH_RE = re.compile(r'[\s"“\'‘\(\[\-–—]+$', re.UNICODE)
_CHOICE_LETTER_SPOKEN: dict[str, str] = {
    "A": "a",
    "B": "bê",
    "C": "xê",
    "D": "đê",
}


def _collapse_tts_whitespace(text: str, *, preserve_line_breaks: bool) -> str:
    if not preserve_line_breaks:
        return re.sub(r"\s+", " ", text).strip()
    s = text.replace("\r\n", "\n").replace("\r", "\n")
    s = re.sub(r"[^\S\n]+", " ", s)
    s = re.sub(r" *\n *", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def _is_sentence_or_line_start(text: str, pos: int) -> bool:
    before_raw = text[:pos]
    before_stripped = _TRAILING_QUOTE_DASH_RE.sub("", before_raw)
    if not before_stripped:
        return True
    gap = before_raw[len(before_stripped):]
    if "\n" in gap:
        return True
    return before_stripped[-1] in ".!?:;…\n"


def _replace_viet_date_slash(match: re.Match[str]) -> str:
    prefix = match.group(1)
    day = int(match.group(2))
    month = int(match.group(3))
    year = match.group(4)
    if not (1 <= day <= 31 and 1 <= month <= 12):
        return match.group(0)
    if year:
        return f"{prefix} {day} tháng {month} năm {year}"
    return f"{prefix} {day} tháng {month}"


def normalize_vietnamese_tts_text(
    text: str,
    *,
    expand_ranges_and_codes: bool = True,
    for_phonics_step: bool = False,
    redact_quiz_blanks: bool = False,
    preserve_line_breaks: bool = False,
) -> str:
    raw_nfc = unicodedata.normalize("NFC", text or "").replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _collapse_tts_whitespace(raw_nfc, preserve_line_breaks=preserve_line_breaks)
    if not cleaned:
        return ""

    if not for_phonics_step:
        # Speak Quiz option prefixes clearly ("Đáp án B: Quyển sách." -> "Đáp án bê, Quyển sách.")
        # so TTS never stutters or swallows single-letter labels like "C:".
        cleaned = _QUIZ_CHOICE_LABEL_RE.sub(
            lambda m: f"{m.group(1)} {_CHOICE_LETTER_SPOKEN.get(m.group(2), m.group(2).lower())}, ",
            cleaned,
        )
        cleaned = _LEADING_CHOICE_LABEL_RE.sub(
            lambda m: f"{_CHOICE_LETTER_SPOKEN.get(m.group(1), m.group(1).lower())}, ",
            cleaned,
        )
        if redact_quiz_blanks:
            cleaned = _MID_ELLIPSIS_RE.sub(", chỗ trống, ", cleaned)
            cleaned = re.sub(r"(?:^|(?<=\n)),\s*chỗ trống", "Chỗ trống", cleaned)
        else:
            cleaned = _ASCII_ELLIPSIS_RE.sub("…", cleaned)
            cleaned = re.sub(r"[^\S\n]+…", "…", cleaned)
            cleaned = re.sub(r"…(?=[A-Za-zÀ-ỹĐđ0-9])", "… ", cleaned)

        cleaned = re.sub(r"[^\S\n]+,", ",", cleaned)
        cleaned = re.sub(r",(?:[^\S\n]*,)+", ",", cleaned)
        cleaned = re.sub(r"(?:^|(?<=\n)),\s*", "", cleaned)
        cleaned = _collapse_tts_whitespace(cleaned, preserve_line_breaks=preserve_line_breaks)

    if expand_ranges_and_codes and not for_phonics_step:
        cleaned = _PROGRESS_SLASH_RE.sub(r"\1 \2 trên \3", cleaned)
        cleaned = _VIET_DATE_SLASH_RE.sub(_replace_viet_date_slash, cleaned)
        cleaned = _PERCENT_RE.sub(" phần trăm", cleaned)
    if expand_ranges_and_codes:
        cleaned = _YEAR_RANGE_RE.sub(r"\1 đến \2", cleaned)
        cleaned = _CODE_HYPHEN_RE.sub(
            lambda m: f"{_spell_acronym_vietnamese(m.group(1))} {m.group(2)}", cleaned
        )

    out_parts: list[str] = []
    last_end = 0
    for m in _ALPHA_TOKEN_RE.finditer(cleaned):
        out_parts.append(cleaned[last_end : m.start()])
        token = m.group(0)
        if len(token) >= 2 and token.isupper():
            is_start = _is_sentence_or_line_start(cleaned, m.start())
            expanded_word = _VIET_WORD_ABBREVIATIONS.get(token)
            if expanded_word:
                out_parts.append(expanded_word[0].upper() + expanded_word[1:] if is_start else expanded_word)
            elif token in _KNOWN_ACRONYMS:
                out_parts.append(_spell_acronym_vietnamese(token))
            elif _is_likely_vietnamese_syllable(token):
                lower = token.lower()
                out_parts.append(lower[0].upper() + lower[1:] if is_start else lower)
            elif len(token) <= 4 and token.isascii():
                out_parts.append(_spell_acronym_vietnamese(token))
            else:
                out_parts.append(token.lower())
        else:
            out_parts.append(token)
        last_end = m.end()
    out_parts.append(cleaned[last_end:])
    normalized = unicodedata.normalize(
        "NFC",
        _collapse_tts_whitespace("".join(out_parts), preserve_line_breaks=preserve_line_breaks),
    )

    if for_phonics_step and normalized.lower() in _PHONICS_SINGLE_CHAR_FIX:
        return _PHONICS_SINGLE_CHAR_FIX[normalized.lower()]
    return normalized


def normalize_nfc_text(text: str) -> str:
    cleaned = unicodedata.normalize("NFC", text).replace("\r\n", "\n").replace("\r", "\n").strip()
    if not cleaned:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "TTS_EMPTY_TEXT",
                "message": "Nội dung đọc mẫu đang trống.",
            },
        )
    return cleaned


def normalize_speed(speed: float) -> float:
    return round(min(1.3, max(0.7, float(speed))), 2)


def make_cache_key(
    *,
    voice_id: str,
    speed: float,
    mode: str,
    payload: str,
    precision: str = TTS_PRECISION,
    model_version: str = TTS_MODEL_VERSION,
    redact_quiz_blanks: bool = False,
) -> str:
    key_obj: dict[str, Any] = {
        "provider": "local",
        "voice_id": voice_id,
        "model_version": model_version,
        "precision": precision,
        "norm_v": 12,
        "speed": normalize_speed(speed),
        "mode": mode,
        "payload": unicodedata.normalize("NFC", payload),
    }
    if redact_quiz_blanks:
        key_obj["redact_quiz_blanks"] = True
    canonical = json.dumps(key_obj, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _soft_limit_peak(wav: np.ndarray, max_peak: float = 0.89) -> np.ndarray:
    """Apply smooth C1 tanh soft-knee limiting so peaks never exceed max_peak (-1.0 dBFS)."""
    if wav.size == 0:
        return wav
    peak_cap = float(max(0.10, min(0.99, max_peak)))
    knee = peak_cap * 0.82
    abs_x = np.abs(wav)
    if float(np.max(abs_x)) <= knee:
        return wav.astype(np.float32, copy=False)
    headroom = max(1e-6, peak_cap - knee)
    over = np.maximum(0.0, abs_x - knee)
    compressed_mag = np.where(
        abs_x <= knee,
        abs_x,
        knee + headroom * np.tanh(over / headroom),
    )
    return (np.sign(wav) * compressed_mag).astype(np.float32)


def _compute_active_frame_rms(wav: np.ndarray, sr: int = 48000, silence_floor_dbfs: float = -45.0) -> float:
    if wav.size == 0:
        return 0.0
    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    floor_lin = 10.0 ** (silence_floor_dbfs / 20.0)
    frame_len = max(1, int(sr * 0.02))  # 20ms frames (960 samples @ 48 kHz)
    if arr.size >= frame_len:
        n_frames = arr.size // frame_len
        frames = arr[: n_frames * frame_len].reshape(n_frames, frame_len)
        frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
        active = frame_rms[frame_rms > floor_lin]
        if active.size > 0:
            return float(np.sqrt(np.mean(active * active)))
    overall = float(np.sqrt(np.mean(arr * arr)))
    return overall if overall > floor_lin * 0.5 else 0.0


def normalize_speech_loudness(
    wav: np.ndarray,
    sr: int = 48000,
    target_rms_dbfs: float = -18.5,
    max_peak: float = 0.89,
) -> np.ndarray:
    """Normalize active speech RMS to -18.5 dBFS (gain clamped 0.35..3.2) and soft-limit peak <= 0.89."""
    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    active_rms = _compute_active_frame_rms(arr, sr=sr, silence_floor_dbfs=-45.0)
    if active_rms < 1e-6:
        return np.clip(arr, -max_peak, max_peak).astype(np.float32)
    target_rms = 10.0 ** (float(target_rms_dbfs) / 20.0)
    gain = float(np.clip(target_rms / active_rms, 0.35, 3.2))
    scaled = arr * gain
    return _soft_limit_peak(scaled, max_peak=max_peak)


PROSODY_PAUSE_BASE_SECONDS: dict[str, float] = {
    "minor": 0.30,
    "ellipsis": 0.45,
    "sentence": 0.58,
    "linebreak": 0.78,
    "none": 0.0,
}

_HAS_ALNUM_RE = re.compile(r"[A-Za-zÀ-ỹĐđ0-9]", re.UNICODE)
_LIST_MARKER_TOKEN_RE = re.compile(r"^(?:\d{1,3}|[IVXLCDM]{1,4})[.)]$")
_CLOSING_WRAP_CHARS = "\"'”’)]}»›』」"
_PROSODY_CONN_WORDS = frozenset(
    "và nhưng hoặc song rồi nên vì nếu khi để do bởi mà còn tuy".split()
)
_UNPUNCTUATED_CLAUSE_STARTERS = frozenset(
    "thì là ở trên dưới trong ngoài buổi hôm ngày lúc bỗng chợt".split()
)


@dataclass(slots=True)
class ProsodyUnit:
    raw_text: str
    spoken_text: str
    terminal_punct: str
    pause_after_kind: Literal["linebreak", "sentence", "ellipsis", "minor", "none"]
    raw_tokens: list[str]


def compute_pedagogical_pause_seconds(pause_kind: str, speed: float) -> float:
    base = PROSODY_PAUSE_BASE_SECONDS.get(pause_kind, 0.0)
    if base <= 0.0:
        return 0.0
    return round(base / max(normalize_speed(speed), 0.78), 3)


def _extract_terminal_punct(raw_segment: str, *, redact_quiz_blanks: bool = False) -> str:
    core = (raw_segment or "").strip().rstrip(_CLOSING_WRAP_CHARS).strip()
    if not core:
        return "."
    if not redact_quiz_blanks and (core.endswith("…") or _ASCII_ELLIPSIS_RE.search(core)):
        if core.endswith("…") or core.endswith("..."):
            return "…"
    tail = core[-3:]
    if "!" in tail and tail[-1] in ".!?":
        return "!"
    if "?" in tail and tail[-1] in ".!?":
        return "?"
    if core[-1] in ".!?,;:":
        return core[-1]
    return "."


def split_vietnamese_prosody_units(
    text_nfc: str,
    redact_quiz_blanks: bool = False,
) -> list[ProsodyUnit]:
    """Split Vietnamese text into pedagogical prosody units BEFORE number/acronym expansion.

    Guarantees:
    - Respects `\\n` line breaks (titles, poetry lines, dialogue turns) with `linebreak` (0.78s).
    - Preserves terminal `?` and `!` even on short 1-4 word sentences ("Thế à?", "Ôi đẹp quá!").
    - Preserves natural story ellipsis pauses (`0.45s`) when `redact_quiz_blanks=False`.
    - Inserts gentle clause pauses (`0.30s`) on `, ; :` without isolating 1-word fragments.
    - Exact raw token conservation: `sum(len(u.raw_tokens) for u in units) == len(text_nfc.split())`.
    """
    cleaned_nfc = unicodedata.normalize("NFC", text_nfc or "").replace("\r\n", "\n").replace("\r", "\n")
    raw_lines = [ln.strip() for ln in cleaned_nfc.split("\n") if ln.strip()]
    if not raw_lines:
        return []

    units: list[ProsodyUnit] = []
    for line_idx, line in enumerate(raw_lines):
        has_next_line = line_idx + 1 < len(raw_lines)
        line_tokens = WORD_TOKEN_RE.findall(line)
        if not line_tokens:
            continue

        # Precompute suffix counts of spoken (alphanumeric) tokens so we never leave
        # a trailing punctuation-only or 1-word minor-clause orphan.
        token_has_alnum = [bool(_HAS_ALNUM_RE.search(tok)) for tok in line_tokens]
        alnum_after = [0] * len(line_tokens)
        running_alnum = 0
        for rev_i in range(len(line_tokens) - 1, -1, -1):
            alnum_after[rev_i] = running_alnum
            if token_has_alnum[rev_i]:
                running_alnum += 1

        # If the entire line is a single quiz choice ("Đáp án B: Quyển sách."), keep intact.
        is_quiz_choice_line = bool(_QUIZ_CHOICE_LABEL_RE.match(line))

        cur_tokens: list[str] = []
        cur_spoken_count = 0

        def _flush_unit(
            tokens_slice: list[str],
            pause_kind: Literal["linebreak", "sentence", "ellipsis", "minor", "none"],
        ) -> None:
            raw_seg = " ".join(tokens_slice).strip()
            if not raw_seg:
                return
            term_punct = _extract_terminal_punct(raw_seg, redact_quiz_blanks=redact_quiz_blanks)
            spoken = (
                normalize_vietnamese_tts_text(
                    raw_seg,
                    expand_ranges_and_codes=True,
                    redact_quiz_blanks=redact_quiz_blanks,
                    preserve_line_breaks=False,
                )
                or raw_seg
            )
            # Re-attach preserved ? or ! if normalization ended without it
            spoken_core = spoken.rstrip(_CLOSING_WRAP_CHARS).rstrip()
            if term_punct in ("?", "!") and (not spoken_core or spoken_core[-1] != term_punct):
                spoken = spoken_core.rstrip(".,;:…") + term_punct
            units.append(
                ProsodyUnit(
                    raw_text=raw_seg,
                    spoken_text=spoken,
                    terminal_punct=term_punct,
                    pause_after_kind=pause_kind,
                    raw_tokens=list(tokens_slice),
                )
            )

        idx = 0
        n_toks = len(line_tokens)
        while idx < n_toks:
            tok = line_tokens[idx]
            cur_tokens.append(tok)
            if token_has_alnum[idx]:
                cur_spoken_count += 1

            # Absorb any immediately following standalone ellipsis token (e.g. "Ngày xưa ... có")
            if (
                not redact_quiz_blanks
                and idx + 1 < n_toks
                and line_tokens[idx + 1].strip(_CLOSING_WRAP_CHARS) in ("…", "...", "....")
            ):
                idx += 1
                tok = line_tokens[idx]
                cur_tokens.append(tok)

            rem_alnum = alnum_after[idx]
            is_last_tok = idx + 1 >= n_toks
            if is_last_tok:
                break
            if rem_alnum == 0:
                # Remaining tokens on this line are pure quotes/punctuation -> absorb them
                cur_tokens.extend(line_tokens[idx + 1 :])
                break

            tok_core = tok.rstrip(_CLOSING_WRAP_CHARS)
            boundary: Literal["sentence", "ellipsis", "minor"] | None = None

            if not tok_core:
                idx += 1
                continue

            # Do not split list numbering ("1. Con cò", "II. Bài đọc")
            is_list_prefix = (
                cur_spoken_count == 1
                and len(cur_tokens) <= 2
                and bool(_LIST_MARKER_TOKEN_RE.match(tok_core))
            )
            # Do not split single-letter initials ("T. Nam")
            is_initial = (
                len(tok_core) == 2
                and tok_core[0].isalpha()
                and tok_core[0].isupper()
                and tok_core[1] == "."
            )

            if not is_list_prefix and not is_initial and cur_spoken_count >= 1:
                if not redact_quiz_blanks and (
                    tok_core.endswith("…") or tok_core.endswith("...")
                ):
                    boundary = "ellipsis"
                elif tok_core[-1] in ".?!":
                    boundary = "sentence"
                elif (
                    tok_core[-1] in ",;:"
                    and not is_quiz_choice_line
                    and cur_spoken_count >= 2
                    and rem_alnum >= 2
                ):
                    boundary = "minor"
                else:
                    cur_char_len = sum(len(t) for t in cur_tokens) + max(0, len(cur_tokens) - 1)
                    next_clean = line_tokens[idx + 1].strip("\"'“”‘’([").lower()
                    if (
                        cur_spoken_count >= 9
                        and cur_char_len >= 42
                        and rem_alnum >= 4
                        and next_clean in _PROSODY_CONN_WORDS
                    ) or (
                        cur_spoken_count >= 14
                        and cur_char_len >= 65
                        and rem_alnum >= 5
                        and next_clean in _UNPUNCTUATED_CLAUSE_STARTERS
                    ):
                        boundary = "minor"

            if boundary is not None:
                _flush_unit(cur_tokens, boundary)
                cur_tokens = []
                cur_spoken_count = 0

            idx += 1

        if cur_tokens:
            end_pause: Literal["linebreak", "none"] = "linebreak" if has_next_line else "none"
            if any(_HAS_ALNUM_RE.search(t) for t in cur_tokens) or not units:
                _flush_unit(cur_tokens, end_pause)
            else:
                # Attach trailing punctuation-only tokens onto the previous unit of this line
                prev = units[-1]
                prev.raw_tokens.extend(cur_tokens)
                prev.raw_text = f"{prev.raw_text} {' '.join(cur_tokens)}".strip()
                prev.pause_after_kind = end_pause
        elif units:
            units[-1].pause_after_kind = "linebreak" if has_next_line else "none"

    if units:
        units[-1].pause_after_kind = "none"
    return units


def phonemize_prosody_unit(unit: ProsodyUnit) -> str:
    """Phonemize one prosody unit ONCE without `punc_norm` clobbering short `?` or `!`."""
    text = (unit.spoken_text or unit.raw_text or "").strip()
    if not text:
        return "."
    spoken_wc = len(_ALPHA_TOKEN_RE.findall(text))
    want_punct = unit.terminal_punct
    if want_punct not in ("?", "!", ",", ";", ":"):
        want_punct = "."
    elif want_punct in (",", ";", ":"):
        # For <= 2-word fragments without ?/!, force '.' closure to prevent AR tail babble.
        want_punct = "," if spoken_wc >= 3 else "."

    if _phonemize_cached is None:
        base = text.rstrip(".,;:!?…")
        return f"{base}{want_punct}"

    if ("[" in text or "<|emotion_" in text) and _emotion_tag_token is not None:
        parts: list[str] = []
        for idx, part in enumerate(_EMOTION_SPLIT_RE.split(text)):
            tok = _emotion_tag_token(part) if idx % 2 == 1 else None
            if tok is not None:
                parts.append(tok)
            elif part and part.strip():
                ph_part = _phonemize_cached(part, punc_norm=False).strip()
                if ph_part:
                    parts.append(ph_part)
        ph = " ".join(parts).strip()
    else:
        ph = _phonemize_cached(text, punc_norm=False).strip()

    if not ph:
        return "."
    ph_core = ph.rstrip(".,;:!?…").strip()
    if not ph_core:
        return "."
    return f"{ph_core}{want_punct}"


def trim_prosody_unit_edges(
    wav: np.ndarray,
    sr: int = 48000,
    *,
    thresh_db: float = -46.0,
    keep_lead_s: float = 0.032,
    keep_tail_s: float = 0.045,
    fade_s: float = 0.012,
    guard_short_tail: bool = False,
) -> np.ndarray:
    """Trim excess model EOS silence so pedagogical pauses & word timings are sample-accurate."""
    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    win = max(1, int(sr * 0.01))  # 10ms envelope windows
    n_win = arr.size // win
    if n_win == 0:
        return arr.copy()
    env = np.abs(arr[: n_win * win]).reshape(n_win, win).mean(axis=1)
    thresh = 10.0 ** (thresh_db / 20.0)
    above = np.flatnonzero(env > thresh)
    if above.size == 0:
        return np.zeros(min(arr.size, int(sr * 0.08)), dtype=np.float32)

    first_win = int(above[0])
    last_win = int(above[-1])

    if guard_short_tail and above.size >= 2:
        # For 1-2 word fragments without ?/!, if an AR stop-token slip produced a spurious
        # second speech island after >= 220ms (22 windows) of silence, cut cleanly before it.
        gaps = np.diff(above)
        island_breaks = np.flatnonzero(gaps >= 22)
        if island_breaks.size > 0:
            first_island_end = int(above[int(island_breaks[0])])
            if (first_island_end - first_win + 1) >= 8:  # >= 80ms real syllable energy
                last_win = first_island_end

    start_samp = max(0, first_win * win - int(sr * keep_lead_s))
    end_samp = min(arr.size, (last_win + 1) * win + int(sr * keep_tail_s))
    out = np.array(arr[start_samp:end_samp], dtype=np.float32, copy=True)
    fade_n = min(int(sr * fade_s), out.size // 2)
    if fade_n > 0:
        ramp = (0.5 - 0.5 * np.cos(np.linspace(0.0, np.pi, fade_n))).astype(np.float32)
        out[:fade_n] *= ramp
        out[-fade_n:] *= ramp[::-1]
    return out


def _assign_words_to_units(
    target_words: list[str],
    units: list[ProsodyUnit],
) -> list[list[str]]:
    """Map caller's `words` onto prosody units BEFORE normalization so len(timed_words) == len(words)."""
    if not units:
        return []
    if not target_words:
        return [[] for _ in units]

    unit_token_counts = [len(u.raw_tokens) for u in units]
    if sum(unit_token_counts) == len(target_words):
        buckets: list[list[str]] = []
        cursor = 0
        for cnt in unit_token_counts:
            buckets.append(target_words[cursor : cursor + cnt])
            cursor += cnt
        return buckets

    # General monotonic character-proportion alignment when caller's `words` tokenization
    # differs from `structured_text.split()` (e.g. attached punctuation or OCR merged tokens).
    unit_char_lens = [
        max(1, len(re.sub(r"\s+", "", unicodedata.normalize("NFC", u.raw_text))))
        for u in units
    ]
    total_u_chars = float(sum(unit_char_lens))
    cum_u_bounds: list[float] = []
    acc_u = 0.0
    for u_len in unit_char_lens:
        acc_u += u_len
        cum_u_bounds.append(acc_u)

    word_char_lens = [
        max(1, len(re.sub(r"\s+", "", unicodedata.normalize("NFC", w))))
        for w in target_words
    ]
    total_w_chars = float(sum(word_char_lens))

    buckets = [[] for _ in units]
    u_idx = 0
    acc_w = 0.0
    for word, w_len in zip(target_words, word_char_lens):
        mid_scaled = ((acc_w + 0.5 * w_len) / total_w_chars) * total_u_chars
        while u_idx + 1 < len(units) and mid_scaled > cum_u_bounds[u_idx]:
            u_idx += 1
        buckets[u_idx].append(word)
        acc_w += w_len
    return buckets


def _estimate_spoken_word_weight(
    raw_word: str,
    *,
    redact_quiz_blanks: bool = False,
) -> float:
    """Weight a surface word by its spoken Vietnamese syllable count inside its prosody unit."""
    stripped = (raw_word or "").strip()
    if not stripped:
        return 0.12
    if not _HAS_ALNUM_RE.search(stripped):
        if redact_quiz_blanks and ("…" in stripped or "..." in stripped):
            return 2.0  # "chỗ trống"
        return 0.12  # standalone "-" / quote / punctuation: tiny monotonic anchor

    expanded = normalize_vietnamese_tts_text(
        stripped,
        expand_ranges_and_codes=True,
        redact_quiz_blanks=redact_quiz_blanks,
        preserve_line_breaks=False,
    )
    tokens = _tokenize_stt_check(expanded or stripped)
    if not tokens:
        return 0.25
    min_syl, max_syl = _expected_spoken_token_bounds(tokens, expanded or stripped)
    syl_est = 0.5 * (min_syl + max_syl)
    char_bonus = min(0.35, max(0.0, (sum(len(t) for t in tokens) - 3 * max(1, len(tokens))) * 0.06))
    return max(0.35, syl_est + char_bonus)


def apply_speed_preserve_pitch(wav: np.ndarray, speed: float) -> np.ndarray:
    spd = normalize_speed(speed)
    if wav.size == 0 or abs(spd - 1.0) < 0.01:
        return wav.astype(np.float32)
    if librosa is not None:
        stretched = librosa.effects.time_stretch(wav.astype(np.float32), rate=spd)
        return np.clip(stretched, -1.0, 1.0).astype(np.float32)
    # Fallback strictly for isolated unit-test environments without librosa
    out_len = max(1, int(round(wav.size / spd)))
    x_old = np.linspace(0.0, 1.0, wav.size)
    x_new = np.linspace(0.0, 1.0, out_len)
    return np.clip(np.interp(x_new, x_old, wav), -1.0, 1.0).astype(np.float32)


def pad_edges(
    wav: np.ndarray,
    sr: int,
    lead_ms: int = 80,
    tail_ms: int = 180,
) -> np.ndarray:
    lead = np.zeros(int(sr * lead_ms / 1000.0), dtype=np.float32)
    tail = np.zeros(int(sr * tail_ms / 1000.0), dtype=np.float32)
    return np.concatenate([lead, wav.astype(np.float32), tail])


def encode_wav_bytes(wav: np.ndarray, sr: int) -> bytes:
    if sf is not None:
        buf = io.BytesIO()
        sf.write(buf, wav, sr, format="WAV", subtype="PCM_16")
        return buf.getvalue()
    pcm16 = (np.clip(np.asarray(wav, dtype=np.float32).reshape(-1), -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    data_size = len(pcm16)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sr,
        sr * 2,
        2,
        16,
        b"data",
        data_size,
    )
    return header + pcm16


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    """Atomically write bytes via a sibling temp file + os.replace so concurrent readers never see partial files."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(
        f".{path.name}.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp"
    )
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(data)
            fh.flush()
        os.replace(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    _atomic_write_bytes(path, encoded)


def _read_disk_cache_entry(
    wav_cache: Path, meta_cache: Path
) -> tuple[bytes, dict[str, Any]] | None:
    """Safely load a cached (wav, meta) pair; discard and recompute if truncated or corrupted."""
    if not (wav_cache.is_file() and meta_cache.is_file()):
        return None
    try:
        meta_raw = meta_cache.read_text(encoding="utf-8")
        meta = json.loads(meta_raw)
        if not isinstance(meta, dict) or "duration_seconds" not in meta:
            raise ValueError("Invalid cache metadata schema")
        float(meta["duration_seconds"])
        wav_bytes = wav_cache.read_bytes()
        if len(wav_bytes) < 44 or wav_bytes[:4] != b"RIFF":
            raise ValueError("Truncated or invalid WAV cache entry")
        return wav_bytes, meta
    except Exception as exc:
        logger.warning(
            "Discarding corrupt TTS disk cache entry %s (%s)",
            meta_cache.name,
            type(exc).__name__,
        )
        for p in (meta_cache, wav_cache):
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
        return None


def decode_audio_bytes_to_16k_mono(raw_bytes: bytes) -> tuple[np.ndarray, float]:
    if not raw_bytes:
        raise ValueError("Empty audio file")

    # Fast path for WAV / FLAC / OGG Vorbis supported by libsndfile
    try:
        wav, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32", always_2d=False)
        arr = np.asarray(wav, dtype=np.float32)
        if arr.ndim > 1:
            arr = arr.mean(axis=1)
        if arr.size > 0:
            if sr != 16000:
                arr = librosa.resample(arr, orig_sr=sr, target_sr=16000)
            return arr.astype(np.float32), float(len(arr) / 16000.0)
    except Exception:
        pass

    # Container path (.webm / .ogg Opus / .mp4 / .m4a / .mp3) via PyAV (without metadata_errors)
    container = av.open(io.BytesIO(raw_bytes), mode="r")
    try:
        audio_streams = [s for s in container.streams if s.type == "audio"]
        if not audio_streams:
            raise ValueError("No audio stream found")
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
        chunks: list[np.ndarray] = []
        for frame in container.decode(audio_streams[0]):
            for out_frame in resampler.resample(frame):
                plane = out_frame.to_ndarray()
                chunks.append(np.asarray(plane[0], dtype=np.float32))
        for out_frame in resampler.resample(None):
            plane = out_frame.to_ndarray()
            chunks.append(np.asarray(plane[0], dtype=np.float32))
        if not chunks:
            return np.zeros(0, dtype=np.float32), 0.0
        merged = np.concatenate(chunks).astype(np.float32)
        return merged, float(len(merged) / 16000.0)
    finally:
        container.close()


def _estimate_word_end_seconds(
    cur_start: float,
    cur_last_tok: float,
    next_start: float | None,
    duration_s: float,
    audio_16k: np.ndarray | None = None,
) -> float:
    """Bound word end by actual speech energy/duration rather than stretching across pauses."""
    upper_bound = duration_s
    if next_start is not None:
        upper_bound = min(upper_bound, max(cur_start + 0.04, next_start))
    min_end = min(upper_bound, max(cur_start + 0.04, cur_last_tok + 0.04))

    if audio_16k is not None and audio_16k.size >= 160:
        search_start = max(0, int(cur_last_tok * 16000))
        search_limit = min(
            audio_16k.size,
            int(min(upper_bound, cur_last_tok + 0.42) * 16000),
        )
        if search_limit - search_start >= 160:
            win = audio_16k[search_start:search_limit]
            n_frames = win.size // 160
            if n_frames > 0:
                frames = win[: n_frames * 160].reshape(n_frames, 160)
                rms = np.sqrt(np.mean(frames * frames, axis=1))
                peak_rms = float(np.max(rms))
                thresh = max(0.004, peak_rms * 0.14)
                active_idxs = np.flatnonzero(rms >= thresh)
                if active_idxs.size > 0:
                    last_active_s = (
                        search_start + (int(active_idxs[-1]) + 1) * 160
                    ) / 16000.0 + 0.03
                    return round(max(min_end, min(upper_bound, last_active_s)), 3)

    # Without audio or when quiet, cap trailing syllable tail to ~0.18s (never across comma pauses).
    heuristic_end = max(cur_last_tok + 0.18, cur_start + 0.22)
    return round(max(min_end, min(upper_bound, heuristic_end)), 3)


def build_stt_words_from_sherpa(
    tokens: list[str],
    timestamps: list[float],
    duration_s: float,
    *,
    audio_16k: np.ndarray | None = None,
    ys_log_probs: list[float] | None = None,
) -> list[dict[str, Any]]:
    words: list[dict[str, Any]] = []
    cur_text = ""
    cur_start: float | None = None
    cur_last_tok: float = 0.0
    cur_logprobs: list[float] = []

    def _mean_logprob(values: list[float]) -> float | None:
        finite = [float(v) for v in values if isinstance(v, (int, float)) and math.isfinite(float(v))]
        if not finite:
            return None
        return round(sum(finite) / len(finite), 4)

    for idx, raw_tok in enumerate(tokens):
        ts = float(timestamps[idx]) if idx < len(timestamps) else cur_last_tok
        tok_lp = (
            float(ys_log_probs[idx])
            if ys_log_probs is not None
            and idx < len(ys_log_probs)
            and isinstance(ys_log_probs[idx], (int, float))
            and math.isfinite(float(ys_log_probs[idx]))
            else None
        )
        starts_new = raw_tok.startswith(" ") or raw_tok.startswith("▁")
        piece = raw_tok.replace("▁", " ").strip()
        if not piece:
            continue
        if starts_new and cur_text:
            w_start = max(0.0, cur_start or 0.0)
            w_end = _estimate_word_end_seconds(
                w_start, cur_last_tok, ts, duration_s, audio_16k
            )
            words.append(
                {
                    "text": unicodedata.normalize("NFC", cur_text.lower()),
                    "start": round(w_start, 3),
                    "end": round(max(w_start + 0.04, w_end), 3),
                    "type": "word",
                    "logprob": _mean_logprob(cur_logprobs),
                }
            )
            cur_text = piece
            cur_start = ts
            cur_last_tok = ts
            cur_logprobs = [tok_lp] if tok_lp is not None else []
        else:
            if cur_start is None:
                cur_start = ts
            cur_text += piece
            cur_last_tok = max(cur_last_tok, ts)
            if tok_lp is not None:
                cur_logprobs.append(tok_lp)

    if cur_text:
        w_start = max(0.0, cur_start or 0.0)
        w_end = _estimate_word_end_seconds(
            w_start, cur_last_tok, None, duration_s, audio_16k
        )
        words.append(
            {
                "text": unicodedata.normalize("NFC", cur_text.lower()),
                "start": round(w_start, 3),
                "end": round(max(w_start, w_end), 3),
                "type": "word",
                "logprob": _mean_logprob(cur_logprobs),
            }
        )
    return words


_STT_TOKEN_CLEAN_RE = re.compile(r"[^\w]+", re.UNICODE)
_STARTS_WITH_LA_RE = re.compile(r"^là(?:\s|$|[,.:;!?…])", re.IGNORECASE | re.UNICODE)
_NUMERIC_PART_RE = re.compile(r"\d+|[^\d]+", re.UNICODE)
_DECIMAL_OR_FRACTION_RE = re.compile(r"\d+[.,/]\d+", re.UNICODE)
_CHOICE_LETTER_ACCEPT_STT: dict[str, set[str]] = {
    "a": {"a", "á", "à"},
    "bê": {"b", "bê", "be", "bề"},
    "xê": {"c", "xê", "cê", "sê", "xe", "se", "xây"},
    "đê": {"d", "đê", "dê", "de", "đề"},
}


def _tokenize_stt_check(text: str) -> list[str]:
    norm = unicodedata.normalize("NFC", text or "").lower()
    return [t for t in _STT_TOKEN_CLEAN_RE.split(norm) if t]


def _expected_spoken_token_bounds(
    expected_tokens: list[str],
    raw_text: str = "",
) -> tuple[int, int]:
    """Estimate min/max Vietnamese spoken syllable counts, accounting for numeric expansion (e.g. '25' -> 'hai mươi lăm')."""
    min_tokens = 0
    max_tokens = 0
    for tok in expected_tokens:
        if not any(ch.isdigit() for ch in tok):
            min_tokens += 1
            max_tokens += 1
            continue
        for part in _NUMERIC_PART_RE.findall(tok):
            if not part.isdigit():
                min_tokens += 1
                max_tokens += 1
                continue
            n_digits = len(part)
            val = int(part)
            if n_digits == 1:
                min_tokens += 1
                max_tokens += 1
            elif n_digits == 2:
                if val == 10:
                    min_tokens += 1
                    max_tokens += 1
                elif val < 20 or val % 10 == 0:
                    min_tokens += 2
                    max_tokens += 2
                else:
                    min_tokens += 2
                    max_tokens += 3
            elif n_digits == 3:
                min_tokens += 2
                max_tokens += 5
            elif n_digits == 4:
                min_tokens += 2
                max_tokens += 7
            else:
                min_tokens += max(2, n_digits // 2)
                max_tokens += n_digits * 2
    if raw_text:
        max_tokens += len(_DECIMAL_OR_FRACTION_RE.findall(raw_text))
    return min_tokens, max_tokens


def _build_quiz_choice_attempt_profiles(
    prefix_word: str,
    letter: str,
    label_body: str,
    *,
    redact_quiz_blanks: bool = False,
) -> list[tuple[float, int, str]]:
    """Build deterministic phrasing/prosody retry profiles for quiz choices without duplicate 'là'."""
    spoken_letter = _CHOICE_LETTER_SPOKEN.get(letter.upper(), letter.lower())
    norm_body = (
        normalize_vietnamese_tts_text(
            label_body,
            expand_ranges_and_codes=True,
            redact_quiz_blanks=redact_quiz_blanks,
        )
        or label_body
    )
    if not norm_body:
        return [
            (0.30, 15, f"{prefix_word} {spoken_letter}."),
            (0.34, 15, f"{prefix_word} {spoken_letter}!"),
            (0.26, 12, f"{prefix_word} chữ {spoken_letter}."),
        ]
    starts_with_la = bool(_STARTS_WITH_LA_RE.match(norm_body))
    linker = "" if starts_with_la else " là"
    body_with_end = norm_body if norm_body[-1] in ".!?" else f"{norm_body}."
    dola_phrase = (
        f"{prefix_word} {spoken_letter}, đó {body_with_end}"
        if starts_with_la
        else f"{prefix_word} {spoken_letter}, đó là: {body_with_end}"
    )
    return [
        (0.34, 15, f"{prefix_word} {spoken_letter}{linker}: {body_with_end}"),
        (0.38, 18, f"{prefix_word} {spoken_letter}{linker}, {body_with_end}"),
        (0.32, 15, dola_phrase),
        (0.28, 14, f"{prefix_word} chữ {spoken_letter}{linker}: {body_with_end}"),
    ]


def _check_tts_audio_quality(
    wav_float32: np.ndarray,
    sr: int,
    expected_spoken: str,
    *,
    is_short_word: bool,
    is_quiz_choice: bool = False,
    event_loop: asyncio.AbstractEventLoop | None = None,
) -> tuple[bool, str, str]:
    """Fast local Sherpa STT self-check to catch trailing hallucinations, stutters, or swallowed choice labels."""
    if runtime.stt_recognizer is None or wav_float32.size < 400:
        return True, "skipped", ""
    expected_tokens = _tokenize_stt_check(expected_spoken)
    if not expected_tokens:
        return True, "empty_expected", ""

    samples16 = (
        librosa.resample(wav_float32.astype(np.float32), orig_sr=sr, target_sr=16000)
        if (sr != 16000 and librosa is not None)
        else wav_float32.astype(np.float32, copy=False)
    )
    acquired_async_sem = False
    if event_loop is not None and event_loop.is_running():
        async def _acquire_stt_slot() -> bool:
            await asyncio.wait_for(runtime.stt_semaphore.acquire(), timeout=10.0)
            runtime.active_stt_jobs += 1
            return True

        def _release_stt_slot_on_loop() -> None:
            runtime.active_stt_jobs = max(0, runtime.active_stt_jobs - 1)
            runtime.stt_semaphore.release()

        fut = asyncio.run_coroutine_threadsafe(_acquire_stt_slot(), event_loop)
        try:
            acquired_async_sem = bool(fut.result(timeout=11.0))
        except Exception:
            # If acquire raced to succeed after fut.result() timed out, release cleanly on the loop.
            def _cleanup_raced_acquire(done_fut: Any) -> None:
                if not done_fut.cancelled() and done_fut.exception() is None and done_fut.result():
                    event_loop.call_soon_threadsafe(_release_stt_slot_on_loop)

            fut.add_done_callback(_cleanup_raced_acquire)
            # Never stall TTS indefinitely if STT slots are saturated.
            return True, "stt_busy_skipped", ""
    try:
        stt_text, _words, _ms = decode_stt_window_sync(
            samples16,
            lead_pad_s=0.25,
            trail_pad_s=0.35,
        )
    finally:
        if acquired_async_sem and event_loop is not None:
            def _release_on_loop() -> None:
                runtime.active_stt_jobs = max(0, runtime.active_stt_jobs - 1)
                runtime.stt_semaphore.release()

            event_loop.call_soon_threadsafe(_release_on_loop)
    stt_tokens = _tokenize_stt_check(stt_text)
    if not stt_tokens:
        return False, "empty_stt", stt_text

    min_expected_tokens, max_expected_tokens = _expected_spoken_token_bounds(
        expected_tokens, expected_spoken
    )

    # 1. Trailing word hallucination check (e.g. "chiếc ô" -> "chiếc ô tô" / "chiếc ô anh")
    max_extra = 0 if is_short_word or is_quiz_choice or max_expected_tokens <= 5 else 1
    if len(stt_tokens) > max_expected_tokens + max_extra:
        return False, f"extra_words:{len(stt_tokens)}>{max_expected_tokens}", stt_text

    # 1b. Swallowed word check for quiz choices (e.g. "đáp án c áp" or "đáp án cỏ táo")
    if (
        is_quiz_choice
        and min_expected_tokens >= 5
        and len(stt_tokens) < min_expected_tokens - 1
    ):
        return False, f"swallowed_words:{len(stt_tokens)}<{min_expected_tokens}", stt_text

    # 2. Adjacent syllable stutter check (e.g. "quy quyển", "bê bê")
    expected_adjacent_dups = sum(
        1 for i in range(1, len(expected_tokens)) if expected_tokens[i] == expected_tokens[i - 1]
    )
    stt_adjacent_dups = sum(
        1 for i in range(1, len(stt_tokens)) if stt_tokens[i] == stt_tokens[i - 1]
    )
    if stt_adjacent_dups > expected_adjacent_dups:
        return False, "adjacent_repeat_stutter", stt_text
    for i in range(1, len(stt_tokens)):
        prev_t, cur_t = stt_tokens[i - 1], stt_tokens[i]
        if (
            len(prev_t) >= 2
            and len(cur_t) > len(prev_t)
            and cur_t.startswith(prev_t)
            and prev_t not in expected_tokens
        ):
            return False, f"prefix_stutter:{prev_t}->{cur_t}", stt_text

    # 3. Quiz choice label presence check ("đáp án [chữ] a/bê/xê/đê", "phương án ...", "câu ...")
    label_idx: int | None = None
    if len(expected_tokens) >= 3 and (
        (expected_tokens[0] == "đáp" and expected_tokens[1] == "án")
        or (expected_tokens[0] == "phương" and expected_tokens[1] == "án")
    ):
        label_idx = (
            3 if expected_tokens[2] == "chữ" and len(expected_tokens) >= 4 else 2
        )
    elif len(expected_tokens) >= 2 and expected_tokens[0] == "câu":
        label_idx = (
            2 if expected_tokens[1] == "chữ" and len(expected_tokens) >= 3 else 1
        )
    if label_idx is not None:
        label_tok = expected_tokens[label_idx]
        accepted = _CHOICE_LETTER_ACCEPT_STT.get(label_tok)
        label_window = stt_tokens[max(0, label_idx - 1) : label_idx + 1]
        if accepted and not any(tok in accepted for tok in label_window):
            return False, f"missing_choice_label:{label_tok}", stt_text

    return True, "ok", stt_text


def _infer_prosody_unit_wav(
    tts_engine: Any,
    unit: ProsodyUnit,
    preset: LocalVoicePreset,
    *,
    temp: float,
    top_k: int,
    speed: float,
    sr: int,
    guard_short_tail: bool = False,
) -> np.ndarray:
    """Synthesize a single ProsodyUnit once (preserving ? and !), time-stretch, trim EOS, and loudness-normalize."""
    core_engine = getattr(tts_engine, "engine", None)
    resolve_ref = getattr(tts_engine, "_resolve_ref", None)
    if core_engine is not None and callable(resolve_ref):
        speaker_emb, ref_codes = resolve_ref(preset.preset_name, None, True, True)
        phonemes = phonemize_prosody_unit(unit)
        raw_wav = core_engine.infer(
            phonemes=phonemes,
            speaker_emb=speaker_emb,
            ref_codes=ref_codes,
            use_ref_codes=True,
            temperature=temp,
            top_k=top_k,
            frame_cap=True,
        )
    else:
        spoken = (
            unit.spoken_text
            if unit.spoken_text and unit.spoken_text[-1] in ".!?"
            else f"{unit.spoken_text}."
        )
        raw_wav = tts_engine.infer(
            spoken,
            voice=preset.preset_name,
            temperature=temp,
            top_k=top_k,
            apply_watermark=False,
        )

    trimmed = trim_prosody_unit_edges(
        np.asarray(raw_wav, dtype=np.float32),
        sr,
        guard_short_tail=guard_short_tail,
    )
    stretched = apply_speed_preserve_pitch(trimmed, speed)
    return normalize_speech_loudness(stretched, sr=sr)


def synthesize_single_utterance_sync(
    tts_engine: Any,
    text_nfc: str,
    preset: LocalVoicePreset,
    speed: float,
    word_sample: bool,
    active_precision: str = TTS_PRECISION,
    event_loop: asyncio.AbstractEventLoop | None = None,
    redact_quiz_blanks: bool = False,
) -> tuple[bytes, float, bool]:
    syllable_estimate = len(WORD_TOKEN_RE.findall(text_nfc))
    has_expressive_end = text_nfc.rstrip(_CLOSING_WRAP_CHARS).endswith(("?", "!"))
    use_crisp_temp = (word_sample or syllable_estimate <= 2) and not has_expressive_end
    cache_mode = "word" if (word_sample or syllable_estimate <= 3) else "sentence"
    key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode=cache_mode,
        payload=text_nfc,
        precision=active_precision,
        redact_quiz_blanks=redact_quiz_blanks,
    )
    wav_cache = TTS_CACHE_DIR / f"{key}.wav"
    meta_cache = TTS_CACHE_DIR / f"{key}.json"
    disk_hit = _read_disk_cache_entry(wav_cache, meta_cache)
    if disk_hit is not None:
        cached_wav, meta = disk_hit
        return cached_wav, float(meta["duration_seconds"]), True

    normalized_text = (
        normalize_vietnamese_tts_text(
            text_nfc,
            expand_ranges_and_codes=True,
            redact_quiz_blanks=redact_quiz_blanks,
            preserve_line_breaks=True,
        )
        or text_nfc
    )

    sr = int(tts_engine.sample_rate)
    quiz_choice_match = (
        _QUIZ_CHOICE_LABEL_RE.match(text_nfc)
        if ("\n" not in text_nfc and not word_sample)
        else None
    )
    is_quiz_choice = bool(quiz_choice_match)
    should_guard = word_sample or syllable_estimate <= 6 or is_quiz_choice

    def _infer_structured_units(cand_raw_text: str, temp: float, top_k: int, *, direct_normalized: bool = False) -> np.ndarray:
        if direct_normalized:
            term_p = _extract_terminal_punct(cand_raw_text, redact_quiz_blanks=redact_quiz_blanks)
            single_unit = ProsodyUnit(
                raw_text=cand_raw_text,
                spoken_text=cand_raw_text,
                terminal_punct=term_p,
                pause_after_kind="none",
                raw_tokens=WORD_TOKEN_RE.findall(cand_raw_text),
            )
            return _infer_prosody_unit_wav(
                tts_engine,
                single_unit,
                preset,
                temp=temp,
                top_k=top_k,
                speed=speed,
                sr=sr,
                guard_short_tail=(word_sample or syllable_estimate <= 2) and term_p not in ("?", "!"),
            )

        units = split_vietnamese_prosody_units(
            cand_raw_text, redact_quiz_blanks=redact_quiz_blanks
        )
        if not units:
            return np.zeros(0, dtype=np.float32)
        parts: list[np.ndarray] = []
        for u_idx, unit in enumerate(units):
            unit_wc = len(_ALPHA_TOKEN_RE.findall(unit.spoken_text))
            unit_expressive = unit.terminal_punct in ("?", "!")
            u_temp = 0.18 if ((word_sample or unit_wc <= 2) and not unit_expressive and len(units) == 1) else temp
            u_top_k = 10 if u_temp <= 0.20 else top_k
            u_wav = _infer_prosody_unit_wav(
                tts_engine,
                unit,
                preset,
                temp=u_temp,
                top_k=u_top_k,
                speed=speed,
                sr=sr,
                guard_short_tail=(unit_wc <= 2 and not unit_expressive),
            )
            parts.append(u_wav)
            if u_idx + 1 < len(units) and unit.pause_after_kind != "none":
                gap_s = compute_pedagogical_pause_seconds(unit.pause_after_kind, speed)
                if gap_s > 0:
                    parts.append(np.zeros(int(sr * gap_s), dtype=np.float32))
        merged = np.concatenate(parts).astype(np.float32) if parts else np.zeros(0, dtype=np.float32)
        return normalize_speech_loudness(merged, sr=sr)

    attempt_profiles: list[tuple[float, int, str, bool]]
    if quiz_choice_match:
        prefix_word = quiz_choice_match.group(1)
        letter = quiz_choice_match.group(2)
        label_body = text_nfc[quiz_choice_match.end() :].strip()
        attempt_profiles = [
            (t, k, cand, True)
            for (t, k, cand) in _build_quiz_choice_attempt_profiles(
                prefix_word,
                letter,
                label_body,
                redact_quiz_blanks=redact_quiz_blanks,
            )
        ]
    elif use_crisp_temp:
        attempt_profiles = [
            (0.18, 10, text_nfc, False),
            (0.28, 14, f"{normalized_text}!", True),
            (0.34, 15, normalized_text, True),
        ]
    else:
        attempt_profiles = [
            (0.34, 15, text_nfc, False),
            (0.24, 12, text_nfc, False),
        ]

    best_padded: np.ndarray | None = None
    best_ok = False
    max_attempts = len(attempt_profiles) if should_guard else 1

    for idx in range(max_attempts):
        temp, top_k, cand_text, is_direct = attempt_profiles[idx]
        stretched = _infer_structured_units(cand_text, temp, top_k, direct_normalized=is_direct)
        normalized_wav = normalize_speech_loudness(stretched, sr=sr)

        padded = pad_edges(
            normalized_wav,
            sr,
            lead_ms=80 if use_crisp_temp else 65,
            tail_ms=180 if use_crisp_temp else 150,
        )
        if not should_guard:
            best_padded = padded
            best_ok = True
            break

        ok, reason, _stt_txt = _check_tts_audio_quality(
            padded,
            sr,
            cand_text if is_quiz_choice else normalized_text,
            is_short_word=word_sample or syllable_estimate <= 3,
            is_quiz_choice=is_quiz_choice,
            event_loop=event_loop,
        )
        if best_padded is None or ok:
            best_padded = padded
        if ok:
            best_ok = True
            break
        logger.info(
            "TTS quality retry voice=%s attempt=%d reason=%s",
            preset.voice_id,
            idx + 1,
            reason,
        )

    assert best_padded is not None
    duration_s = round(float(len(best_padded) / sr), 3)
    wav_bytes = encode_wav_bytes(best_padded, sr)

    if best_ok:
        _atomic_write_bytes(wav_cache, wav_bytes)
        _atomic_write_json(meta_cache, {"duration_seconds": duration_s})
    return wav_bytes, duration_s, best_ok


def _build_timed_cache_payload(
    text_nfc: str,
    words: list[str] | None,
    redact_quiz_blanks: bool,
) -> str:
    if words is None and not redact_quiz_blanks:
        return text_nfc
    return json.dumps(
        {
            "text": text_nfc,
            "words": list(words) if words is not None else None,
            "redact_quiz_blanks": bool(redact_quiz_blanks),
        },
        ensure_ascii=False,
        sort_keys=True,
    )


def synthesize_timed_passage_sync(
    tts_engine: Any,
    text_nfc: str,
    preset: LocalVoicePreset,
    speed: float,
    active_precision: str = TTS_PRECISION,
    *,
    words: list[str] | None = None,
    redact_quiz_blanks: bool = False,
) -> dict[str, Any]:
    target_words = (
        [unicodedata.normalize("NFC", str(w)) for w in words]
        if (words is not None and len(words) > 0)
        else WORD_TOKEN_RE.findall(text_nfc)
    )
    cache_payload = _build_timed_cache_payload(text_nfc, words, redact_quiz_blanks)
    key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode="timed_passage",
        payload=cache_payload,
        precision=active_precision,
        redact_quiz_blanks=redact_quiz_blanks,
    )
    wav_cache = TTS_CACHE_DIR / f"{key}.wav"
    meta_cache = TTS_CACHE_DIR / f"{key}.json"
    disk_hit = _read_disk_cache_entry(wav_cache, meta_cache)
    if (
        disk_hit is not None
        and isinstance(disk_hit[1].get("words"), list)
        and len(disk_hit[1]["words"]) == len(target_words)
    ):
        cached_wav, meta = disk_hit
        return {
            "audio_base64": base64.b64encode(cached_wav).decode("ascii"),
            "media_type": "audio/wav",
            "provider": "local",
            "voice_id": preset.voice_id,
            "region": preset.region,
            "model_version": TTS_MODEL_VERSION,
            "speed": normalize_speed(speed),
            "duration_seconds": float(meta["duration_seconds"]),
            "words": meta["words"],
        }

    sr = int(tts_engine.sample_rate)
    units = split_vietnamese_prosody_units(
        text_nfc, redact_quiz_blanks=redact_quiz_blanks
    )
    if not units:
        units = [
            ProsodyUnit(
                raw_text=text_nfc,
                spoken_text=normalize_vietnamese_tts_text(
                    text_nfc,
                    expand_ranges_and_codes=True,
                    redact_quiz_blanks=redact_quiz_blanks,
                )
                or text_nfc,
                terminal_punct=_extract_terminal_punct(text_nfc, redact_quiz_blanks=redact_quiz_blanks),
                pause_after_kind="none",
                raw_tokens=WORD_TOKEN_RE.findall(text_nfc),
            )
        ]

    # Map original `target_words` onto `units` BEFORE any number/acronym/dash expansion!
    unit_word_buckets = _assign_words_to_units(target_words, units)

    lead_samples = int(sr * 0.065)
    tail_samples = int(sr * 0.150)

    assembled: list[np.ndarray] = [np.zeros(lead_samples, dtype=np.float32)]
    cursor_samples = lead_samples
    unit_spans: list[tuple[float, float]] = []

    for idx, unit in enumerate(units):
        unit_wc = len(_ALPHA_TOKEN_RE.findall(unit.spoken_text))
        unit_expressive = unit.terminal_punct in ("?", "!")
        u_temp = 0.18 if (unit_wc <= 2 and not unit_expressive) else 0.34
        u_top_k = 10 if u_temp <= 0.20 else 15

        unit_wav = _infer_prosody_unit_wav(
            tts_engine,
            unit,
            preset,
            temp=u_temp,
            top_k=u_top_k,
            speed=speed,
            sr=sr,
            guard_short_tail=(unit_wc <= 2 and not unit_expressive),
        )
        start_s = cursor_samples / sr
        end_s = (cursor_samples + len(unit_wav)) / sr
        unit_spans.append((start_s, end_s))
        assembled.append(unit_wav)
        cursor_samples += len(unit_wav)

        if idx + 1 < len(units) and unit.pause_after_kind != "none":
            gap_s = compute_pedagogical_pause_seconds(unit.pause_after_kind, speed)
            if gap_s > 0.0:
                gap_samples = int(sr * gap_s)
                assembled.append(np.zeros(gap_samples, dtype=np.float32))
                cursor_samples += gap_samples

    assembled.append(np.zeros(tail_samples, dtype=np.float32))
    full_wav = normalize_speech_loudness(
        np.concatenate(assembled).astype(np.float32), sr=sr
    )
    duration_seconds = round(float(len(full_wav) / sr), 3)

    timed_words: list[dict[str, Any]] = []
    if target_words:
        prev_end = 0.0
        for (c_start, c_end), bucket in zip(unit_spans, unit_word_buckets):
            if not bucket:
                continue
            weights = [
                _estimate_spoken_word_weight(w, redact_quiz_blanks=redact_quiz_blanks)
                for w in bucket
            ]
            w_sum = max(1e-6, float(sum(weights)))
            safe_start = max(prev_end, min(duration_seconds, c_start))
            safe_end = max(safe_start, min(duration_seconds, c_end))
            span = safe_end - safe_start
            acc = safe_start
            for b_idx, (word, w_weight) in enumerate(zip(bucket, weights)):
                w_dur = span * (w_weight / w_sum)
                w_start = round(max(prev_end, min(duration_seconds, acc)), 3)
                raw_end = safe_end if b_idx + 1 == len(bucket) else (acc + w_dur)
                w_end = round(max(w_start, min(duration_seconds, raw_end)), 3)
                timed_words.append(
                    {
                        "word": word,
                        "start": w_start,
                        "end": w_end,
                    }
                )
                acc += w_dur
                prev_end = w_end

    wav_bytes = encode_wav_bytes(full_wav, sr)
    _atomic_write_bytes(wav_cache, wav_bytes)
    _atomic_write_json(
        meta_cache,
        {"duration_seconds": duration_seconds, "words": timed_words},
    )
    return {
        "audio_base64": base64.b64encode(wav_bytes).decode("ascii"),
        "media_type": "audio/wav",
        "provider": "local",
        "voice_id": preset.voice_id,
        "region": preset.region,
        "model_version": TTS_MODEL_VERSION,
        "speed": normalize_speed(speed),
        "duration_seconds": duration_seconds,
        "words": timed_words,
    }


def synthesize_phonics_steps_sync(
    tts_engine: Any,
    steps: list[PhonicsStepRequestItem],
    preset: LocalVoicePreset,
    speed: float,
    active_precision: str = TTS_PRECISION,
) -> dict[str, Any]:
    serialized_steps = json.dumps(
        [
            {
                "id": s.id,
                "spoken_text": unicodedata.normalize("NFC", s.spoken_text.strip()),
                "pause_after_ms": s.pause_after_ms,
            }
            for s in steps
        ],
        ensure_ascii=False,
    )
    key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode="phonics_steps",
        payload=serialized_steps,
        precision=active_precision,
    )
    wav_cache = TTS_CACHE_DIR / f"{key}.wav"
    meta_cache = TTS_CACHE_DIR / f"{key}.json"
    disk_hit = _read_disk_cache_entry(wav_cache, meta_cache)
    if disk_hit is not None and isinstance(disk_hit[1].get("step_timings"), list):
        cached_wav, meta = disk_hit
        return {
            "audio_base64": base64.b64encode(cached_wav).decode("ascii"),
            "media_type": "audio/wav",
            "provider": "local",
            "voice_id": preset.voice_id,
            "region": preset.region,
            "model_version": TTS_MODEL_VERSION,
            "speed": normalize_speed(speed),
            "duration_seconds": float(meta["duration_seconds"]),
            "step_timings": meta["step_timings"],
        }

    sr = int(tts_engine.sample_rate)
    lead_samples = int(sr * 0.08)
    assembled: list[np.ndarray] = [np.zeros(lead_samples, dtype=np.float32)]
    cursor_samples = lead_samples
    step_timings: list[dict[str, Any]] = []

    for idx, step in enumerate(steps):
        clean_step = (
            normalize_vietnamese_tts_text(
                step.spoken_text,
                expand_ranges_and_codes=True,
                for_phonics_step=True,
            )
            or unicodedata.normalize("NFC", step.spoken_text.strip())
        )
        step_unit = ProsodyUnit(
            raw_text=clean_step,
            spoken_text=clean_step,
            terminal_punct=_extract_terminal_punct(clean_step),
            pause_after_kind="none",
            raw_tokens=WORD_TOKEN_RE.findall(clean_step),
        )
        stretched = _infer_prosody_unit_wav(
            tts_engine,
            step_unit,
            preset,
            temp=0.18,
            top_k=10,
            speed=speed,
            sr=sr,
            guard_short_tail=(len(_ALPHA_TOKEN_RE.findall(clean_step)) <= 2),
        )
        start_s = round(cursor_samples / sr, 3)
        end_s = round((cursor_samples + len(stretched)) / sr, 3)
        step_timings.append(
            {
                "id": step.id,
                "index": idx,
                "start": start_s,
                "end": max(start_s, end_s),
            }
        )
        assembled.append(stretched)
        cursor_samples += len(stretched)

        pause_samples = int(sr * (step.pause_after_ms / 1000.0))
        assembled.append(np.zeros(pause_samples, dtype=np.float32))
        cursor_samples += pause_samples

    full_wav = normalize_speech_loudness(
        np.concatenate(assembled).astype(np.float32), sr=sr
    )
    duration_seconds = round(float(len(full_wav) / sr), 3)
    wav_bytes = encode_wav_bytes(full_wav, sr)

    _atomic_write_bytes(wav_cache, wav_bytes)
    _atomic_write_json(
        meta_cache,
        {"duration_seconds": duration_seconds, "step_timings": step_timings},
    )
    return {
        "audio_base64": base64.b64encode(wav_bytes).decode("ascii"),
        "media_type": "audio/wav",
        "provider": "local",
        "voice_id": preset.voice_id,
        "region": preset.region,
        "model_version": TTS_MODEL_VERSION,
        "speed": normalize_speed(speed),
        "duration_seconds": duration_seconds,
        "step_timings": step_timings,
    }


@app.get("/health")
async def get_health() -> dict[str, Any]:
    stt_ready = runtime.stt_recognizer is not None
    tts_ready = runtime.tts_engine is not None
    active_prec = "fp32" if runtime.tts_engine_fp32 is not None else TTS_PRECISION
    return {
        "status": "ok" if (stt_ready and tts_ready) else "initializing",
        "provider": "local",
        "auth_required": bool(_get_worker_auth_token()),
        "stt": {
            "ready": stt_ready,
            "model_version": STT_MODEL_VERSION,
            "mode": STT_MODE,
            "ws_stream_supported": STT_MODE == "ws",
            "active_jobs": runtime.active_stt_jobs,
        },
        "tts": {
            "ready": tts_ready,
            "model_version": TTS_MODEL_VERSION,
            "precision": active_prec,
            "sample_rate": 48000,
            "voices_count": len(CURATED_VOICES),
            "active_voices": [v.voice_id for v in CURATED_VOICES],
            "regions": ["north", "central", "south"],
            "active_jobs": runtime.active_tts_jobs,
        },
    }


@app.get("/voices")
async def list_voices() -> dict[str, Any]:
    return {
        "provider": "local",
        "model_version": TTS_MODEL_VERSION,
        "default_voice_id": DEFAULT_VOICE_ID,
        "voices": [
            {
                "voice_id": v.voice_id,
                "name": v.display_name,
                "preset_name": v.preset_name,
                "provider": "local",
                "model_version": TTS_MODEL_VERSION,
                "region": v.region,
                "region_label": v.region_label,
                "gender": v.gender,
                "style_label": v.style_label,
                "is_default": v.is_default,
                "labels": {
                    "accent": v.region_label,
                    "region": v.region,
                    "gender": "Nữ" if v.gender == "female" else "Nam",
                    "description": f"{v.region_label} · {v.style_label}",
                },
            }
            for v in CURATED_VOICES
        ],
    }


def _streaming_wav_header(sample_rate: int) -> bytes:
    """Build a 44-byte PCM_16 mono WAV header with streaming placeholder sizes."""
    data_size = 0x7FFFF000
    riff_size = 36 + data_size
    return struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_size,
    )


def _float32_to_pcm16_bytes(wav: np.ndarray) -> bytes:
    if wav.size == 0:
        return b""
    clipped = np.clip(wav.astype(np.float32, copy=False), -1.0, 1.0)
    return (clipped * 32767.0).astype("<i2").tobytes()


def _float32_to_f32le_bytes(wav: np.ndarray) -> bytes:
    if wav.size == 0:
        return b""
    clipped = np.clip(wav.astype(np.float32, copy=False), -1.0, 1.0)
    return clipped.astype("<f4", copy=False).tobytes()


def _decode_cached_wav_to_float32(wav_bytes: bytes) -> np.ndarray:
    if sf is not None:
        arr, _sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=False)
        out = np.asarray(arr, dtype=np.float32)
        return out.mean(axis=1) if out.ndim > 1 else out.reshape(-1)
    idx = wav_bytes.find(b"data")
    offset = (idx + 8) if (idx >= 0 and idx + 8 <= len(wav_bytes)) else 44
    usable = len(wav_bytes) - offset
    usable -= usable % 2
    if usable <= 0:
        return np.zeros(0, dtype=np.float32)
    return (np.frombuffer(wav_bytes[offset : offset + usable], dtype="<i2").astype(np.float32) / 32768.0)


class _GuardedStreamingResponse(StreamingResponse):
    """StreamingResponse that guarantees an on_close cleanup callback runs even if iteration never starts."""

    def __init__(
        self,
        content: Any,
        *,
        on_close: Callable[[], None],
        **kwargs: Any,
    ) -> None:
        super().__init__(content, **kwargs)
        self._on_close = on_close

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._on_close()


async def _handle_tts_stream_request(
    *,
    text: str,
    voice_id: str,
    speed_raw: float,
    word_sample: bool,
    redact_quiz_blanks: bool,
    output_format: Literal["pcm_f32le", "wav"],
) -> Response:
    await runtime.ensure_loaded()
    preset = resolve_strict_voice(voice_id)
    text_nfc = normalize_nfc_text(text)
    speed = normalize_speed(speed_raw)
    word_count = len(WORD_TOKEN_RE.findall(text_nfc))
    engine, active_precision = runtime.select_tts_engine(
        word_sample=word_sample,
        is_phonics=False,
        word_count=word_count,
        region=preset.region,
    )
    sr = int(getattr(engine, "sample_rate", 48000) or 48000)
    is_pcm_f32 = output_format == "pcm_f32le"
    cache_mode = "word" if (word_sample or word_count <= 3) else "sentence"
    cache_key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode=cache_mode,
        payload=text_nfc,
        precision=active_precision,
        redact_quiz_blanks=redact_quiz_blanks,
    )
    response_headers = {
        "Cache-Control": "no-store",
        "X-Sample-Rate": str(sr),
        "X-Audio-Format": "f32le" if is_pcm_f32 else "pcm_s16le",
        "X-Voice-Provider": "local",
        "X-Resolved-Voice-Id": preset.voice_id,
        "X-Voice-Region": preset.region,
        "X-Voice-Gender": preset.gender,
        "X-Voice-Model-Version": TTS_MODEL_VERSION,
        "X-Voice-Precision": active_precision,
        "X-Voice-Fallback": "0",
        "X-TTS-Streamed": "1",
    }

    # Immediate < 5ms cache-hit fast path (never blocks ONNX semaphore!)
    cached_hit = _mem_cache_get(cache_key)
    if cached_hit is None:
        disk_hit = _read_disk_cache_entry(
            TTS_CACHE_DIR / f"{cache_key}.wav", TTS_CACHE_DIR / f"{cache_key}.json"
        )
        if disk_hit is not None:
            cached_hit = (disk_hit[0], float(disk_hit[1]["duration_seconds"]))
            _mem_cache_put(cache_key, cached_hit)

    if cached_hit is not None:
        cached_wav_bytes, duration_s = cached_hit
        if not is_pcm_f32:
            return Response(
                content=cached_wav_bytes,
                media_type="audio/wav",
                headers={
                    **response_headers,
                    "X-Audio-Duration-Seconds": str(duration_s),
                    "X-TTS-Cache-Hit": "1",
                },
            )
        pcm_arr = _decode_cached_wav_to_float32(cached_wav_bytes)
        pcm_bytes = _float32_to_f32le_bytes(pcm_arr)
        return Response(
            content=pcm_bytes,
            media_type="application/octet-stream",
            headers={
                **response_headers,
                "X-Audio-Duration-Seconds": str(duration_s),
                "X-TTS-Cache-Hit": "1",
            },
        )

    try:
        await asyncio.wait_for(
            runtime.tts_semaphore.acquire(), timeout=QUEUE_WAIT_SECONDS
        )
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "VOICE_WORKER_BUSY",
                "message": "Bộ đọc giọng nói trên máy đang bận xử lý câu trước.",
            },
        ) from exc

    loop = asyncio.get_running_loop()
    released = False
    producer_started = False
    cancel_event = threading.Event()
    wav_cache = TTS_CACHE_DIR / f"{cache_key}.wav"
    meta_cache = TTS_CACHE_DIR / f"{cache_key}.json"

    def _release_stream_slot() -> None:
        nonlocal released
        if released:
            return
        released = True
        runtime.active_tts_jobs = max(0, runtime.active_tts_jobs - 1)
        runtime.tts_semaphore.release()

    def _on_response_close() -> None:
        cancel_event.set()
        if not producer_started:
            _release_stream_slot()

    runtime.active_tts_jobs += 1
    try:
        units = split_vietnamese_prosody_units(
            text_nfc, redact_quiz_blanks=redact_quiz_blanks
        )
        if not units:
            units = [
                ProsodyUnit(
                    raw_text=text_nfc,
                    spoken_text=normalize_vietnamese_tts_text(
                        text_nfc,
                        expand_ranges_and_codes=True,
                        redact_quiz_blanks=redact_quiz_blanks,
                    )
                    or text_nfc,
                    terminal_punct=_extract_terminal_punct(text_nfc, redact_quiz_blanks=redact_quiz_blanks),
                    pause_after_kind="none",
                    raw_tokens=WORD_TOKEN_RE.findall(text_nfc),
                )
            ]
        chunk_queue: asyncio.Queue[np.ndarray | BaseException | None] = asyncio.Queue()
    except BaseException:
        _release_stream_slot()
        raise

    def _produce_chunks() -> None:
        try:
            core_engine = getattr(engine, "engine", None)
            resolve_ref = getattr(engine, "_resolve_ref", None)
            core_stream_fn = getattr(core_engine, "infer_stream", None) if core_engine is not None else None
            outer_stream_fn = getattr(engine, "infer_stream", None)

            speaker_emb = None
            ref_codes = None
            if core_engine is not None and callable(resolve_ref):
                speaker_emb, ref_codes = resolve_ref(preset.preset_name, None, True, True)

            target_rms = 10.0 ** (-18.5 / 20.0)
            running_gain: float | None = None

            def _normalize_stream_subchunk(sub_wav: np.ndarray) -> np.ndarray:
                nonlocal running_gain
                if sub_wav.size == 0:
                    return sub_wav
                sub_rms = _compute_active_frame_rms(sub_wav, sr=sr, silence_floor_dbfs=-45.0)
                if sub_rms >= 1e-5:
                    inst_gain = float(np.clip(target_rms / sub_rms, 0.35, 3.2))
                    next_gain = inst_gain if running_gain is None else (0.65 * running_gain + 0.35 * inst_gain)
                else:
                    next_gain = running_gain if running_gain is not None else 1.0
                prev_gain = next_gain if running_gain is None else running_gain
                running_gain = next_gain
                if abs(next_gain - prev_gain) > 1e-3 and sub_wav.size > 1:
                    ramp = np.linspace(prev_gain, next_gain, sub_wav.size, dtype=np.float32)
                    scaled = sub_wav * ramp
                else:
                    scaled = sub_wav * float(next_gain)
                return _soft_limit_peak(scaled, max_peak=0.89)

            def _tail_silence_samples(arr: np.ndarray) -> int:
                if arr.size == 0:
                    return 0
                win = max(1, int(sr * 0.01))
                n_w = arr.size // win
                if n_w == 0:
                    return 0
                env = np.abs(arr[: n_w * win]).reshape(n_w, win).mean(axis=1)
                above = np.flatnonzero(env > 10.0 ** (-45.0 / 20.0))
                if above.size == 0:
                    return int(arr.size)
                return max(0, int(arr.size) - (int(above[-1]) + 1) * win)

            for u_idx, unit in enumerate(units):
                if cancel_event.is_set():
                    break
                unit_wc = len(_ALPHA_TOKEN_RE.findall(unit.spoken_text))
                unit_expressive = unit.terminal_punct in ("?", "!")
                u_temp = 0.18 if ((word_sample or unit_wc <= 2) and not unit_expressive) else 0.34
                u_top_k = 10 if u_temp <= 0.20 else 15
                last_raw_tail = np.zeros(0, dtype=np.float32)

                if callable(core_stream_fn):
                    phonemes = phonemize_prosody_unit(unit)
                    sub_iter = core_stream_fn(
                        phonemes=phonemes,
                        speaker_emb=speaker_emb,
                        ref_codes=ref_codes,
                        use_ref_codes=True,
                        temperature=u_temp,
                        top_k=u_top_k,
                        chunk_frames=10,
                        frame_cap=True,
                    )
                elif callable(outer_stream_fn):
                    spoken_u = (
                        unit.spoken_text
                        if unit.spoken_text and unit.spoken_text[-1] in ".!?"
                        else f"{unit.spoken_text}."
                    )
                    sub_iter = outer_stream_fn(
                        spoken_u,
                        voice=preset.preset_name,
                        temperature=u_temp,
                        top_k=u_top_k,
                        apply_watermark=False,
                    )
                else:
                    spoken_u = (
                        unit.spoken_text
                        if unit.spoken_text and unit.spoken_text[-1] in ".!?"
                        else f"{unit.spoken_text}."
                    )
                    sub_iter = (
                        engine.infer(
                            spoken_u,
                            voice=preset.preset_name,
                            temperature=u_temp,
                            top_k=u_top_k,
                            apply_watermark=False,
                        ),
                    )

                for sub in sub_iter:
                    if cancel_event.is_set():
                        break
                    if sub is None or len(sub) == 0:
                        continue
                    arr_sub = np.asarray(sub, dtype=np.float32).reshape(-1)
                    stretched_sub = apply_speed_preserve_pitch(arr_sub, speed)
                    norm_sub = _normalize_stream_subchunk(stretched_sub)
                    if norm_sub.size > 0:
                        last_raw_tail = norm_sub
                        loop.call_soon_threadsafe(chunk_queue.put_nowait, norm_sub)

                if cancel_event.is_set():
                    break
                if u_idx + 1 < len(units) and unit.pause_after_kind != "none":
                    gap_s = compute_pedagogical_pause_seconds(unit.pause_after_kind, speed)
                    already_silent = _tail_silence_samples(last_raw_tail)
                    pad_samples = max(int(sr * 0.06), int(sr * gap_s) - already_silent)
                    if pad_samples > 0:
                        loop.call_soon_threadsafe(
                            chunk_queue.put_nowait,
                            np.zeros(pad_samples, dtype=np.float32),
                        )

            loop.call_soon_threadsafe(chunk_queue.put_nowait, None)
        except BaseException as exc:
            loop.call_soon_threadsafe(chunk_queue.put_nowait, exc)
        finally:
            loop.call_soon_threadsafe(_release_stream_slot)

    async def _stream_audio_response():
        nonlocal producer_started
        producer_started = True
        worker_task = asyncio.create_task(asyncio.to_thread(_produce_chunks))
        assembled_chunks: list[np.ndarray] = []
        sent_first = False
        completed_cleanly = False
        lead_wav = np.zeros(int(sr * 0.05), dtype=np.float32)
        tail_wav = np.zeros(int(sr * 0.14), dtype=np.float32)
        encode_fn = _float32_to_f32le_bytes if is_pcm_f32 else _float32_to_pcm16_bytes
        header_prefix = b"" if is_pcm_f32 else _streaming_wav_header(sr)
        try:
            while True:
                item = await chunk_queue.get()
                if item is None:
                    completed_cleanly = True
                    break
                if isinstance(item, BaseException):
                    raise item
                if not sent_first:
                    sent_first = True
                    assembled_chunks.append(lead_wav)
                    assembled_chunks.append(item)
                    yield header_prefix + encode_fn(lead_wav) + encode_fn(item)
                else:
                    assembled_chunks.append(item)
                    yield encode_fn(item)

            if not sent_first:
                sent_first = True
                assembled_chunks.append(lead_wav)
                yield header_prefix + encode_fn(lead_wav)

            assembled_chunks.append(tail_wav)
            yield encode_fn(tail_wav)

            await worker_task
            if completed_cleanly and not cancel_event.is_set():
                full_wav = normalize_speech_loudness(
                    np.concatenate(assembled_chunks).astype(np.float32), sr=sr
                )
                duration_s = round(float(len(full_wav) / sr), 3)
                cached_wav_bytes = encode_wav_bytes(full_wav, sr)
                _atomic_write_bytes(wav_cache, cached_wav_bytes)
                _atomic_write_json(meta_cache, {"duration_seconds": duration_s})
                _mem_cache_put(cache_key, (cached_wav_bytes, duration_s))
        finally:
            cancel_event.set()
            if not worker_task.done():
                worker_task.cancel()
                await asyncio.gather(worker_task, return_exceptions=True)

    return _GuardedStreamingResponse(
        _stream_audio_response(),
        on_close=_on_response_close,
        media_type="application/octet-stream" if is_pcm_f32 else "audio/wav",
        headers=response_headers,
    )


@app.post("/tts")
async def post_tts(req: TtsSynthesisRequest) -> Response:
    if req.format == "pcm_f32le":
        return await _handle_tts_stream_request(
            text=req.text,
            voice_id=req.voice_id,
            speed_raw=req.speed,
            word_sample=req.word_sample,
            redact_quiz_blanks=req.redact_quiz_blanks,
            output_format="pcm_f32le",
        )

    await runtime.ensure_loaded()
    preset = resolve_strict_voice(req.voice_id)
    text_nfc = normalize_nfc_text(req.text)
    speed = normalize_speed(req.speed)
    word_count = len(WORD_TOKEN_RE.findall(text_nfc))
    engine, active_precision = runtime.select_tts_engine(
        word_sample=req.word_sample,
        is_phonics=False,
        word_count=word_count,
        region=preset.region,
    )
    use_crisp_temp = req.word_sample or word_count <= 3
    cache_mode = "word" if use_crisp_temp else "sentence"
    cache_key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode=cache_mode,
        payload=text_nfc,
        precision=active_precision,
        redact_quiz_blanks=req.redact_quiz_blanks,
    )
    response_headers = {
        "Cache-Control": "no-store",
        "X-Sample-Rate": "48000",
        "X-Voice-Provider": "local",
        "X-Resolved-Voice-Id": preset.voice_id,
        "X-Voice-Region": preset.region,
        "X-Voice-Gender": preset.gender,
        "X-Voice-Model-Version": TTS_MODEL_VERSION,
        "X-Voice-Precision": active_precision,
        "X-Voice-Fallback": "0",
    }

    # Ultra-fast in-memory LRU cache (< 10ms TTFA, never blocks TTS semaphore)
    mem_hit = _mem_cache_get(cache_key)
    if mem_hit is not None:
        wav_bytes, duration_s = mem_hit
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={
                **response_headers,
                "X-Audio-Duration-Seconds": str(duration_s),
            },
        )

    wav_cache = TTS_CACHE_DIR / f"{cache_key}.wav"
    meta_cache = TTS_CACHE_DIR / f"{cache_key}.json"
    disk_hit = _read_disk_cache_entry(wav_cache, meta_cache)
    if disk_hit is not None:
        wav_bytes, meta = disk_hit
        duration_s = float(meta["duration_seconds"])
        _mem_cache_put(cache_key, (wav_bytes, duration_s))
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={
                **response_headers,
                "X-Audio-Duration-Seconds": str(duration_s),
            },
        )

    should_stream = bool(req.stream) and not req.word_sample and word_count > 8
    if should_stream:
        return await _handle_tts_stream_request(
            text=req.text,
            voice_id=req.voice_id,
            speed_raw=req.speed,
            word_sample=req.word_sample,
            redact_quiz_blanks=req.redact_quiz_blanks,
            output_format="wav",
        )

    try:
        await asyncio.wait_for(
            runtime.tts_semaphore.acquire(), timeout=QUEUE_WAIT_SECONDS
        )
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "VOICE_WORKER_BUSY",
                "message": "Bộ đọc giọng nói trên máy đang bận xử lý câu trước.",
            },
        ) from exc

    loop = asyncio.get_running_loop()
    runtime.active_tts_jobs += 1
    try:
        wav_bytes, duration_s, cacheable = await asyncio.to_thread(
            synthesize_single_utterance_sync,
            engine,
            text_nfc,
            preset,
            speed,
            req.word_sample,
            active_precision,
            loop,
            req.redact_quiz_blanks,
        )
    finally:
        runtime.active_tts_jobs -= 1
        runtime.tts_semaphore.release()
    if cacheable:
        _mem_cache_put(cache_key, (wav_bytes, duration_s))
    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={
            **response_headers,
            "X-Audio-Duration-Seconds": str(duration_s),
            "X-TTS-Quality-Cached": "1" if cacheable else "0",
        },
    )


@app.post("/tts/stream")
@app.post("/tts/pcm-stream")
async def post_tts_stream(req: TtsStreamRequest) -> Response:
    return await _handle_tts_stream_request(
        text=req.text,
        voice_id=req.voice_id,
        speed_raw=req.speed,
        word_sample=req.word_sample,
        redact_quiz_blanks=req.redact_quiz_blanks,
        output_format=req.format,
    )


@app.post("/tts/prewarm")
async def post_tts_prewarm(req: TtsPrewarmRequest) -> dict[str, Any]:
    preset = resolve_strict_voice(req.voice_id or DEFAULT_VOICE_ID)
    speed = normalize_speed(req.speed)
    queued = enqueue_tts_prewarm(preset, speed, req.texts[:16])
    return {
        "status": "ok",
        "voice_id": preset.voice_id,
        "speed": speed,
        "queued": queued,
    }


@app.post("/tts/timed")
async def post_tts_timed(req: TtsSynthesisRequest) -> dict[str, Any]:
    await runtime.ensure_loaded()
    preset = resolve_strict_voice(req.voice_id)
    text_nfc = normalize_nfc_text(req.text)
    speed = normalize_speed(req.speed)
    target_words = (
        [unicodedata.normalize("NFC", str(w)) for w in req.words]
        if (req.words is not None and len(req.words) > 0)
        else WORD_TOKEN_RE.findall(text_nfc)
    )
    word_count = len(target_words)
    engine, active_precision = runtime.select_tts_engine(
        word_sample=False,
        is_phonics=False,
        word_count=word_count,
        region=preset.region,
    )

    # Check disk cache BEFORE acquiring tts_semaphore so cached reads never stall behind synthesis.
    cache_payload = _build_timed_cache_payload(text_nfc, req.words, req.redact_quiz_blanks)
    timed_key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode="timed_passage",
        payload=cache_payload,
        precision=active_precision,
        redact_quiz_blanks=req.redact_quiz_blanks,
    )
    disk_hit = _read_disk_cache_entry(
        TTS_CACHE_DIR / f"{timed_key}.wav", TTS_CACHE_DIR / f"{timed_key}.json"
    )
    if (
        disk_hit is not None
        and isinstance(disk_hit[1].get("words"), list)
        and len(disk_hit[1]["words"]) == len(target_words)
    ):
        cached_wav, meta = disk_hit
        return {
            "audio_base64": base64.b64encode(cached_wav).decode("ascii"),
            "media_type": "audio/wav",
            "provider": "local",
            "voice_id": preset.voice_id,
            "region": preset.region,
            "model_version": TTS_MODEL_VERSION,
            "speed": speed,
            "duration_seconds": float(meta["duration_seconds"]),
            "words": meta["words"],
        }

    try:
        await asyncio.wait_for(
            runtime.tts_semaphore.acquire(), timeout=QUEUE_WAIT_SECONDS
        )
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "VOICE_WORKER_BUSY",
                "message": "Bộ đọc giọng nói trên máy đang bận xử lý câu trước.",
            },
        ) from exc

    runtime.active_tts_jobs += 1
    try:
        return await asyncio.to_thread(
            synthesize_timed_passage_sync,
            engine,
            text_nfc,
            preset,
            speed,
            active_precision,
            words=req.words,
            redact_quiz_blanks=req.redact_quiz_blanks,
        )
    finally:
        runtime.active_tts_jobs -= 1
        runtime.tts_semaphore.release()


@app.post("/tts/phonics")
async def post_tts_phonics(req: PhonicsSynthesisRequest) -> dict[str, Any]:
    await runtime.ensure_loaded()
    preset = resolve_strict_voice(req.voice_id)
    speed = normalize_speed(req.speed)
    engine, active_precision = runtime.select_tts_engine(
        word_sample=True,
        is_phonics=True,
        word_count=1,
    )

    # Check disk cache BEFORE acquiring tts_semaphore so cached phonics reads never stall.
    serialized_steps = json.dumps(
        [
            {
                "id": s.id,
                "spoken_text": unicodedata.normalize("NFC", s.spoken_text.strip()),
                "pause_after_ms": s.pause_after_ms,
            }
            for s in req.steps
        ],
        ensure_ascii=False,
    )
    phonics_key = make_cache_key(
        voice_id=preset.voice_id,
        speed=speed,
        mode="phonics_steps",
        payload=serialized_steps,
        precision=active_precision,
    )
    disk_hit = _read_disk_cache_entry(
        TTS_CACHE_DIR / f"{phonics_key}.wav", TTS_CACHE_DIR / f"{phonics_key}.json"
    )
    if disk_hit is not None and isinstance(disk_hit[1].get("step_timings"), list):
        cached_wav, meta = disk_hit
        return {
            "audio_base64": base64.b64encode(cached_wav).decode("ascii"),
            "media_type": "audio/wav",
            "provider": "local",
            "voice_id": preset.voice_id,
            "region": preset.region,
            "model_version": TTS_MODEL_VERSION,
            "speed": speed,
            "duration_seconds": float(meta["duration_seconds"]),
            "step_timings": meta["step_timings"],
        }

    try:
        await asyncio.wait_for(
            runtime.tts_semaphore.acquire(), timeout=QUEUE_WAIT_SECONDS
        )
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "VOICE_WORKER_BUSY",
                "message": "Bộ đánh vần trên máy đang bận xử lý câu trước.",
            },
        ) from exc

    runtime.active_tts_jobs += 1
    try:
        return await asyncio.to_thread(
            synthesize_phonics_steps_sync,
            engine,
            req.steps,
            preset,
            speed,
            active_precision,
        )
    finally:
        runtime.active_tts_jobs -= 1
        runtime.tts_semaphore.release()


def preprocess_audio_for_stt(samples16: np.ndarray) -> np.ndarray:
    """Apply DC offset removal, 80Hz high-pass filter, and gentle child-voice AGC."""
    arr = samples16.astype(np.float32, copy=True)
    if arr.size == 0:
        return arr
    arr = arr - float(np.mean(arr))
    if arr.size > 32 and scipy_signal is not None and _HIGHPASS_80HZ_SOS is not None:
        arr = scipy_signal.sosfilt(_HIGHPASS_80HZ_SOS, arr).astype(np.float32)

    frame_len = 320
    n_frames = arr.size // frame_len
    if n_frames > 0:
        frames = arr[: n_frames * frame_len].reshape(n_frames, frame_len)
        frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
        max_frame_rms = float(np.max(frame_rms))
        active_thresh = max(0.002, max_frame_rms * 0.2)
        active_frames = frame_rms[frame_rms >= active_thresh]
        rms = (
            float(np.sqrt(np.mean(active_frames * active_frames)))
            if active_frames.size > 0
            else float(np.sqrt(np.mean(arr * arr)))
        )
    else:
        rms = float(np.sqrt(np.mean(arr * arr)))
    peak = float(np.max(np.abs(arr)))
    if rms > 0.0004 and peak > 0.0015:
        gain_rms = 0.08 / rms
        gain_peak = 0.92 / peak
        gain = min(15.0, gain_rms, gain_peak)
        if gain > 1.0:
            arr = np.clip(arr * gain, -0.98, 0.98).astype(np.float32)
    return arr


def _parse_keyterms_input(raw_keyterms: list[str] | str | None) -> list[str] | None:
    if not raw_keyterms:
        return None
    items: list[str] = []
    sources = [raw_keyterms] if isinstance(raw_keyterms, str) else list(raw_keyterms)
    for entry in sources:
        if not isinstance(entry, str):
            continue
        stripped = entry.strip()
        if not stripped:
            continue
        if stripped.startswith("[") and stripped.endswith("]"):
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, list):
                    for sub in parsed:
                        if isinstance(sub, str) and sub.strip():
                            items.append(sub.strip()[:64])
                    continue
            except Exception:
                pass
        for part in re.split(r"[\r\n/]+", stripped):
            clean = part.strip()[:64]
            if clean:
                items.append(clean)
    return items[:30] if items else None


def decode_stt_window_sync(
    samples16: np.ndarray,
    *,
    lead_pad_s: float = 0.20,
    trail_pad_s: float = 0.24,
    keyterms: list[str] | None = None,
) -> tuple[str, list[dict[str, Any]], float]:
    """Decode one 16kHz float32 audio window using Sherpa-ONNX Zipformer."""
    assert runtime.stt_recognizer is not None
    t_d0 = time.perf_counter()
    if samples16.size < 400:
        return "", [], (time.perf_counter() - t_d0) * 1000.0
    duration_s = float(samples16.size / 16000.0)
    arr = preprocess_audio_for_stt(samples16)
    padded = np.concatenate(
        [
            np.zeros(int(16000 * lead_pad_s), dtype=np.float32),
            arr,
            np.zeros(int(16000 * trail_pad_s), dtype=np.float32),
        ]
    )
    encoded_hotwords = runtime.encode_hotwords(keyterms)
    with runtime.stt_decode_semaphore:
        if encoded_hotwords:
            try:
                stream = runtime.stt_recognizer.create_stream(hotwords=encoded_hotwords)
            except Exception:
                stream = runtime.stt_recognizer.create_stream()
        else:
            stream = runtime.stt_recognizer.create_stream()
        stream.accept_waveform(16000, padded)
        runtime.stt_recognizer.decode_stream(stream)
        res = stream.result
    txt = unicodedata.normalize("NFC", res.text.strip().lower())
    adjusted_timestamps = [
        max(0.0, float(t) - lead_pad_s) for t in list(res.timestamps)
    ]
    raw_logprobs = list(getattr(res, "ys_log_probs", None) or [])
    words = build_stt_words_from_sherpa(
        list(res.tokens),
        adjusted_timestamps,
        duration_s,
        audio_16k=arr,
        ys_log_probs=raw_logprobs or None,
    )
    return txt, words, (time.perf_counter() - t_d0) * 1000.0


@app.post("/stt")
async def post_stt(
    request: Request,
    response: Response,
    audio_file: UploadFile = File(...),
    language: str = Form(default="vi"),
    source: str = Form(default=""),
    session_id: str = Form(default=""),
    turn_id: str = Form(default=""),
    keyterms: list[str] | None = Form(default=None),
) -> dict[str, Any]:
    del language, turn_id
    global _INTERIM_COUNTER
    t_req_start = time.perf_counter()
    await runtime.ensure_loaded()
    parsed_keyterms = _parse_keyterms_input(keyterms)
    raw = await audio_file.read(MAX_AUDIO_BYTES + 1)
    if not raw:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "STT_EMPTY_AUDIO",
                "message": "Tệp ghi âm trống.",
            },
        )
    if len(raw) > MAX_AUDIO_BYTES:
        raise HTTPException(
            status_code=413,
            detail={
                "code": "STT_AUDIO_TOO_LARGE",
                "message": "Tệp ghi âm vượt quá giới hạn 15MB.",
            },
        )

    is_interim = source.strip() == "local_live_interim"
    session_key = session_id.strip()[:80] if session_id else ""
    my_interim_seq = 0
    if is_interim and session_key:
        _INTERIM_COUNTER += 1
        my_interim_seq = _INTERIM_COUNTER
        _LATEST_INTERIM_SEQ_BY_SESSION[session_key] = my_interim_seq

    t_q0 = time.perf_counter()
    try:
        await asyncio.wait_for(
            runtime.stt_semaphore.acquire(), timeout=QUEUE_WAIT_SECONDS
        )
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "VOICE_WORKER_BUSY",
                "message": "Bộ nhận diện giọng nói trên máy đang bận.",
            },
        ) from exc
    queue_ms = (time.perf_counter() - t_q0) * 1000.0

    runtime.active_stt_jobs += 1
    try:
        if is_interim:
            if await request.is_disconnected() or (
                session_key
                and my_interim_seq < _LATEST_INTERIM_SEQ_BY_SESSION.get(session_key, 0)
            ):
                return {
                    "text": "",
                    "words": [],
                    "language_code": "vi",
                    "language_probability": None,
                    "duration_seconds": 0.0,
                    "provider": "local",
                    "model_version": STT_MODEL_VERSION,
                    "fallback_used": False,
                    "superseded": True,
                }
        try:
            samples16, duration_s = await asyncio.to_thread(
                decode_audio_bytes_to_16k_mono, raw
            )
        except Exception as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "STT_INVALID_AUDIO",
                    "message": "Định dạng âm thanh không đọc được.",
                },
            ) from exc

        if samples16.size < 400:
            return {
                "text": "",
                "words": [],
                "language_code": "vi",
                "language_probability": None,
                "duration_seconds": round(duration_s, 3),
                "provider": "local",
                "model_version": STT_MODEL_VERSION,
                "fallback_used": False,
            }

        text_out, words_out, decode_ms = await asyncio.to_thread(
            decode_stt_window_sync,
            samples16,
            lead_pad_s=0.25,
            trail_pad_s=0.35,
            keyterms=parsed_keyterms,
        )
        word_lps = [
            float(w["logprob"])
            for w in words_out
            if isinstance(w.get("logprob"), (int, float))
            and math.isfinite(float(w["logprob"]))
        ]
        lang_prob = (
            round(min(1.0, max(0.0, math.exp(sum(word_lps) / len(word_lps)))), 4)
            if word_lps
            else None
        )
        stt_conf = compute_stt_confidence(
            text_out,
            words_out,
            audio_quality={
                "status": "OK" if text_out else "LOW_VOLUME",
                "rms": float(np.sqrt(np.mean(samples16 * samples16))),
                "peak": float(np.max(np.abs(samples16))),
                "speech_duration_ms": round(duration_s * 1000.0),
            },
        )
        total_ms = (time.perf_counter() - t_req_start) * 1000.0
        response.headers["X-STT-Queue-Ms"] = f"{queue_ms:.2f}"
        response.headers["X-STT-Decode-Ms"] = f"{decode_ms:.2f}"
        response.headers["X-STT-Total-Ms"] = f"{total_ms:.2f}"
        return {
            "text": text_out,
            "words": words_out,
            "language_code": "vi",
            "language_probability": lang_prob if lang_prob is not None else (stt_conf if text_out else None),
            "confidence": stt_conf,
            "unprompted": not bool(parsed_keyterms),
            "duration_seconds": round(duration_s, 3),
            "provider": "local",
            "model_version": STT_MODEL_VERSION,
            "fallback_used": False,
        }
    finally:
        runtime.active_stt_jobs -= 1
        runtime.stt_semaphore.release()


def compute_stt_confidence(
    text: str,
    words: list[dict[str, Any]],
    audio_quality: dict[str, Any] | None = None,
    noise_floor: float = 0.0018,
) -> float:
    """Derive 0.0..1.0 STT confidence from Sherpa token logprobs and acoustic SNR."""
    cleaned_text = (text or "").strip()
    if not cleaned_text or not words:
        return 0.0

    quality = audio_quality or {}
    status = str(quality.get("status") or "OK")
    rms = float(quality.get("rms") or 0.0)
    peak = float(quality.get("peak") or 0.0)
    speech_ms = float(quality.get("speech_duration_ms") or 0.0)
    clip_ratio = float(quality.get("clipped_ratio") or 0.0)

    if status in ("LOW_VOLUME", "AUDIO_TOO_SHORT") and rms < 0.0014 and peak < 0.008:
        return 0.0

    nf = max(0.0008, float(noise_floor or 0.0018))
    if rms > 0.0:
        snr_db = 20.0 * math.log10(max(rms, 1e-6) / nf)
        snr_norm = min(1.0, max(0.0, (snr_db - 4.0) / 30.0))
        acoustic_conf = 0.72 + 0.25 * (snr_norm ** 0.72)
    else:
        snr_db = 18.0
        acoustic_conf = 0.90

    if 0.0 < speech_ms < 100.0:
        acoustic_conf *= 0.88
    if status == "CLIPPING" or clip_ratio >= 0.05:
        acoustic_conf *= 0.85

    word_lps = [
        float(w["logprob"])
        for w in words
        if isinstance(w.get("logprob"), (int, float))
        and math.isfinite(float(w["logprob"]))
    ]
    if word_lps:
        mean_lp = sum(word_lps) / len(word_lps)
        token_prob = math.exp(max(-5.0, min(0.0, mean_lp)))
        conf = 0.60 * token_prob + 0.40 * acoustic_conf
        if status == "OK" and token_prob >= 0.65 and snr_db >= 12.0:
            conf = max(0.85, conf)
    else:
        conf = acoustic_conf
        if status == "OK" and snr_db >= 12.0:
            conf = max(0.85, conf)

    return round(min(0.98, max(0.0, conf)), 4)


_WS_TARGET_SR = 16000
_WS_PRE_ROLL_SAMPLES = int(_WS_TARGET_SR * 0.32)
_WS_MAX_ACTIVE_WINDOW_SAMPLES = int(_WS_TARGET_SR * 1.7)
_WS_ADVANCE_TRIGGER_SAMPLES = int(_WS_TARGET_SR * 1.35)
_WS_ACOUSTIC_OVERLAP_SAMPLES = int(_WS_TARGET_SR * 0.24)
_WS_INTERIM_MIN_SPEECH_SAMPLES = int(_WS_TARGET_SR * 0.12)
_WS_INTERIM_STEP_SAMPLES = int(_WS_TARGET_SR * 0.12)
_WS_SILENCE_FLUSH_SAMPLES = int(_WS_TARGET_SR * 0.42)
_WS_MIN_FLUSH_SAMPLES = int(_WS_TARGET_SR * 0.12)


def _merge_window_words(
    committed_words: list[dict[str, Any]],
    window_words: list[dict[str, Any]],
    window_origin_s: float,
    last_committed_end_s: float,
) -> list[dict[str, Any]]:
    """Merge prefix committed words with newly decoded active-window words without overlap duplicates."""
    merged = list(committed_words)
    shifted: list[dict[str, Any]] = []
    for item in window_words:
        w_start = round(window_origin_s + float(item["start"]), 3)
        w_end = round(max(w_start + 0.04, window_origin_s + float(item["end"])), 3)
        shifted.append(
            {
                "text": item["text"],
                "start": w_start,
                "end": w_end,
                "type": item.get("type", "word"),
                "logprob": item.get("logprob"),
            }
        )

    if not merged:
        return shifted

    tail_text = merged[-1]["text"]
    for idx, w in enumerate(shifted):
        midpoint = (w["start"] + w["end"]) * 0.5
        if w["end"] <= last_committed_end_s + 0.03 or midpoint <= last_committed_end_s + 0.01:
            continue
        if idx == 0 and w["text"] == tail_text and w["start"] <= last_committed_end_s + 0.08:
            continue
        merged.append(w)
    return merged


def _advance_bounded_window(
    *,
    seg_total_samples: int,
    window_origin_sample: int,
    committed_words: list[dict[str, Any]],
    window_words: list[dict[str, Any]],
    last_committed_end_s: float,
) -> tuple[list[dict[str, Any]], int, float]:
    """Advance active decode window origin so decode cost stays O(1) even on 15s utterances."""
    window_origin_s = window_origin_sample / float(_WS_TARGET_SR)
    merged = _merge_window_words(
        committed_words, window_words, window_origin_s, last_committed_end_s
    )
    active_samples = seg_total_samples - window_origin_sample
    if active_samples <= _WS_ADVANCE_TRIGGER_SAMPLES or len(merged) < 3:
        return merged, window_origin_sample, last_committed_end_s

    # Prefer splitting at a natural micro-pause (>= 120ms) inside the active window,
    # otherwise commit all words except the trailing 2 words so acoustic boundaries stay intact.
    split_idx = len(merged) - 2
    for idx in range(len(committed_words) + 1, len(merged) - 1):
        gap = float(merged[idx]["start"]) - float(merged[idx - 1]["end"])
        if gap >= 0.12 and (float(merged[idx - 1]["end"]) - window_origin_s) >= 0.6:
            split_idx = idx
            break

    if split_idx <= len(committed_words):
        # Fallback if window still exceeds hard cap (~1.9s) without enough words
        if active_samples > _WS_MAX_ACTIVE_WINDOW_SAMPLES:
            new_origin = max(
                window_origin_sample,
                seg_total_samples - _WS_ADVANCE_TRIGGER_SAMPLES,
            )
            return merged, new_origin, last_committed_end_s
        return merged, window_origin_sample, last_committed_end_s

    new_committed = merged[:split_idx]
    new_last_end_s = float(new_committed[-1]["end"])
    new_origin = max(
        window_origin_sample,
        int(new_last_end_s * _WS_TARGET_SR) - _WS_ACOUSTIC_OVERLAP_SAMPLES,
    )
    # Guarantee active tail stays bounded <= _WS_MAX_ACTIVE_WINDOW_SAMPLES
    min_bounded_origin = max(0, seg_total_samples - _WS_MAX_ACTIVE_WINDOW_SAMPLES)
    if new_origin < min_bounded_origin:
        new_origin = min_bounded_origin
    return new_committed, new_origin, new_last_end_s


@dataclass
class _PendingFlushJob:
    audio_window: np.ndarray
    window_origin_sample: int
    committed_words: list[dict[str, Any]]
    last_committed_end_s: float
    segment_id: str
    turn_id: str
    session_id: str
    page_id: str
    audio_ended_ms: int
    audio_quality: dict[str, Any]
    keyterms: list[str] | None = None
    unprompted: bool = True
    noise_floor: float = 0.0018


_WS_CLIP_SAMPLE_THRESHOLD = 0.99
_WS_CLIP_RATIO_THRESHOLD = 0.05
_WS_CLIP_MIN_SAMPLES = 480  # 30ms @ 16kHz
_WS_CLIP_WINDOW_CHUNKS = 8
_WS_CLIENT_VAD_MAX_SAMPLES = int(_WS_TARGET_SR * 12.0)


class _WsSttSession:
    def __init__(self) -> None:
        self.session_id: str = ""
        self.page_id: str = ""
        self.turn_id: str = ""
        self.sample_rate: int = _WS_TARGET_SR
        self.language: str = "vi"
        self.vad_mode: str = "server"
        self.keyterms: list[str] | None = None
        self.total_samples_received: int = 0
        self.noise_floor: float = 0.0018
        self.pre_roll: np.ndarray = np.zeros(0, dtype=np.float32)

        self.in_speech: bool = False
        self.seg_seq: int = 0
        self.segment_id: str = "ws:seg_0"
        self.seg_chunks: list[np.ndarray] = []
        self.seg_total_samples: int = 0
        self.pre_roll_samples: int = 0
        self.leading_silence_samples: int = 0
        self.silence_samples: int = 0
        self.quiet_streak: int = 0
        self.voiced_samples: int = 0
        self.sum_sq: float = 0.0
        self.total_sum_sq: float = 0.0
        self.peak: float = 0.0
        self.clipped_samples: int = 0
        self.checked_samples: int = 0
        self.recent_clip_ratios: list[float] = []

        self.window_origin_sample: int = 0
        self.committed_words: list[dict[str, Any]] = []
        self.last_committed_end_s: float = 0.0
        self.last_interim_sample: int = 0
        self.latest_interim_seq: int = 0
        self.last_decoded_interim_seq: int = 0
        self.pending_flushes: list[_PendingFlushJob] = []
        self.decode_event = asyncio.Event()
        self.stopped: bool = False

    def _is_sustained_clipping(self) -> bool:
        overall_ratio = self.clipped_samples / max(1, self.checked_samples)
        if overall_ratio >= _WS_CLIP_RATIO_THRESHOLD and self.clipped_samples >= _WS_CLIP_MIN_SAMPLES:
            return True
        if len(self.recent_clip_ratios) >= 3:
            high_chunks = sum(1 for r in self.recent_clip_ratios[-_WS_CLIP_WINDOW_CHUNKS:] if r >= 0.10)
            if high_chunks >= 3 and self.clipped_samples >= _WS_CLIP_MIN_SAMPLES:
                return True
        return False

    def _build_quality(self) -> dict[str, Any]:
        # Compute RMS strictly over voiced speech samples so pre-roll and trailing silence
        # never dilute quiet child voices into false LOW_VOLUME rejections.
        non_preroll_samples = max(0, self.seg_total_samples - self.pre_roll_samples)
        non_silence_samples = max(
            0,
            non_preroll_samples
            - self.leading_silence_samples
            - self.silence_samples,
        )
        if self.voiced_samples > 0:
            active_samples = max(self.voiced_samples, non_silence_samples)
            rms = float(np.sqrt(self.sum_sq / self.voiced_samples))
        else:
            active_samples = 0
            denom = max(1, non_preroll_samples)
            rms = float(np.sqrt(self.total_sum_sq / denom))
        non_preroll_ms = round(non_preroll_samples / _WS_TARGET_SR * 1000.0)
        active_ms = round(active_samples / _WS_TARGET_SR * 1000.0)
        clip_ratio = self.clipped_samples / max(1, self.checked_samples)
        status = "OK"
        if self.voiced_samples == 0:
            if non_preroll_ms < 80:
                status = "AUDIO_TOO_SHORT"
            elif self._is_sustained_clipping():
                status = "CLIPPING"
            elif rms < 0.002 and self.peak < 0.01:
                status = "LOW_VOLUME"
            else:
                # Quiet but audible client-VAD audio near noise floor: do not falsely tag AUDIO_TOO_SHORT.
                active_ms = non_preroll_ms
        elif active_ms < 80:
            status = "AUDIO_TOO_SHORT"
        elif self._is_sustained_clipping():
            status = "CLIPPING"
        elif rms < 0.002 and self.peak < 0.01:
            status = "LOW_VOLUME"
        return {
            "status": status,
            "rms": round(rms, 5),
            "peak": round(float(self.peak), 4),
            "clipped_ratio": round(clip_ratio, 5),
            "speech_duration_ms": active_ms,
        }

    def reset_segment(self, keep_pre_roll: np.ndarray | None = None) -> None:
        self.in_speech = False
        self.seg_chunks = []
        self.seg_total_samples = 0
        self.pre_roll_samples = 0
        self.leading_silence_samples = 0
        self.silence_samples = 0
        self.quiet_streak = 0
        self.voiced_samples = 0
        self.sum_sq = 0.0
        self.total_sum_sq = 0.0
        self.peak = 0.0
        self.clipped_samples = 0
        self.checked_samples = 0
        self.recent_clip_ratios = []
        self.window_origin_sample = 0
        self.committed_words = []
        self.last_committed_end_s = 0.0
        self.last_interim_sample = 0
        self.pre_roll = (
            keep_pre_roll[-_WS_PRE_ROLL_SAMPLES:]
            if keep_pre_roll is not None and keep_pre_roll.size > 0
            else np.zeros(0, dtype=np.float32)
        )

    def _snapshot_window(self) -> tuple[np.ndarray, int, list[dict[str, Any]], float]:
        if not self.seg_chunks:
            return np.zeros(0, dtype=np.float32), 0, [], 0.0
        full = (
            self.seg_chunks[0]
            if len(self.seg_chunks) == 1
            else np.concatenate(self.seg_chunks)
        )
        self.seg_chunks = [full]
        origin = min(self.window_origin_sample, full.size)
        return (
            full[origin:].copy(),
            origin,
            list(self.committed_words),
            self.last_committed_end_s,
        )

    def enqueue_flush(
        self,
        *,
        carry_tail: bool,
        turn_id_override: str | None = None,
        emit_empty_ack: bool = False,
    ) -> None:
        flush_turn_id = (turn_id_override or "").strip() or self.turn_id
        if not self.in_speech or self.seg_total_samples < _WS_MIN_FLUSH_SAMPLES:
            if emit_empty_ack and flush_turn_id:
                self.seg_seq += 1
                prefix = self.session_id or "ws"
                empty_job = _PendingFlushJob(
                    audio_window=np.zeros(0, dtype=np.float32),
                    window_origin_sample=0,
                    committed_words=[],
                    last_committed_end_s=0.0,
                    segment_id=f"{prefix}:seg_{self.seg_seq}",
                    turn_id=flush_turn_id,
                    session_id=self.session_id,
                    page_id=self.page_id,
                    audio_ended_ms=round(self.total_samples_received / _WS_TARGET_SR * 1000.0),
                    audio_quality=self._build_quality(),
                    keyterms=list(self.keyterms) if self.keyterms else None,
                    unprompted=not bool(self.keyterms),
                    noise_floor=self.noise_floor,
                )
                self.pending_flushes.append(empty_job)
                self.latest_interim_seq += 1
                self.reset_segment()
                self.decode_event.set()
                return
            self.reset_segment()
            return
        win_audio, origin, committed, last_end = self._snapshot_window()
        full_tail = (
            self.seg_chunks[0][-min(self.silence_samples, _WS_PRE_ROLL_SAMPLES) :]
            if carry_tail and self.seg_chunks and self.silence_samples > 0
            else None
        )
        job = _PendingFlushJob(
            audio_window=win_audio,
            window_origin_sample=origin,
            committed_words=committed,
            last_committed_end_s=last_end,
            segment_id=self.segment_id,
            turn_id=flush_turn_id,
            session_id=self.session_id,
            page_id=self.page_id,
            audio_ended_ms=round(self.total_samples_received / _WS_TARGET_SR * 1000.0),
            audio_quality=self._build_quality(),
            keyterms=list(self.keyterms) if self.keyterms else None,
            unprompted=not bool(self.keyterms),
            noise_floor=self.noise_floor,
        )
        self.pending_flushes.append(job)
        self.latest_interim_seq += 1  # Supersede any in-flight interim for this segment
        self.reset_segment(full_tail)
        self.decode_event.set()

    def push_pcm16k(self, chunk: np.ndarray) -> None:
        if chunk.size == 0:
            return
        self.total_samples_received += int(chunk.size)
        abs_chunk = np.abs(chunk)
        sum_sq = float(np.sum(chunk * chunk))
        rms = float(np.sqrt(sum_sq / chunk.size))
        peak = float(np.max(abs_chunk))
        clipped_count = int(np.sum(abs_chunk >= _WS_CLIP_SAMPLE_THRESHOLD))
        chunk_clip_ratio = clipped_count / float(chunk.size)
        onset_thresh = max(0.0028, self.noise_floor * 2.0)
        hold_thresh = max(0.0016, self.noise_floor * 1.4)
        is_onset = rms >= onset_thresh or peak >= onset_thresh * 3.0
        is_voiced = rms >= hold_thresh or peak >= hold_thresh * 3.0

        if not self.in_speech:
            if is_onset or self.vad_mode == "client":
                self.in_speech = True
                self.seg_seq += 1
                prefix = self.session_id or "ws"
                self.segment_id = f"{prefix}:seg_{self.seg_seq}"
                self.silence_samples = 0
                self.leading_silence_samples = 0
                self.quiet_streak = 0
                self.clipped_samples = clipped_count
                self.checked_samples = int(chunk.size)
                self.recent_clip_ratios = [chunk_clip_ratio]
                if self.pre_roll.size > 0:
                    self.seg_chunks.append(self.pre_roll)
                    self.pre_roll_samples = int(self.pre_roll.size)
                    self.seg_total_samples += int(self.pre_roll.size)
                    self.pre_roll = np.zeros(0, dtype=np.float32)
                self.seg_chunks.append(chunk)
                self.seg_total_samples += int(chunk.size)
                self.total_sum_sq = sum_sq
                if is_onset or is_voiced:
                    self.sum_sq = sum_sq
                    self.peak = peak
                    self.voiced_samples = int(chunk.size)
                    if self.voiced_samples >= _WS_INTERIM_MIN_SPEECH_SAMPLES:
                        self.last_interim_sample = self.seg_total_samples
                        self.latest_interim_seq += 1
                        self.decode_event.set()
                else:
                    # In vad_mode="client", initial chunks may be client pre-roll/quiet lead-in:
                    # keep adapting noise_floor instead of freezing it, and do not count unvoiced
                    # samples toward voiced RMS/duration.
                    self.noise_floor = min(
                        0.0055, max(0.0009, self.noise_floor * 0.95 + rms * 0.05)
                    )
                    self.sum_sq = 0.0
                    self.peak = peak
                    self.voiced_samples = 0
                    self.leading_silence_samples = int(chunk.size)
            else:
                self.noise_floor = min(
                    0.0055, max(0.0009, self.noise_floor * 0.95 + rms * 0.05)
                )
                if self.pre_roll.size == 0:
                    self.pre_roll = chunk[-_WS_PRE_ROLL_SAMPLES:]
                else:
                    merged = np.concatenate([self.pre_roll, chunk])
                    self.pre_roll = merged[-_WS_PRE_ROLL_SAMPLES:]
            return

        self.seg_chunks.append(chunk)
        self.seg_total_samples += int(chunk.size)
        self.total_sum_sq += sum_sq
        self.clipped_samples += clipped_count
        self.checked_samples += int(chunk.size)
        self.recent_clip_ratios.append(chunk_clip_ratio)
        if len(self.recent_clip_ratios) > _WS_CLIP_WINDOW_CHUNKS:
            self.recent_clip_ratios.pop(0)
        if not is_voiced:
            if self.voiced_samples == 0:
                self.noise_floor = min(
                    0.0055, max(0.0009, self.noise_floor * 0.95 + rms * 0.05)
                )
                self.leading_silence_samples += int(chunk.size)
            else:
                self.quiet_streak += 1
                if self.quiet_streak >= 2:
                    self.silence_samples += int(chunk.size)
        else:
            self.quiet_streak = 0
            self.silence_samples = 0
            self.voiced_samples += int(chunk.size)
            self.sum_sq += sum_sq
            if peak > self.peak:
                self.peak = peak

        # Single source of truth for VAD:
        # - vad_mode == "server" (standalone WS clients): auto-flush after _WS_SILENCE_FLUSH_SAMPLES.
        # - vad_mode == "client" (LocalSegmentSpeechRecognition): client owns turn boundaries via
        #   explicit "flush"/"stop" frames so server VAD never races with client VAD at 520-700ms!
        if self.vad_mode != "client":
            if (
                self.silence_samples >= _WS_SILENCE_FLUSH_SAMPLES
                and self.seg_total_samples >= _WS_MIN_FLUSH_SAMPLES
            ):
                self.enqueue_flush(carry_tail=True)
                return
        elif self.seg_total_samples >= _WS_CLIENT_VAD_MAX_SAMPLES:
            self.enqueue_flush(carry_tail=True)
            return

        active_samples = max(
            0,
            self.seg_total_samples
            - self.pre_roll_samples
            - self.leading_silence_samples
            - self.silence_samples,
        )
        delta_samples = self.seg_total_samples - self.last_interim_sample
        is_pause_trigger = (
            self.voiced_samples > 0
            and self.silence_samples >= int(_WS_TARGET_SR * 0.06)
            and active_samples >= _WS_INTERIM_MIN_SPEECH_SAMPLES
            and delta_samples >= int(_WS_TARGET_SR * 0.06)
        )
        is_step_trigger = (
            self.voiced_samples > 0
            and active_samples >= _WS_INTERIM_MIN_SPEECH_SAMPLES
            and delta_samples >= _WS_INTERIM_STEP_SAMPLES
        )
        if is_pause_trigger or is_step_trigger:
            self.last_interim_sample = self.seg_total_samples
            self.latest_interim_seq += 1
            self.decode_event.set()


@app.websocket("/stt/stream")
@app.websocket("/stt/ws")
async def stt_stream(websocket: WebSocket) -> None:
    """True WebSocket streaming STT with O(1) bounded sliding-window decode."""
    expected_token = _get_worker_auth_token()
    if expected_token and not _is_authorized_headers(websocket.headers, expected_token):
        await websocket.accept()
        await websocket.send_json(
            {
                "type": "error",
                "code": "WORKER_UNAUTHORIZED",
                "message": "Unauthorized voice worker WebSocket connection.",
                "retryable": False,
            }
        )
        await websocket.close(code=4401)
        return
    await websocket.accept()
    if STT_MODE == "http":
        await websocket.send_json(
            {
                "type": "error",
                "code": "STT_WS_DISABLED",
                "message": "Streaming WebSocket STT is disabled by VIREAD_STT_MODE=http.",
                "retryable": True,
            }
        )
        await websocket.close(code=4503)
        return

    await runtime.ensure_loaded()
    session = _WsSttSession()

    async def _decode_and_emit_loop() -> None:
        while not session.stopped or session.pending_flushes:
            await session.decode_event.wait()
            session.decode_event.clear()

            # 1. Drain all finalized segment flushes in order
            while session.pending_flushes:
                job = session.pending_flushes.pop(0)
                committed = list(job.committed_words)
                last_end = job.last_committed_end_s
                origin = job.window_origin_sample
                full_tail = job.audio_window
                total_decode_ms = 0.0
                max_step_decode_ms = 0.0

                # Bound every Sherpa decode call to <= ~1.9s even if a client bursts audio
                # faster than real-time before interim ticks advance the window.
                _txt = ""
                if full_tail.size == 0:
                    final_words = committed
                else:
                    step_offset = 0
                    while True:
                        remaining = full_tail.size - step_offset
                        if remaining <= _WS_MAX_ACTIVE_WINDOW_SAMPLES:
                            chunk_audio = full_tail[step_offset:]
                            is_last_slice = True
                        else:
                            chunk_audio = full_tail[
                                step_offset : step_offset + _WS_ADVANCE_TRIGGER_SAMPLES
                            ]
                            is_last_slice = False

                        await runtime.stt_semaphore.acquire()
                        runtime.active_stt_jobs += 1
                        try:
                            _txt, win_words, step_decode_ms = await asyncio.to_thread(
                                decode_stt_window_sync,
                                chunk_audio,
                                lead_pad_s=0.18,
                                trail_pad_s=0.22,
                                keyterms=job.keyterms,
                            )
                        finally:
                            runtime.active_stt_jobs -= 1
                            runtime.stt_semaphore.release()

                        total_decode_ms += step_decode_ms
                        if step_decode_ms > max_step_decode_ms:
                            max_step_decode_ms = step_decode_ms
                        slice_origin_sample = origin + step_offset
                        slice_origin_s = slice_origin_sample / float(_WS_TARGET_SR)
                        merged = _merge_window_words(
                            committed, win_words, slice_origin_s, last_end
                        )
                        if is_last_slice:
                            final_words = merged
                            break

                        if len(merged) > len(committed) + 1:
                            committed = merged[:-1]
                        else:
                            committed = merged
                        if committed:
                            last_end = float(committed[-1]["end"])
                        next_offset = max(
                            step_offset + _WS_TARGET_SR,
                            int(last_end * _WS_TARGET_SR) - origin - _WS_ACOUSTIC_OVERLAP_SAMPLES,
                        )
                        if next_offset <= step_offset:
                            next_offset = step_offset + _WS_ADVANCE_TRIGGER_SAMPLES - _WS_ACOUSTIC_OVERLAP_SAMPLES
                        step_offset = next_offset

                final_text = unicodedata.normalize(
                    "NFC", " ".join(w["text"] for w in final_words).strip()
                )
                if not final_text and _txt and not job.committed_words:
                    final_text = _txt
                if final_text and not final_words:
                    final_words = [
                        {
                            "text": tok,
                            "start": 0.0,
                            "end": 0.12,
                            "type": "word",
                            "logprob": None,
                        }
                        for tok in final_text.split()
                    ]
                final_conf = compute_stt_confidence(
                    final_text,
                    final_words,
                    audio_quality=job.audio_quality,
                    noise_floor=job.noise_floor,
                )
                await websocket.send_json(
                    {
                        "type": "final",
                        "text": final_text,
                        "words": final_words,
                        "confidence": final_conf,
                        "unprompted": job.unprompted,
                        "segment_id": job.segment_id,
                        "turn_id": job.turn_id,
                        "session_id": job.session_id,
                        "page_id": job.page_id,
                        "epoch_ms": int(time.time() * 1000),
                        "audio_ended_ms": job.audio_ended_ms,
                        "decode_ms": round(max_step_decode_ms, 2),
                        "provider": "local",
                        "model_version": STT_MODEL_VERSION,
                        "audio_quality": job.audio_quality,
                    }
                )

            if session.stopped:
                break

            # 2. Decode latest rolling interim (coalesced; stale interims superseded automatically)
            target_seq = session.latest_interim_seq
            if (
                target_seq > session.last_decoded_interim_seq
                and session.in_speech
                and session.seg_total_samples >= _WS_INTERIM_MIN_SPEECH_SAMPLES
            ):
                session.last_decoded_interim_seq = target_seq
                win_audio, origin_sample, committed, last_end = session._snapshot_window()
                seg_id = session.segment_id
                turn_id = session.turn_id
                sess_id = session.session_id
                page_id = session.page_id
                total_seg_samples = session.seg_total_samples
                audio_ended_ms = round(
                    session.total_samples_received / _WS_TARGET_SR * 1000.0
                )
                quality = session._build_quality()
                cur_keyterms = list(session.keyterms) if session.keyterms else None
                cur_unprompted = not bool(cur_keyterms)
                cur_nf = session.noise_floor

                await runtime.stt_semaphore.acquire()
                runtime.active_stt_jobs += 1
                try:
                    _txt, win_words, decode_ms = await asyncio.to_thread(
                        decode_stt_window_sync,
                        win_audio,
                        lead_pad_s=0.12,
                        trail_pad_s=0.12,
                        keyterms=cur_keyterms,
                    )
                finally:
                    runtime.active_stt_jobs -= 1
                    runtime.stt_semaphore.release()

                # Only discard if the segment already flushed/ended before this decode finished.
                # Never discard a completed interim just because newer audio arrived mid-decode
                # (otherwise continuous speech starves interims until final flush!).
                if (
                    not session.in_speech
                    or session.segment_id != seg_id
                    or any(j.segment_id == seg_id for j in session.pending_flushes)
                ):
                    continue

                # Advance active window origin in O(1) while still on the same active segment
                new_committed, new_origin, new_last_end = _advance_bounded_window(
                    seg_total_samples=total_seg_samples,
                    window_origin_sample=origin_sample,
                    committed_words=committed,
                    window_words=win_words,
                    last_committed_end_s=last_end,
                )
                if new_origin > session.window_origin_sample:
                    session.committed_words = new_committed
                    session.window_origin_sample = new_origin
                    session.last_committed_end_s = new_last_end

                interim_words = _merge_window_words(
                    committed,
                    win_words,
                    origin_sample / float(_WS_TARGET_SR),
                    last_end,
                )
                interim_text = unicodedata.normalize(
                    "NFC", " ".join(w["text"] for w in interim_words).strip()
                )
                interim_conf = compute_stt_confidence(
                    interim_text,
                    interim_words,
                    audio_quality=quality,
                    noise_floor=cur_nf,
                )
                await websocket.send_json(
                    {
                        "type": "interim",
                        "text": interim_text,
                        "words": interim_words,
                        "confidence": interim_conf,
                        "unprompted": cur_unprompted,
                        "segment_id": seg_id,
                        "turn_id": turn_id,
                        "session_id": sess_id,
                        "page_id": page_id,
                        "epoch_ms": int(time.time() * 1000),
                        "audio_ended_ms": audio_ended_ms,
                        "decode_ms": round(decode_ms, 2),
                        "provider": "local",
                        "model_version": STT_MODEL_VERSION,
                        "audio_quality": quality,
                    }
                )

    decode_task = asyncio.create_task(_decode_and_emit_loop())
    try:
        while True:
            msg = await websocket.receive()
            msg_type = msg.get("type")
            if msg_type == "websocket.disconnect":
                session.enqueue_flush(carry_tail=False)
                session.stopped = True
                session.decode_event.set()
                break

            raw_bytes = msg.get("bytes")
            if raw_bytes is not None:
                usable_len = len(raw_bytes) - (len(raw_bytes) % 2)
                if usable_len > 0:
                    pcm = (
                        np.frombuffer(raw_bytes[:usable_len], dtype="<i2").astype(
                            np.float32
                        )
                        / 32768.0
                    )
                    if session.sample_rate != _WS_TARGET_SR and pcm.size > 0:
                        if librosa is not None:
                            pcm = await asyncio.to_thread(
                                librosa.resample,
                                pcm,
                                orig_sr=session.sample_rate,
                                target_sr=_WS_TARGET_SR,
                            )
                        else:
                            out_len = max(1, int(round(pcm.size * _WS_TARGET_SR / session.sample_rate)))
                            pcm = np.interp(
                                np.linspace(0.0, 1.0, out_len),
                                np.linspace(0.0, 1.0, pcm.size),
                                pcm,
                            ).astype(np.float32)
                    session.push_pcm16k(pcm.astype(np.float32, copy=False))
                continue

            raw_text = msg.get("text")
            if raw_text is not None:
                try:
                    ctrl = json.loads(raw_text)
                except Exception:
                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": "INVALID_CONTROL_MESSAGE",
                            "message": "Invalid JSON control frame.",
                            "retryable": False,
                        }
                    )
                    continue

                if not isinstance(ctrl, dict):
                    continue
                action = str(ctrl.get("type") or "").strip().lower()
                if action == "start":
                    new_sess = str(ctrl.get("session_id") or "").strip()[:80]
                    new_page = str(ctrl.get("page_id") or "").strip()[:80]
                    new_turn = str(ctrl.get("turn_id") or "").strip()[:80]
                    if (
                        session.in_speech
                        and (new_sess != session.session_id or new_page != session.page_id)
                    ):
                        session.reset_segment()
                    session.session_id = new_sess or session.session_id
                    session.page_id = new_page or session.page_id
                    session.turn_id = new_turn or session.turn_id
                    sr_val = ctrl.get("sample_rate")
                    if isinstance(sr_val, int) and 8000 <= sr_val <= 96000:
                        session.sample_rate = sr_val
                    lang_val = ctrl.get("language")
                    if isinstance(lang_val, str) and lang_val.strip():
                        session.language = lang_val.strip()[:8]
                    vad_val = str(ctrl.get("vad_mode") or "").strip().lower()
                    if vad_val in ("client", "server"):
                        session.vad_mode = vad_val
                    raw_kt = ctrl.get("keyterms")
                    session.keyterms = (
                        _parse_keyterms_input(raw_kt)
                        if isinstance(raw_kt, (list, str))
                        else None
                    )
                    await websocket.send_json(
                        {
                            "type": "ready",
                            "session_id": session.session_id,
                            "page_id": session.page_id,
                            "turn_id": session.turn_id,
                            "sample_rate": _WS_TARGET_SR,
                            "vad_mode": session.vad_mode,
                            "unprompted": not bool(session.keyterms),
                            "model_version": STT_MODEL_VERSION,
                            "stt_mode": STT_MODE,
                        }
                    )
                elif action == "flush":
                    flush_turn = str(ctrl.get("turn_id") or "").strip()[:80]
                    next_turn = str(ctrl.get("next_turn_id") or "").strip()[:80]
                    session.enqueue_flush(
                        carry_tail=(session.vad_mode != "client"),
                        turn_id_override=flush_turn or session.turn_id,
                        emit_empty_ack=(session.vad_mode == "client"),
                    )
                    if next_turn:
                        session.turn_id = next_turn
                    elif flush_turn:
                        session.turn_id = flush_turn
                elif action == "stop":
                    session.enqueue_flush(carry_tail=False)
                    session.stopped = True
                    session.decode_event.set()
                    break
                elif action == "ping":
                    await websocket.send_json({"type": "pong"})
    except WebSocketDisconnect:
        session.stopped = True
        session.decode_event.set()
    finally:
        session.stopped = True
        session.decode_event.set()
        try:
            await asyncio.wait_for(decode_task, timeout=10.0)
        except Exception:
            if not decode_task.done():
                decode_task.cancel()
                await asyncio.gather(decode_task, return_exceptions=True)
        try:
            await websocket.close()
        except Exception:
            pass


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("VIREAD_VOICE_WORKER_HOST", "127.0.0.1")
    port = int(os.environ.get("VIREAD_VOICE_WORKER_PORT", "8010"))
    uvicorn.run(app, host=host, port=port, log_level="info")
