FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    VIREAD_VOICE_WORKER_HOST=0.0.0.0 \
    VIREAD_VOICE_WORKER_PORT=7860 \
    PORT=7860 \
    VIREAD_VOICE_RUNTIME_DIR=/home/user/voice-runtime \
    HF_HOME=/home/user/voice-runtime/hf-cache \
    VIREAD_SHERPA_MODEL_DIR=/home/user/voice-runtime/models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09 \
    VIREAD_VOICE_TTS_PRECISION=int8 \
    VIREAD_VOICE_TTS_THREADS=2 \
    VIREAD_VOICE_TTS_HYBRID_WORD_FP32=0 \
    OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=2 \
    MKL_NUM_THREADS=2

RUN apt-get update && apt-get install -y --no-install-recommends \
        bzip2 \
        ca-certificates \
        curl \
        libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

# Install pinned VieNeu + Sherpa voice runtime (kept separate from OCR ABI pins)
RUN pip install --no-cache-dir --upgrade \
    "vieneu==3.8.5" \
    "tokenizers==0.23.3" \
    "sherpa-onnx==2.0.2" \
    "onnxruntime==1.32.0" \
    "sea-g2p==0.10.0" \
    "librosa==1.0.1" \
    "soundfile>=0.12.1" \
    "av>=14.0.0" \
    "fastapi>=0.115.0" \
    "uvicorn[standard]>=0.32.0" \
    "python-multipart>=0.0.12" \
    "scipy>=1.11.0" \
    "numpy>=1.26.4,<2.3"

RUN useradd -m -u 1000 user \
    && mkdir -p /app/scripts/windows /app/backend/app/services \
       /home/user/voice-runtime/hf-cache \
       /home/user/voice-runtime/models \
       /home/user/voice-runtime/tts-cache \
    && touch /app/backend/app/__init__.py /app/backend/app/services/__init__.py \
    && chown -R 1000:1000 /app /home/user/voice-runtime

# Download and SHA-256 verify pinned Sherpa-ONNX Vietnamese Zipformer 30M int8 STT model
RUN curl -fsSL \
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2" \
      -o /tmp/sherpa-vi.tar.bz2 \
    && tar -xjf /tmp/sherpa-vi.tar.bz2 -C /home/user/voice-runtime/models \
    && rm -f /tmp/sherpa-vi.tar.bz2 \
    && cd /home/user/voice-runtime/models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09 \
    && printf "%s\n" \
      "8ef5286dd427eb108055c2ddc1982aa31e544706072d5ea228729292dacade68  encoder.int8.onnx" \
      "cf2aa385b82c9d5d40cd29c3188af52d0249b3b78f0d4b7eb84ad502d50c7e7f  decoder.onnx" \
      "7311d2e17b810ecea515d79c71cc4668af8759256a06fa01d27047772320c821  joiner.int8.onnx" \
      "ca8171f8bbd516c050b627582f2125c8f5f1f6ed967ab41b0fa9aae2cf61b492  tokens.txt" \
      "002894e7a82d80ffa5e25008ec8c5496159db804005e2103de96b01b4c13d445  bpe.model" \
      | sha256sum -c - \
    && chown -R 1000:1000 /home/user/voice-runtime

USER 1000
WORKDIR /app

# Exercise the tokenizer too. Loading the model alone can succeed with an
# incompatible tokenizer API and leave speech unusable on the first word.
RUN python -c "from vieneu import Vieneu; tts = Vieneu(mode='v3turbo', backend='onnx', precision='int8', threads=2); tts.infer('Xin chào.', voice='Trúc Ly', temperature=0.22, top_k=15, apply_watermark=False)"

COPY --chown=1000:1000 scripts/windows/voice_worker.py /app/scripts/windows/voice_worker.py
COPY --chown=1000:1000 backend/app/services/vietnamese_tts_normalizer.py /app/backend/app/services/vietnamese_tts_normalizer.py

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:7860/health', timeout=4).read()"

CMD ["python", "/app/scripts/windows/voice_worker.py"]
