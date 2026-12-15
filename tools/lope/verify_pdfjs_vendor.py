"""Verify the pinned PDF.js archive committed to this checkout."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
TARGET = Path("services/web/vendor/pdfjs-dist-lope-actualtext-6e0c4dd.tgz")
MAX_ARCHIVE_BYTES = 10 * 1024 * 1024


def verify() -> None:
    manifest = json.loads((TOOLS / "pdfjs-vendor.json").read_text(encoding="utf-8"))
    expected_size = manifest["archive_bytes"]
    expected_digest = manifest["archive_sha256"]
    if (
        manifest["path"] != TARGET.as_posix()
        or type(expected_size) is not int
        or not 0 < expected_size <= MAX_ARCHIVE_BYTES
        or not re.fullmatch(r"[a-f0-9]{64}", expected_digest)
    ):
        raise ValueError("invalid PDF.js archive pin")

    archive = TOOLS.parent.parent / TARGET
    if archive.resolve(strict=True) != archive or not archive.is_file():
        raise ValueError("expected a regular PDF.js archive in the checkout")
    if archive.stat().st_size != expected_size:
        raise ValueError("PDF.js archive size differs from the recorded pin")
    with archive.open("rb") as source:
        actual_digest = hashlib.file_digest(source, "sha256").hexdigest()
    if actual_digest != expected_digest:
        raise ValueError("PDF.js archive checksum differs from the recorded pin")


if __name__ == "__main__":
    try:
        verify()
    except (KeyError, OSError, TypeError, ValueError) as error:
        raise SystemExit(f"PDF.js archive check failed: {error}") from error
