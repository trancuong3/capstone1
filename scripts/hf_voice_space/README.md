---
title: ViRead Voice Worker (VieNeu + Sherpa)
emoji: 🎙️
colorFrom: blue
colorTo: green
sdk: docker
app_port: 7860
---

# ViRead 0-VND CPU Voice Worker (VieNeu-TTS + Sherpa-ONNX)

Packages `scripts/windows/voice_worker.py` on port `7860` for Hugging Face Space CPU (`cpu-basic`, 2 vCPU / 16 GB RAM) so ViRead can synthesize all **8 canonical regional Vietnamese voices** (`local_north_*`, `local_central_*`, `local_south_*`) and run Vietnamese Zipformer STT at **0 VND API cost**.

## Required Space Secrets & Backend Environment Variables

1. On the Hugging Face Space (`Settings -> Variables and secrets`):
   - `VIREAD_VOICE_WORKER_TOKEN`: Shared bearer token (at least 32 random characters).
   - Optional overrides:
     - `VIREAD_VOICE_TTS_PRECISION=int8` (default in container for low-latency 2-vCPU synthesis)
     - `VIREAD_VOICE_TTS_THREADS=2`

2. On the Render / Backend service:
   - `LOCAL_VOICE_WORKER_URL`: Public Space HTTPS base URL (e.g. `https://<owner>-viread-voice-worker.hf.space`) used by `cron_dispatch_service.py` for non-blocking `/health` keepwarm pings strictly after fast DB sweeps and heartbeat persistence.
   - `VIREAD_LOCAL_VOICE_WORKER_URL`: Same Space URL used by `LocalVoiceProvider`.
   - `VIREAD_VOICE_WORKER_TOKEN`: Exact same bearer token configured on the Space.
   - Optional `HF_TOKEN`: Only needed if running a private Hugging Face Space.

## Build Context Note

This `Dockerfile` expects the repository root build context so it copies:
- `scripts/windows/voice_worker.py`
- `backend/app/services/vietnamese_tts_normalizer.py`

Run locally with Docker from repository root:

```bash
docker build -f scripts/hf_voice_space/Dockerfile -t viread-voice-space .
docker run --rm -p 7860:7860 -e VIREAD_VOICE_WORKER_TOKEN="replace-with-32-plus-char-secret" viread-voice-space
```

Health check endpoint:

```bash
curl -fsS http://127.0.0.1:7860/health
```
