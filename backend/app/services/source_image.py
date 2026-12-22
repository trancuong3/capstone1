"""Check each uploaded image before any crop, transpose or RGB conversion."""

from fastapi import HTTPException
from PIL import Image, TiffImagePlugin


def _png_gray_key(image: Image.Image) -> int | None:
    """Resolve transparency before Pillow expands gray samples or truncates 16-bit data."""
    if image.format != "PNG" or (
        "A" not in image.getbands() and "transparency" not in image.info
    ):
        return None
    # The source stream is still available before load(). Only read IHDR,
    # leaving the decoder at exactly the offset chosen by Image.open().
    source = getattr(image, "fp", None)
    if source is None:
        raise ValueError("Cannot verify transparent PNG after decoding")
    position = source.tell()
    try:
        source.seek(0)
        header = source.read(26)
    finally:
        source.seek(position)
    if len(header) != 26 or header[12:16] != b"IHDR":
        raise ValueError("Invalid transparent PNG header")
    depth, color = header[24:26]
    if depth == 16:
        # 65534/65535 alpha can become fully opaque in an 8-bit decoder.
        # RGB keys likewise require all sixteen bits. A rounded image
        # cannot certify the original even if the result looks uniform.
        raise ValueError("Unverifiable 16-bit transparent PNG")
    if color != 0 or depth not in (1, 2, 4):
        return None
    key = image.info["transparency"]
    maximum = (1 << depth) - 1
    # Some Pillow versions already expand 1-bit white to 255 in info.
    if depth == 1 and key == 255:
        return 255
    if type(key) is not int or not 0 <= key <= maximum:
        raise ValueError("Invalid transparent gray key")
    return key * (255 // maximum)


def require_opaque(image: Image.Image) -> None:
    """Reject even one hidden pixel, including palette entries and colour keys."""
    gray_key = _png_gray_key(image)
    if isinstance(image, TiffImagePlugin.TiffImageFile) and "A" in image.getbands():
        # TIFF tags are per page. Inspect BitsPerSample before decoding
        # this page into Pillow's eight-bit RGBA representation.
        bits = image.tag_v2.get(TiffImagePlugin.BITSPERSAMPLE, ())
        if not bits or max(bits) > 8:
            raise ValueError("Unverifiable transparent TIFF")
    image.load()
    if gray_key is not None:
        if image.histogram()[gray_key]:
            raise ValueError("Ambiguous transparent gray sample")
        return
    if "A" in image.getbands():
        with image.getchannel("A") as alpha:
            bounds = alpha.getextrema()
    elif "transparency" in image.info:
        with image.convert("RGBA") as rgba, rgba.getchannel("A") as alpha:
            bounds = alpha.getextrema()
    else:
        return
    if bounds != (255, 255):
        raise ValueError("Ambiguous transparent page")


def require_opaque_upload_frame(image: Image.Image) -> None:
    """Validate the current page after the caller checks its pixel budget."""
    try:
        require_opaque(image)
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail="Hãy gửi ảnh trang sách có nền rõ, không trong suốt.",
        ) from exc


def require_static_upload(image: Image.Image) -> None:
    """Only the document iterator may process a multi-page upload."""
    if getattr(image, "n_frames", 1) != 1:
        raise HTTPException(status_code=422, detail="Hãy gửi một ảnh tĩnh của một trang sách.")
    require_opaque_upload_frame(image)
