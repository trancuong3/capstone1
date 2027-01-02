FROM python:3.12-slim

ARG APP_UID=10001
ARG APP_GID=10001
ARG APP_HOME=/var/cache/viread
ARG APP_PORT=8020
ARG PREBAKE_CHECKPOINT_URL=""
ARG PREBAKE_CHECKPOINT_SHA256="200edce460606275481dda19c50b7763620a112ddc66a8378982bddc013114a6"
ARG PREBAKE_CONFIG_URL=""
ARG PREBAKE_CONFIG_SHA256="140f4b4a0b1036b074cf7d661e18d8e26303f8a3f5457a700187a9ec101cfb3c"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=2 \
    MKL_NUM_THREADS=2 \
    VIREAD_OCR_CPU_THREADS=2 \
    HOME=${APP_HOME} \
    PADDLEOCR_HOME=${APP_HOME}/.paddleocr \
    XDG_CACHE_HOME=/tmp/.cache \
    MPLCONFIGDIR=/tmp/matplotlib \
    TORCH_HOME=/tmp/torch \
    VIREAD_OCR_PREBAKED_MODEL_DIR=${APP_HOME}/viread-models \
    VIREAD_OCR_MODEL_CACHE_DIR=/tmp/viread-models \
    PORT=${APP_PORT} \
    PYTHONPATH=/app:/app/backend

RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr \
    tesseract-ocr-vie \
    libgl1 \
    libglib2.0-0 \
    libgomp1 \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY ocr_worker/requirements.txt /app/ocr_worker/requirements.txt

ARG PIP_DEFAULT_TIMEOUT=120
ARG PIP_RETRIES=8
ARG PIP_RESUME_RETRIES=8
ARG PIP_DISABLE_PIP_VERSION_CHECK=1

# pip 25.2 can resume interrupted wheel downloads. Cache complete downloads
# across failed and repeated BuildKit builds.
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m pip install pip==25.2 setuptools==77.0.3

# Pin setuptools<82 (pkg_resources required by paddle), CPU PyTorch wheels,
# --no-deps on vietocr/imgaug/paddleocr/gdown (prevents matplotlib & opencv-python),
# and enforce sole cv2 owner (opencv-python-headless==4.10.0.84).
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --index-url https://download.pytorch.org/whl/cpu \
        torch==2.14.1 torchvision==0.29.1

RUN --mount=type=cache,target=/root/.cache/pip \
    grep -vE '^(setuptools|torch|torchvision|paddleocr|imgaug|vietocr|gdown|prefetch-generator)==' /app/ocr_worker/requirements.txt > /tmp/ocr-base-reqs.txt \
    && pip install -r /tmp/ocr-base-reqs.txt \
    && pip install --no-deps \
        gdown==4.4.0 \
        prefetch-generator==1.0.1 \
        vietocr==0.3.12 \
        imgaug==0.4.0 \
        paddleocr==2.7.3 \
    && pip uninstall -y opencv-python opencv-contrib-python \
    && pip install --force-reinstall --no-deps opencv-python-headless==4.10.0.84 \
    && rm -f /tmp/ocr-base-reqs.txt \
    && python -c "import setuptools, pkg_resources, cv2, numpy, google.protobuf, pytesseract, torch, paddle, paddleocr, vietocr; assert numpy.__version__ == '1.26.4'; assert google.protobuf.__version__ == '3.20.2'; assert cv2.__version__ == '4.10.0'"

COPY ocr_worker /app/ocr_worker
COPY ai/vietocr_v2/original_artifact.json /app/ai/vietocr_v2/original_artifact.json
COPY backend/app/services/ocr_engine.py /app/backend/app/services/ocr_engine.py
COPY backend/app/services/ocr_adjudication.py /app/backend/app/services/ocr_adjudication.py
COPY backend/app/services/ocr_punctuation.py /app/backend/app/services/ocr_punctuation.py
COPY backend/app/services/ocr_evidence.py /app/backend/app/services/ocr_evidence.py
COPY backend/app/services/ocr_text_utils.py /app/backend/app/services/ocr_text_utils.py
COPY backend/app/services/word_box_geometry.py /app/backend/app/services/word_box_geometry.py
COPY backend/app/services/viread_vietocr_v2_preprocessing.py /app/backend/app/services/viread_vietocr_v2_preprocessing.py

RUN groupadd --gid ${APP_GID} appuser \
    && useradd --uid ${APP_UID} --gid appuser --create-home --home-dir ${APP_HOME} --shell /usr/sbin/nologin appuser \
    && mkdir -p ${APP_HOME}/.paddleocr ${APP_HOME}/viread-models /tmp/.cache /tmp/matplotlib /tmp/torch /tmp/viread-models \
    && chown -R appuser:appuser /app ${APP_HOME} /tmp/.cache /tmp/matplotlib /tmp/torch /tmp/viread-models

USER appuser

# Pre-warm PaddleOCR ~16.34 MB det/rec/cls weights into ~/.paddleocr under target UID.
RUN python -c "import torch, paddle; from paddleocr import PaddleOCR; PaddleOCR(use_angle_cls=False, lang='vi', det_algorithm='DB', show_log=False)"

# Optionally pre-bake SHA-256 verified FLOW1_EXTERNAL_TRDG checkpoint for zero-egress cold starts.
RUN python -m ocr_worker.prebake

EXPOSE ${APP_PORT}

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD python -c "import json, os, sys, urllib.request; p = os.environ.get('PORT', '8020'); response = urllib.request.urlopen(f'http://127.0.0.1:{p}/health', timeout=3); sys.exit(0 if json.load(response).get('ready') is True else 1)"

CMD ["sh", "-c", "exec python -m ocr_worker.worker --host 0.0.0.0 --port ${PORT:-8020}"]
