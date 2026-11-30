#!/bin/bash
# Builds and publishes a GitHub release that installed apps can update to.
#
#   npm run release                       # notes from release-notes.md if it exists
#   NOTES=path/to/notes.md npm run release
#
# Bump the version first (package.json, package-lock.json, src-tauri/tauri.conf.json,
# src-tauri/Cargo.toml, src-tauri/Cargo.lock), commit, and push main.
#
# Two things get published:
#   1. The GitHub release, with just one download: the .dmg.
#   2. The repo's `updates` branch, replaced with this version's latest.json and signed
#      .app.tar.gz. Installed apps read raw.githubusercontent.com/<repo>/updates/latest.json, so
#      they're offered the update the moment this runs. The branch only ever holds the newest
#      version (it's force-pushed with a single commit), so it never bloats the repo.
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

gh release create "$tag" "$dmg" --target main --title "Promptagotchi $version" --notes "$notes" --latest
echo "✓ Released $tag (one download: $(basename "$dmg"))"

# The update files go out last, so an app is only told about a version once its release exists.
up=$(mktemp -d)
trap 'rm -rf "$up"' EXIT
cp dist/latest.json "$base.app.tar.gz" "$up/"
cat > "$up/README.md" <<README
# Promptagotchi updates

What the in-app **Update** button downloads: \`latest.json\` names the newest version, and the
\`.app.tar.gz\` is that version's app, signed with the release key. Written by
\`scripts/release.sh\`; don't edit by hand. To install Promptagotchi, use the
[latest release](https://github.com/AloeVeraZ/promptagotchi/releases/latest).
README
git -C "$up" init -q -b updates
git -C "$up" add -A
git -C "$up" -c user.name="$(git config user.name)" -c user.email="$(git config user.email)" commit -q -m "Update files for $version"
git -C "$up" push -q --force "$(git remote get-url origin)" updates:refs/heads/updates
echo "✓ Published the update files for $version to the updates branch"
sleep 5
curl -fsSL "https://raw.githubusercontent.com/AloeVeraZ/promptagotchi/updates/latest.json" | grep '"version"' || echo "(latest.json can take a few minutes to show up on raw.githubusercontent.com)"
