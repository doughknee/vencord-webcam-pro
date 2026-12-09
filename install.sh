#!/usr/bin/env bash
set -euo pipefail

VENCORD_DIR="${VENCORD_DIR:-$HOME/Vencord}"
BRANCH="${DISCORD_BRANCH:-stable}"
REPO_URL="${WEBCAMPRO_REPO_URL:-https://github.com/doughknee/vencord-webcam-pro.git}"

echo "=== WebcamPro for Vencord (Install / Update) ==="

for cmd in git node; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "Error: $cmd is required. Please install it first." >&2
        exit 1
    fi
done

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
    echo "Error: Node.js 22+ is required by Vencord (found $(node -v))." >&2
    exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
    echo "[+] Installing pnpm..."
    npm install -g pnpm
fi

if [ ! -d "$VENCORD_DIR/.git" ]; then
    echo "[1/5] Cloning Vencord into $VENCORD_DIR..."
    git clone --depth 1 https://github.com/Vendicated/Vencord.git "$VENCORD_DIR"
else
    echo "[1/5] Updating existing Vencord in $VENCORD_DIR..."
    git -C "$VENCORD_DIR" pull --ff-only
fi

PLUGIN_DIR="$VENCORD_DIR/src/userplugins/webcamPro"
mkdir -p "$VENCORD_DIR/src/userplugins"

if [ ! -d "$PLUGIN_DIR/.git" ]; then
    rm -rf "$PLUGIN_DIR"
    echo "[2/5] Installing WebcamPro plugin..."
    git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
else
    echo "[2/5] Updating WebcamPro plugin..."
    git -C "$PLUGIN_DIR" pull --ff-only
fi

cd "$VENCORD_DIR"
echo "[3/5] Installing Vencord dependencies..."
pnpm install --frozen-lockfile

echo "[4/5] Building Vencord with WebcamPro..."
pnpm build

echo "[5/5] Injecting into Discord ($BRANCH)..."
node scripts/runInstaller.mjs -- -install -branch "$BRANCH"

if [ "$(uname)" = "Darwin" ]; then
    SETTINGS_FILE="$HOME/Library/Application Support/Vencord/settings/settings.json"
else
    SETTINGS_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/Vencord/settings/settings.json"
fi

if [ -f "$SETTINGS_FILE" ]; then
    node -e '
const fs = require("fs");
const p = process.argv[1];
const data = JSON.parse(fs.readFileSync(p, "utf8"));
data.plugins = data.plugins || {};
const wp = data.plugins.WebcamPro || {};
wp.enabled = true;
if (wp.forceQuality === undefined) wp.forceQuality = true;
if (wp.resolution === undefined) wp.resolution = "1920x1080";
if (wp.fps === undefined) wp.fps = 30;
if (wp.minBitrateKbps === undefined) wp.minBitrateKbps = 2500;
if (wp.maxBitrateKbps === undefined) wp.maxBitrateKbps = 6000;
if (wp.preventDegradation === undefined) wp.preventDegradation = true;
if (wp.flipHorizontal === undefined) wp.flipHorizontal = true;
if (wp.flipVertical === undefined) wp.flipVertical = false;
data.plugins.WebcamPro = wp;
fs.writeFileSync(p, JSON.stringify(data, null, 4));
' "$SETTINGS_FILE"
    echo "[+] Pre-enabled WebcamPro in $SETTINGS_FILE"
fi

echo ""
echo "Done! Reload Discord (Cmd+R / Ctrl+R) and check Settings -> Vencord -> Plugins -> WebcamPro."
echo "Recommended: Settings -> Voice & Video -> turn OFF 'Enable Quality of Service High Packet Priority'."
