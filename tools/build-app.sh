#!/bin/bash
# Build "Clawd Scribe.app" (the launcher macOS ties the recording permissions
# to) from app/, and sign it.
#
#   tools/build-app.sh --project /path/to/checkout/on/the/scribe/mac \
#                      --sign "Developer ID Application: Name (TEAMID)" [--out DIR]
#
# --project is baked into the launcher BEFORE signing, so it must be the path
#   of the checkout on the Mac that will RUN the scribe, even when you build
#   and sign on another machine. Default: this checkout.
# --sign    a codesigning identity (list: security find-identity -v -p codesigning).
#           Default "-" = ad-hoc.
# Output: DIR/Clawd Scribe.app and DIR/Clawd-Scribe.zip. Move the ZIP between
# machines (never the bare folder): the launcher is a script, so its signature
# lives in extended attributes, and the zip is made to keep them.
#
# Install on the scribe Mac:
#   ditto -x -k Clawd-Scribe.zip /Applications     (replace the old app)
#   then System Settings > Privacy & Security > Screen & System Audio
#   Recording: remove the old Clawd Scribe entry, add/enable the new one.
set -e
HERE="$(cd "$(dirname "$0")/.." && pwd -P)"
PROJECT="$HERE"; SIGN="-"; OUT="$HERE/build"
while [ $# -gt 0 ]; do
  case "$1" in
    --project) PROJECT="$2"; shift 2 ;;
    --sign) SIGN="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
APP="$OUT/Clawd Scribe.app"
rm -rf "$APP" "$OUT/Clawd-Scribe.zip"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$HERE/app/Info.plist" "$APP/Contents/Info.plist"
cp "$HERE/app/scribe.icns" "$APP/Contents/Resources/scribe.icns"
sed "s|__PROJECT__|$PROJECT|" "$HERE/app/launcher.sh" > "$APP/Contents/MacOS/Clawd Scribe"
chmod +x "$APP/Contents/MacOS/Clawd Scribe"
codesign --force --sign "$SIGN" --identifier com.clawd.scribe.launcher "$APP"
codesign --verify --strict "$APP"
ditto -c -k --keepParent --sequesterRsrc "$APP" "$OUT/Clawd-Scribe.zip"
codesign -dv "$APP" 2>&1 | grep -e Identifier -e Authority -e Signature -e TeamIdentifier
echo "built: $OUT/Clawd-Scribe.zip  (launcher points at $PROJECT)"
