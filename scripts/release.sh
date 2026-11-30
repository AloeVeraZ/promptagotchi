#!/bin/bash
# Builds and publishes a GitHub release that installed apps can update to.
#
#   npm run release                       # notes from release-notes.md if it exists
#   NOTES=path/to/notes.md npm run release
#
# Bump the version first (package.json, package-lock.json, src-tauri/tauri.conf.json,
# src-tauri/Cargo.toml, src-tauri/Cargo.lock), commit, and push main. The release is published
# as "Latest": installed apps look at releases/latest/download/latest.json, so drafts and
# pre-releases are never offered as updates.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
version=$(node -p "require('./package.json').version")
arch="${ARCH:-$(uname -m | sed 's/x86_64/x64/')}"
tag="v$version"
base="dist/Promptagotchi-$version-macOS-$arch"

for f in src-tauri/tauri.conf.json src-tauri/Cargo.toml; do
  grep -q "\"$version\"\|version = \"$version\"" "$f" || { echo "$f isn't at $version yet."; exit 1; }
done
[ -z "$(git status --porcelain)" ] || { echo "Commit your changes first."; exit 1; }
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "Push main first (HEAD isn't origin/main)."; exit 1; }
gh release view "$tag" >/dev/null 2>&1 && { echo "$tag is already released."; exit 1; }

bash scripts/build-mac.sh
dmg="$base.dmg"
sha=$(shasum -a 256 "$dmg" | cut -d' ' -f1)

notes_file="${NOTES:-release-notes.md}"
notes="$( [ -f "$notes_file" ] && cat "$notes_file" || echo "Promptagotchi $version" )"
notes="$notes

Already have Promptagotchi 0.3.0 or later? Click **Update** in the top right of the app window.

SHA-256 of the disk image: \`$sha\`"

gh release create "$tag" "$dmg" "$base.app.tar.gz" "$base.app.tar.gz.sig" dist/latest.json \
  --target main --title "Promptagotchi $version" --notes "$notes" --latest
echo "✓ Released $tag"
curl -fsSL "https://github.com/AloeVeraZ/promptagotchi/releases/latest/download/latest.json" | head -5
