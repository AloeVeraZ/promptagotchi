#!/bin/bash
# Builds Promptagotchi.app (Rust core via Tauri) and a drag-to-Applications disk image:
#   dist/Promptagotchi-<version>-macOS-<arch>.dmg
# plus what the in-app Update button needs. scripts/release.sh puts these on the repo's
# `updates` branch (not on the release, which only carries the .dmg):
#   dist/Promptagotchi-<version>-macOS-<arch>.app.tar.gz      the app, for updating in place
#   dist/Promptagotchi-<version>-macOS-<arch>.app.tar.gz.sig  its signature (also inside latest.json)
#   dist/latest.json                                          tells installed apps what's new
#
# Updates are signed with the private key in ~/.tauri/promptagotchi.key (or
# TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_PATH). Keep it safe and never commit it:
# installed apps only accept updates signed with it.
#
#   npm run dist:mac                 # for this Mac (arm64 or x64)
#   ARCH=x64 npm run dist:mac        # for Intel Macs
#
# Needs Rust, Node (for the Tauri CLI) and Xcode's command line tools (swiftc, iconutil, hdiutil).
# The app is ad-hoc signed, not
# notarized, so the disk image explains how to open it the first time.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
version=$(node -p "require('./package.json').version")
arch="${ARCH:-$(uname -m | sed 's/x86_64/x64/')}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo="AloeVeraZ/promptagotchi"

key_path="${TAURI_SIGNING_PRIVATE_KEY_PATH:-$HOME/.tauri/promptagotchi.key}"
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  [ -f "$key_path" ] || { echo "No update signing key at $key_path (set TAURI_SIGNING_PRIVATE_KEY_PATH)."; exit 1; }
  export TAURI_SIGNING_PRIVATE_KEY="$(cat "$key_path")"
fi
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

echo "› Icon"
xcrun swiftc -O -o "$work/MakeIcon" build/mac/MakeIcon.swift 2>/dev/null
"$work/MakeIcon" pets/pip/pet.json "$work/AppIcon.iconset"
iconutil -c icns "$work/AppIcon.iconset" -o build/mac/AppIcon.icns

echo "› App ($arch, Rust + Tauri)"
cp build/mac/AppIcon.icns src-tauri/icons/icon.icns
case "$arch" in arm64) target=aarch64-apple-darwin ;; x64) target=x86_64-apple-darwin ;; *) target=$arch ;; esac
if [ "$target" = "$(rustc -vV | sed -n 's/^host: //p')" ]; then
  npx tauri build --bundles app 2>&1 | grep -E "Finished|Bundling|error" || true
  app="$here/src-tauri/target/release/bundle/macos/Promptagotchi.app"
else
  npx tauri build --bundles app --target "$target" 2>&1 | grep -E "Finished|Bundling|error" || true
  app="$here/src-tauri/target/$target/release/bundle/macos/Promptagotchi.app"
fi
[ -d "$app" ] || { echo "build failed: no $app"; exit 1; }
codesign --force --deep -s - "$app" 2>/dev/null

echo "› Update bundle"
mkdir -p dist
base="Promptagotchi-$version-macOS-$arch"
tarball="$here/dist/$base.app.tar.gz"
# Packed after codesign, so it's the very same app that's in the disk image.
rm -f "$tarball" "$tarball.sig"
COPYFILE_DISABLE=1 tar -czf "$tarball" -C "$(dirname "$app")" Promptagotchi.app
npx tauri signer sign "$tarball" >/dev/null
[ -s "$tarball.sig" ] || { echo "signing the update bundle failed"; exit 1; }
case "$arch" in arm64) platform=darwin-aarch64 ;; x64) platform=darwin-x86_64 ;; *) platform="darwin-$arch" ;; esac
VERSION="$version" PLATFORM="$platform" SIG="$(cat "$tarball.sig")" \
URL="https://raw.githubusercontent.com/$repo/updates/$base.app.tar.gz" \
node -e '
  const fs = require("fs");
  const out = "dist/latest.json";
  let doc = {};
  try { doc = JSON.parse(fs.readFileSync(out, "utf8")); } catch {}
  if (doc.version !== process.env.VERSION) doc = { platforms: {} };
  doc.version = process.env.VERSION;
  doc.notes = `Promptagotchi ${process.env.VERSION}`;
  doc.pub_date = new Date().toISOString();
  doc.platforms = Object.assign(doc.platforms || {}, { [process.env.PLATFORM]: { signature: process.env.SIG, url: process.env.URL } });
  fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
'

echo "› Disk image"
dmg="$here/dist/Promptagotchi-$version-macOS-$arch.dmg"
stage="$work/stage"
vol="Promptagotchi"
mkdir -p "$stage"
cp -R "$app" "$stage/"
ln -s /Applications "$stage/Applications"
xcrun swiftc -O -o "$work/MakeDMGArt" build/mac/MakeDMGArt.swift 2>/dev/null
"$work/MakeDMGArt" "$stage"
tiffutil -cathidpicheck "$stage/.background/background.png" "$stage/.background/background@2x.png" -out "$stage/.background/background.tiff" 2>/dev/null
rm "$stage/.background/"*.png
rw="$work/rw.dmg"
# Room to spare: the Finder needs some to save the window's layout (it's compressed away after).
size=$(( $(du -sm "$stage" | cut -f1) + 40 ))
hdiutil create -quiet -volname "$vol" -srcfolder "$stage" -fs HFS+ -format UDRW -size ${size}m -ov "$rw"
[[ -d "/Volumes/$vol" ]] && hdiutil detach -quiet "/Volumes/$vol" -force
hdiutil attach -quiet -readwrite -noverify -noautoopen "$rw"
# The Finder lays the window out, so a Finder window flashes open for a moment while it does.
osascript <<APPLESCRIPT || echo "  (couldn't arrange the window: Finder automation wasn't allowed. The disk image still works.)"
tell application "Finder"
    tell disk "$vol"
        open
        set current view of container window to icon view
        set toolbar visible of container window to false
        set statusbar visible of container window to false
        set bounds of container window to {200, 120, 860, 648}
        set opts to icon view options of container window
        set arrangement of opts to not arranged
        set icon size of opts to 112
        set text size of opts to 13
        set background picture of opts to file ".background:background.tiff"
        set position of item "Promptagotchi.app" of container window to {170, 150}
        set position of item "Applications" of container window to {490, 150}
        set position of item "Open Security Settings" of container window to {545, 390}
        close
        open
        update without registering applications
        delay 1
        close
    end tell
end tell
APPLESCRIPT
# Pip as the disk's own icon (after the Finder is done: it clears it otherwise).
cp build/mac/AppIcon.icns "/Volumes/$vol/.VolumeIcon.icns"
SetFile -a C "/Volumes/$vol"
sync
hdiutil detach -quiet "/Volumes/$vol"
rm -f "$dmg"
hdiutil convert -quiet "$rw" -format UDZO -imagekey zlib-level=9 -o "$dmg"
echo "✓ Built $dmg ($(du -h "$dmg" | cut -f1))"
echo "✓ Update bundle $tarball (+ .sig) and dist/latest.json"
