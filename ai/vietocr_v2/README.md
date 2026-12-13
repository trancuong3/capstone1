# ViRead VietOCR V2

Both training profiles fine-tune the active VietOCR `vgg_transformer` checkpoint. The Original weights, architecture, 229-character vocabulary and input dimensions are locked. The profiles have independent datasets and share benchmark, review and rollback procedures. See the [Vietnamese runbook](../../docs/viread-colab-free-training.md) for Admin and Colab instructions.

## Flow 1

Prepare **500–1,000 human-verified real line crops** and **20,000–50,000 TRDG lines** in one registered dataset version. These counts include holdout. Each source needs both train and validation groups. The deterministic 70/15/15 split keeps each source group together. Only train and validation crops enter the trainer.

Run these commands at the repository root. Use the project's OCR environment with PaddleOCR and DBNet for the first command. The isolated training requirements do not include PaddleOCR.

```powershell
.\backend\.venv\Scripts\python.exe -m ai.vietocr_v2.flow1_prepare --annotations data/external_annotations.json --output work/flow1
```

The input is a JSON array. Each line needs an image path, a unique `annotation_id`, a document or page `group_id`, a human-reviewed label, `verified: true`, and a `bbox` containing `[x1, y1, x2, y2]` in image pixels. DBNet supplies box proposals only. Review ambiguous matches in `needs_review.json`.

Create a separate Python 3.12 environment for TRDG and local dataset checks. Keep the backend's OpenCV and NumPy pins intact. The example uses two reviewed Vietnamese fonts and 40 images per font per source string. With 250 distinct lines this produces 20,000 synthetic samples.

```powershell
py -3.12 -m venv .venv-training
.\.venv-training\Scripts\Activate.ps1
python -m pip install -r ai/vietocr_v2/requirements.txt
python -m pip check
python -m ai.vietocr_v2.flow1_trdg_generate --texts data/vietnamese_training_text.txt `
  --font data/fonts/font-a.ttf --font data/fonts/font-b.ttf --count-per-text 40 --output work/flow1

$inputs = @(
  '--external-manifest', 'work/flow1/flow1_external.jsonl',
  '--trdg-manifest', 'work/flow1/flow1_trdg.jsonl',
  '--trdg-provenance', 'work/flow1/flow1_trdg_provenance.json'
)
python -m ai.vietocr_v2.flow1_register @inputs --check-only
```

The offline check verifies image hashes, provenance coverage, labels against the locked vocabulary, source counts, group splits and duplicates. Relative image paths are resolved against the corresponding manifest or provenance file. A separate `--locked-test-manifest` accepts an array of human-verified `sample_id`, `annotation_id`, `group_id`, `image`, `label`, and `verified` records. Keep its images and groups independent of all training data.

For an upload, supply a valid Admin access token in the private environment variable `VIREAD_ADMIN_BEARER`. Use the backend origin without an API suffix.

```powershell
$env:VIREAD_API_BASE = 'https://your-backend.example'
python -m ai.vietocr_v2.flow1_register @inputs --upload-state "$env:TEMP\viread-flow1.sqlite"
python -m ai.vietocr_v2.flow1_register --queue-version '<dataset_version.id>'
```

Reuse the same SQLite file to resume confirmed uploads after a connection or sign-in interruption. The server rechecks stored bytes. Replace the placeholder with the returned UUID for the combined `FLOW2_EXTERNAL_TRDG` dataset. The queue command calls `POST /books/admin/viread-training/flow1/trigger?dataset_version_id=<UUID>` with Admin authorization. A job without a suitable Locked Test can finish as `CANDIDATE` and await evaluation.

## Flow 2

Admin confirmation creates an outbox event for the exact page revision. Verified word boxes are ordered and grouped into line crops. Only eligible, synchronized samples with valid provenance and consent enter the snapshot. The legacy source identifier is `FLOW1_VERIFIED`. One page may have several lines but belongs to one split.

Use **Admin → Huấn luyện OCR** to create a snapshot and queue training. This requires train and validation groups and an unused Locked Test with at least 200 pairs in 30 independent groups. `READY_TO_CREATE` means eligible holdout data can be sealed during scheduling. The trigger returns `LOCKED_TEST_REQUIRED_BEFORE_TRAINING` when there is no suitable set. Private family books are excluded from Locked Test.

## Training and evaluation

Use [the interactive worker notebook](viread_vietocr_v2_colab_worker.ipynb) for either profile. The older Drive-mount notebook is deprecated. Colab Free needs a user-started GPU runtime. The worker checks CUDA, memory and disk before claiming at most one job. It reads the backend's queue using `VIREAD_TRAINING_WORKER_TOKEN`. The owner's Drive connection is managed by the backend. Cloud deployments use Apps Script Bridge. See the [separate paid setup guide](../../docs/viread-colab-enterprise-setup.md) for Colab Enterprise.

The notebook fetches `main` and installs `requirements-colab.txt` plus `vietocr==0.3.12` with `--no-deps`. Deploy the matching backend before queuing. Every job pins SHA-256 values for `train.py` and both requirements files. Architecture and vocabulary are checked against `original_artifact.json` using the YAML bundled in `ocr_worker/configs`.

The queue defaults to 5,000 steps. Flow 1 uses batch size 8 and up to 5 frozen VGG epochs. Flow 2 uses batch size 16 and up to 3 frozen epochs. The trainer caps the frozen stage, unfreezes the network at a learning rate of 1e-5, and retains the lowest validation loss including the parent at step zero. It saves a local checkpoint after the initial evaluation, every 100 steps, on validation, and at the end. Remote intermediate sync is off by default. Set `VIREAD_REMOTE_RESUME_SYNC_INTERVAL_STEPS` to 500 or more in the worker environment to enable it. A disconnected runtime can only restore intact, committed state matching the job.

Review the candidate checkpoint hash, step count, paired Locked Test and quality gate in Admin. Promotion requires `V2_WIN` and explicit Admin approval. A rejected candidate leaves the active model unchanged.

The repository does not supply real training images, reviewed font assets, a curated Vietnamese corpus, Locked Test labels, credentials or a GPU runtime. Training labels are never autocorrected.
