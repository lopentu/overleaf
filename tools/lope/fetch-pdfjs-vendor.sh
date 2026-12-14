#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
materializer="$root/tools/lope/materialize_pdfjs_vendor.py"

# Offline builds can supply the exact asset already retained in recovery storage.
if (( $# == 1 )); then
    exec python3 -IB "$materializer" --checkout "$root" --local-tar "$1"
fi
test "$#" -eq 0
asset="$(python3 -IB "$materializer" --asset-url)"
stage="$(mktemp -d)"
trap 'rm -- "$stage/vendor.tgz"; rmdir -- "$stage"' EXIT
: > "$stage/vendor.tgz"
curl --disable --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' --connect-timeout 15 \
    --max-time 90 --max-filesize 9403408 --output "$stage/vendor.tgz" "$asset"
python3 -IB "$materializer" --checkout "$root" --local-tar "$stage/vendor.tgz"
