#!/usr/bin/env bash
# Put the pinned gVisor release into runner/.tools/runsc (git-ignored).
# The archive comes from the official gVisor release bucket. Its sha512 is pinned
# here, so a changed file on the server or on disk is refused.
set -euo pipefail

RELEASE=20261019.0
URL="https://storage.googleapis.com/gvisor/releases/release/${RELEASE}/x86_64/gvisor.tar.zstd"
SHA512=bcbf431b2f9a039f6ab23bfe23986031130c0f149294978cedfd46910901deba0737d8642c848f597ed4b5c72324885db4d75ee86a1f6a90915fbe1f2f2eb915

tools="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/.tools"
archive="$tools/download/gvisor-${RELEASE}.tar.zstd"
dest="$tools/runsc"

verify() { echo "$SHA512  $archive" | sha512sum --check --status; }

mkdir -p "$tools/download"
if ! [ -f "$archive" ] || ! verify; then
  curl --fail --location --silent --show-error --retry 3 --output "$archive.part" "$URL"
  mv "$archive.part" "$archive"
fi
verify || { echo "sha512 mismatch: $archive" >&2; exit 1; }

if [ "$(cat "$dest/RELEASE" 2>/dev/null)" != "$RELEASE" ]; then
  rm -rf "$dest.tmp"
  mkdir -p "$dest.tmp"
  # runsc needs the helper programs in gvisor-bin next to itself.
  tar --zstd -xf "$archive" -C "$dest.tmp" --no-same-owner --no-same-permissions runsc gvisor-bin
  echo "$RELEASE" > "$dest.tmp/RELEASE"
  rm -rf "$dest"
  mv "$dest.tmp" "$dest"
fi
"$dest/runsc" --version | grep -qx "runsc version release-${RELEASE}"
echo "runsc ${RELEASE} verified: $dest/runsc"
