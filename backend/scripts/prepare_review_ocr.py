"""Install the pinned Vietnamese print reader at build time, never during a scan."""
from __future__ import annotations

import argparse
import hashlib
import sys
import tempfile
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.services.ocr_ai.printed_text import (
    MODEL_BYTES, MODEL_COMMIT, MODEL_SHA256, REVIEW_DATA, installed_data,
)


def main(*, check: bool) -> None:
    import tesserocr
    import zxingcpp
    from PIL import Image

    # Build-time native library check with a generated, non-navigable symbol.
    sample = zxingcpp.create_barcode("VIREAD-CHECK", zxingcpp.BarcodeFormat.QRCode).to_image(scale=3)
    with Image.frombytes("L", (sample.shape[1], sample.shape[0]), bytes(sample)) as image:
        if zxingcpp.read_barcode(image, formats=zxingcpp.BarcodeFormat.AllMatrix) is None:
            raise RuntimeError("Local matrix code detector is not ready")

    directory = installed_data()
    if directory is None:
        if check:
            raise RuntimeError("Vietnamese print model missing or invalid")
        # Unmodified Apache-2.0 tessdata_fast weights from the Tesseract project.
        url = f"https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/{MODEL_COMMIT}/vie.traineddata"
        with urllib.request.urlopen(url, timeout=45) as response:
            data = response.read(MODEL_BYTES + 1)
        if len(data) != MODEL_BYTES or hashlib.sha256(data).hexdigest() != MODEL_SHA256:
            raise RuntimeError("Vietnamese print model failed its integrity check")
        REVIEW_DATA.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=REVIEW_DATA) as tmp:
            source = Path(tmp) / "vie.traineddata"
            source.write_bytes(data)
            source.replace(REVIEW_DATA / source.name)
        directory = REVIEW_DATA
    with tesserocr.PyTessBaseAPI(path=directory.as_posix() + "/", lang="vie") as reader:
        if reader.GetInitLanguagesAsString() != "vie":
            raise RuntimeError("Vietnamese print reader is not ready")
    print("Verified local matrix code detection, Vietnamese print reader and language data.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="Check locally without downloading anything")
    main(check=parser.parse_args().check)
