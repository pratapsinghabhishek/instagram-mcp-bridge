#!/usr/bin/env bash
# sign-release.sh — maintainer-only local release signing (anti-tamper).
#
# CI builds the installers and publishes them with SHA256SUMS +
# RELEASE-SIGNING-KEY.asc, but CI can NEVER sign: the private key
# (ed25519/1DD0739257C2E032, fingerprint
# ECF44331323480946DE8CA701DD0739257C2E032) lives only in .private/
# on the maintainer's machine and must never be put in CI secrets,
# the repo, or a release asset.
#
# After CI publishes/updates a release, run locally:
#   scripts/sign-release.sh v1.1.0
# It downloads the release assets, verifies SHA256SUMS, creates a
# detached armored GPG signature (<file>.asc) for every installer
# and for SHA256SUMS itself, verifies each signature, uploads the
# .asc files to the same release, and prints VirusTotal hash-search
# URLs. A release is only fully signed once the .asc files are up.
#
# Env overrides:
#   GNUPGHOME   GnuPG home holding the private key
#               (default: ./.private/gnupg when it exists)
#   RELEASE_DIR download/sign directory (default: ./release-sign-<tag>)
set -euo pipefail

TAG="${1:-}"
if [ -z "$TAG" ]; then
  echo "Usage: scripts/sign-release.sh vX.Y.Z" >&2
  exit 2
fi
FINGERPRINT="ECF44331323480946DE8CA701DD0739257C2E032"
KEY_ID="1DD0739257C2E032"
DIR="${RELEASE_DIR:-release-sign-${TAG}}"

for tool in gh gpg sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 1; }
done

# Private key stays local: point GnuPG at .private/gnupg unless the
# maintainer already configured GNUPGHOME. Nothing here copies,
# exports, or uploads private key material.
if [ -z "${GNUPGHOME:-}" ] && [ -d ".private/gnupg" ]; then
  export GNUPGHOME="$PWD/.private/gnupg"
fi
if ! gpg --list-secret-keys --with-colons "$FINGERPRINT" 2>/dev/null | grep -q "^fpr:::::::::${FINGERPRINT}:"; then
  echo "Private signing key ${KEY_ID} not found in GNUPGHOME (${GNUPGHOME:-default})." >&2
  echo "It must exist only in .private/ on the maintainer machine — never in CI." >&2
  exit 1
fi

# The published public key must be the same key we sign with.
if [ -f "RELEASE-SIGNING-KEY.asc" ]; then
  pub_fpr="$(gpg --show-keys --with-colons RELEASE-SIGNING-KEY.asc | awk -F: '$1=="fpr"{print $10; exit}')"
  if [ "$pub_fpr" != "$FINGERPRINT" ]; then
    echo "RELEASE-SIGNING-KEY.asc fingerprint $pub_fpr != expected $FINGERPRINT" >&2
    exit 1
  fi
fi

mkdir -p "$DIR"
echo "Downloading $TAG assets into $DIR ..."
gh release download "$TAG" --dir "$DIR" --clobber \
  --pattern '*.exe' --pattern '*.dmg' \
  --pattern 'SHA256SUMS' --pattern 'RELEASE-SIGNING-KEY.asc'

cd "$DIR"
shopt -s nullglob
installers=( *.exe *.dmg )
if [ "${#installers[@]}" -ne 3 ]; then
  echo "Expected 3 installers (NSIS + 2 DMGs), found ${#installers[@]}: ${installers[*]:-none}" >&2
  exit 1
fi
test -f SHA256SUMS || { echo "SHA256SUMS missing from release $TAG" >&2; exit 1; }

echo "Verifying checksums before signing ..."
sha256sum -c SHA256SUMS

# Detached armored signatures: one per installer + SHA256SUMS.asc.
# Signing SHA256SUMS binds the whole hash list; per-file .asc files
# let a user verify a single download without the list.
sigs=()
for f in "${installers[@]}" SHA256SUMS; do
  gpg --batch --yes --armor --detach-sign \
    --local-user "$FINGERPRINT" --output "${f}.asc" "$f"
  gpg --verify "${f}.asc" "$f"
  sigs+=( "${f}.asc" )
done

echo "Uploading signatures to release $TAG ..."
gh release upload "$TAG" "${sigs[@]}" --clobber

echo
echo "Signed $TAG with ed25519/${KEY_ID}. VirusTotal guidance:"
echo "Search each hash below; if VirusTotal has no report yet, upload"
echo "the installer there once, then add the report links to the"
echo "release notes. A hash search never uploads anything by itself."
while read -r hash file; do
  echo "  $file"
  echo "    sha256: $hash"
  echo "    https://www.virustotal.com/gui/file/$hash"
done < SHA256SUMS
echo
echo "Done. The release now carries installers + SHA256SUMS +"
echo "RELEASE-SIGNING-KEY.asc + detached .asc signatures."
