#!/bin/bash
# Builds "Lizard Studio.app" (universal: Apple silicon and Intel) into mac/dist and zips it.
#
#   bash mac/scripts/bundle.sh [version]
#
# Needs Xcode (or its command line tools) on macOS 14 or later. The app is signed ad hoc:
# macOS asks once to open it (right-click → Open), and the privacy permissions you grant are
# tied to this build. A Developer ID signature and notarization would remove both.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=${1:-0.1.0}
APP="dist/Lizard Studio.app"
BUILD=$(git rev-list --count HEAD 2>/dev/null || echo 1)

swift build -c release --arch arm64 --arch x86_64 --product LizardStudio
BIN=$(swift build -c release --arch arm64 --arch x86_64 --product LizardStudio --show-bin-path)/LizardStudio

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/LizardStudio"

# The icon: every size iconutil wants, from the 1024 px master.
SET=$(mktemp -d)/AppIcon.iconset
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  sips -z $s $s Resources/AppIcon.png --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) Resources/AppIcon.png --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>build.lizard.studio.mac</string>
  <key>CFBundleName</key><string>Lizard Studio</string>
  <key>CFBundleDisplayName</key><string>Lizard Studio</string>
  <key>CFBundleExecutable</key><string>LizardStudio</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${BUILD}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>© Dragon Labs LLC</string>
  <key>NSAppleEventsUsageDescription</key><string>Claude drives Chrome and other apps on this Mac through AppleScript when you allow it.</string>
  <key>NSDesktopFolderUsageDescription</key><string>Claude reads and writes files on your Desktop when you allow it.</string>
  <key>NSDocumentsFolderUsageDescription</key><string>Claude reads and writes files in Documents when you allow it.</string>
  <key>NSDownloadsFolderUsageDescription</key><string>Claude reads and writes files in Downloads when you allow it.</string>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$APP"
codesign --verify --verbose "$APP"

(cd dist && rm -f "Lizard-Studio-mac.zip" && ditto -c -k --keepParent "Lizard Studio.app" "Lizard-Studio-mac.zip")
echo "Built $APP ($VERSION, build $BUILD)"
