"""Verify or materialize the named public PDF.js tar from pre-existing local bytes."""

from __future__ import annotations

import argparse
import ctypes
import errno
import hashlib
import json
import os
import re
import secrets
import stat
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TARGET = Path("services/web/vendor/pdfjs-dist-lope-actualtext-6e0c4dd.tgz")
MANIFEST = ROOT / "pdfjs-vendor.json"
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
DIR_FLAGS = FILE_FLAGS | os.O_DIRECTORY


class Refusal(ValueError):
    """An allowlisted local source or custody gate was not satisfied."""


def need(condition: object, gate: str) -> None:
    if not condition:
        raise Refusal(gate)


def unique(rows: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for name, value in rows:
        need(name not in result, "manifest-duplicate-key")
        result[name] = value
    return result


def read_pinned(
    name: str | Path, expected: int, *, exact: bool = True, directory: int | None = None
) -> bytes:
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=directory)
    except FileNotFoundError:
        raise
    except OSError as error:
        raise Refusal("file-open") from error
    with os.fdopen(fd, "rb") as file:
        initial = os.fstat(file.fileno())
        right_size = (
            initial.st_size == expected if exact else 0 < initial.st_size <= expected
        )
        need(
            stat.S_ISREG(initial.st_mode) and initial.st_nlink == 1 and right_size,
            "file-shape",
        )
        payload = file.read(initial.st_size + 1)
        final = os.fstat(file.fileno())
        current = os.stat(name, dir_fd=directory, follow_symlinks=False)
        captured = (
            initial.st_dev,
            initial.st_ino,
            initial.st_size,
            initial.st_mtime_ns,
            initial.st_ctime_ns,
        )
        need(
            len(payload) == initial.st_size
            and all(
                (
                    info.st_dev,
                    info.st_ino,
                    info.st_size,
                    info.st_mtime_ns,
                    info.st_ctime_ns,
                )
                == captured
                for info in (final, current)
            ),
            "file-changed",
        )
        return payload


def load_manifest() -> tuple[int, str, str]:
    record = json.loads(
        read_pinned(MANIFEST, 4096, exact=False), object_pairs_hook=unique
    )
    need(
        isinstance(record, dict)
        and set(record)
        == {
            "format",
            "path",
            "archive_bytes",
            "archive_sha256",
            "mozilla_merge",
            "mozilla_tree",
            "patched_source_sha256",
            "distribution_version",
            "immutable_public_producer",
        },
        "manifest-fields",
    )
    need(
        type(record["format"]) is int
        and record["format"] == 1
        and record["path"] == TARGET.as_posix()
        and type(record["archive_bytes"]) is int
        and 0 < record["archive_bytes"] <= 10 << 20
        and record["distribution_version"] == "7.0.0",
        "manifest-policy",
    )
    url = record["immutable_public_producer"]
    need(
        isinstance(url, str)
        and re.fullmatch(
            r"https://github[.]com/lopentu/overleaf/releases/download/[a-zA-Z0-9._-]+/"
            + re.escape(TARGET.name),
            url,
        ),
        "release-url",
    )
    for name, width in (
        ("archive_sha256", 64),
        ("patched_source_sha256", 64),
        ("mozilla_merge", 40),
        ("mozilla_tree", 40),
    ):
        need(
            isinstance(record[name], str)
            and re.fullmatch(r"[a-f0-9]{" + str(width) + "}", record[name]),
            "manifest-hash",
        )
    assert isinstance(url, str)
    return record["archive_bytes"], record["archive_sha256"], url


def require_owned_dir(fd: int) -> None:
    info = os.fstat(fd)
    need(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == os.geteuid()
        and not info.st_mode & 0o022,
        "workspace-directory-custody",
    )


@contextmanager
def vendor_directory(checkout: Path, *, create: bool) -> Generator[int]:
    need(
        checkout.is_absolute() and checkout.resolve(strict=True) == checkout,
        "workspace-canonical-path",
    )
    chain = [os.open(checkout, DIR_FLAGS)]
    try:
        require_owned_dir(chain[0])
        filesystem = os.fstat(chain[0]).st_dev
        for name in TARGET.parts[:-1]:
            if name == "vendor" and create:
                try:
                    os.mkdir(name, mode=0o755, dir_fd=chain[-1])
                except FileExistsError:
                    pass
            try:
                chain.append(os.open(name, DIR_FLAGS, dir_fd=chain[-1]))
            except OSError as error:
                raise Refusal("workspace-directory-open") from error
            require_owned_dir(chain[-1])
            need(os.fstat(chain[-1]).st_dev == filesystem, "workspace-directory-device")
        yield chain[-1]
    finally:
        for descriptor in reversed(chain):
            os.close(descriptor)


def require_digest(raw: bytes, digest: str) -> None:
    need(hashlib.sha256(raw).hexdigest() == digest, "archive-sha256")


def install(directory: int, raw: bytes) -> bool:
    """Publish one complete file without replacing another writer's bytes."""
    temporary = f".pdfjs-{secrets.token_hex(12)}.tmp"
    fd = os.open(
        temporary,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
        dir_fd=directory,
    )
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fchmod(output.fileno(), 0o644)
            os.fsync(output.fileno())
        rename = ctypes.CDLL(None, use_errno=True).renameat2
        rename.argtypes = (
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_uint,
        )
        rename.restype = ctypes.c_int
        if (
            rename(
                directory,
                os.fsencode(temporary),
                directory,
                os.fsencode(TARGET.name),
                1,
            )
            != 0
        ):
            code = ctypes.get_errno()
            if code == errno.EEXIST:
                return False
            raise OSError(code, "vendor-publication")
        os.fsync(directory)
        return True
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def materialize(checkout: Path, supplied: Path | None) -> str:
    size, digest, _ = load_manifest()
    raw = None
    if supplied is not None:
        need(
            supplied.is_absolute()
            and supplied.parent.resolve(strict=True) == supplied.parent,
            "artifact-canonical-parent",
        )
        raw = read_pinned(supplied, size)
        require_digest(raw, digest)
    with vendor_directory(checkout, create=raw is not None) as directory:
        try:
            existing = read_pinned(TARGET.name, size, directory=directory)
        except FileNotFoundError:
            need(raw is not None, "local-input-required")
            assert raw is not None
            created = install(directory, raw)
            result = read_pinned(TARGET.name, size, directory=directory)
            require_digest(result, digest)
            return "materialized" if created else "already-verified"
        require_digest(existing, digest)
        return "already-verified"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path)
    parser.add_argument("--asset-url", action="store_true")
    parser.add_argument("--local-tar", type=Path)
    options = parser.parse_args()
    if options.asset_url:
        if options.checkout is not None or options.local_tar is not None:
            parser.error(
                "--asset-url cannot be combined with checkout or artifact options"
            )
        try:
            print(load_manifest()[2])
        except (OSError, ValueError):
            print("pdfjs-vendor-refused")
            return 1
        return 0
    if options.checkout is None:
        parser.error("--checkout is required when materializing the archive")
    try:
        status = materialize(options.checkout, options.local_tar)
    except (OSError, ValueError):
        print("pdfjs-vendor-refused")
        return 1
    print(json.dumps({"path": TARGET.as_posix(), "status": status}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
