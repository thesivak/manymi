#!/usr/bin/env bash
# Regenerates every favicon / app icon / social image from the SVG masters in design/brand.
# Requires: rsvg-convert (librsvg), magick (ImageMagick 7), and a headless Chromium for the
# Open Graph image (set CHROME=/path/to/chrome, otherwise the Playwright headless shell is used).
#
#   bash scripts/generate-brand-icons.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/design/brand"
APP="$ROOT/src/app"
PUB="$ROOT/public/icons"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$PUB"

png() { rsvg-convert -w "$2" -h "$2" "$SRC/$1" -o "$3"; }

# Browser tab: adaptive SVG (light/dark) + legacy multi-size ICO.
cp "$SRC/favicon.svg" "$APP/icon.svg"
for s in 16 32 48; do png favicon-tile.svg "$s" "$TMP/fav-$s.png"; done
magick "$TMP/fav-16.png" "$TMP/fav-32.png" "$TMP/fav-48.png" "$APP/favicon.ico"

# iOS home screen (opaque, iOS rounds the corners itself).
png app-icon.svg 180 "$APP/apple-icon.png"

# Android / PWA manifest icons.
png app-icon-rounded.svg 192 "$PUB/icon-192.png"
png app-icon-rounded.svg 512 "$PUB/icon-512.png"
png app-icon-maskable.svg 192 "$PUB/maskable-192.png"
png app-icon-maskable.svg 512 "$PUB/maskable-512.png"

# Open Graph / Twitter card (needs real Archivo/Inter, so it goes through Chromium).
CHROME="${CHROME:-$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell 2>/dev/null | tail -1)}"
if [[ -x "${CHROME:-}" ]]; then
  "$CHROME" --headless --disable-gpu --hide-scrollbars --allow-file-access-from-files \
    --force-device-scale-factor=1 --window-size=1200,630 --virtual-time-budget=3000 \
    --screenshot="$APP/opengraph-image.png" "file://$SRC/og.html" >/dev/null 2>&1
  magick "$APP/opengraph-image.png" -strip "$APP/opengraph-image.png"
else
  echo "warn: no headless Chromium found; skipped opengraph-image.png (set CHROME=...)" >&2
fi

echo "Brand icons regenerated."
