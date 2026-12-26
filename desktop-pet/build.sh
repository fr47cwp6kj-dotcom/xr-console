#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
APP_NAME="AI管家宠物.app"
BIN_NAME="AIPetButler"

rm -rf "$APP_NAME"
mkdir -p "$APP_NAME/Contents/MacOS" "$APP_NAME/Contents/Resources"

cat > "$APP_NAME/Contents/Info.plist" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>AI管家宠物</string>
  <key>CFBundleDisplayName</key>
  <string>AI管家宠物</string>
  <key>CFBundleIdentifier</key>
  <string>local.xrconsole.pet</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleExecutable</key>
  <string>AIPetButler</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

swiftc -O -framework Cocoa -framework WebKit PetApp.swift -o "$APP_NAME/Contents/MacOS/$BIN_NAME"
echo "Built $APP_NAME successfully."
