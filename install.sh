#!/usr/bin/env bash
set -euo pipefail

VENCORD_DIR="${VENCORD_DIR:-$HOME/Vencord}"
BRANCH="${DISCORD_BRANCH:-stable}"
REPO_URL="${WEBCAMPRO_REPO_URL:-https://github.com/doughknee/vencord-webcam-pro.git}"

case "$BRANCH" in
    stable|ptb|canary) ;;
    *)
        echo "Error: DISCORD_BRANCH must be one of: stable, ptb, canary (got '$BRANCH')" >&2
        exit 1
        ;;
esac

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

NEED_PNPM=0
if ! command -v pnpm >/dev/null 2>&1; then
    NEED_PNPM=1
else
    PNPM_MAJOR="$(pnpm -v | cut -d. -f1)"
    if [ "${PNPM_MAJOR:-0}" -lt 10 ]; then
        NEED_PNPM=1
    fi
fi

if [ "$NEED_PNPM" -eq 1 ]; then
    echo "[+] Installing pnpm..."
    if command -v corepack >/dev/null 2>&1; then
        corepack enable pnpm || npm install -g pnpm@latest
    else
        npm install -g pnpm@latest
    fi
fi

if [ ! -e "$VENCORD_DIR/.git" ]; then
    if [ -d "$VENCORD_DIR" ] && [ -n "$(ls -A "$VENCORD_DIR" 2>/dev/null || true)" ]; then
        echo "Error: $VENCORD_DIR exists and is not a git repository." >&2
        exit 1
    fi
    echo "[1/6] Cloning Vencord into $VENCORD_DIR..."
    git clone --filter=blob:none https://github.com/Vendicated/Vencord.git "$VENCORD_DIR"
else
    echo "[1/6] Updating existing Vencord in $VENCORD_DIR..."
    git -C "$VENCORD_DIR" pull --ff-only
fi

PLUGIN_DIR="$VENCORD_DIR/src/userplugins/webcamPro"
mkdir -p "$VENCORD_DIR/src/userplugins"

if [ ! -e "$PLUGIN_DIR/.git" ]; then
    if [ -e "$PLUGIN_DIR" ]; then
        BACKUP_DIR="${PLUGIN_DIR}.bak-$(date +%s)"
        echo "[!] Backing up existing non-git $PLUGIN_DIR to $BACKUP_DIR..."
        mv "$PLUGIN_DIR" "$BACKUP_DIR"
    fi
    echo "[2/6] Cloning WebcamPro plugin..."
    git clone "$REPO_URL" "$PLUGIN_DIR"
else
    echo "[2/6] Updating WebcamPro plugin..."
    if [ -n "$(git -C "$PLUGIN_DIR" status --porcelain)" ]; then
        echo "Error: Local uncommitted changes found in $PLUGIN_DIR. Commit or stash them first." >&2
        exit 1
    fi
    git -C "$PLUGIN_DIR" fetch origin main
    git -C "$PLUGIN_DIR" merge --ff-only FETCH_HEAD
fi

cd "$VENCORD_DIR"
echo "[3/6] Installing Vencord dependencies..."
pnpm install --frozen-lockfile

echo "[4/6] Building Vencord with WebcamPro..."
if [ -f "./scripts/suppressExperimentalWarnings.js" ]; then
    node --require=./scripts/suppressExperimentalWarnings.js scripts/build/build.mjs
else
    node scripts/build/build.mjs
fi

echo "[5/6] Configuring Vencord settings..."
UNAME_S="$(uname -s)"
if [ -n "${VENCORD_USER_DATA_DIR:-}" ]; then
    SETTINGS_DIR="$VENCORD_USER_DATA_DIR/settings"
elif [ "$UNAME_S" = "Darwin" ]; then
    SETTINGS_DIR="$HOME/Library/Application Support/Vencord/settings"
    pkill -x "Discord" 2>/dev/null || true
elif [[ "$UNAME_S" == MINGW* || "$UNAME_S" == MSYS* || "$UNAME_S" == CYGWIN* ]]; then
    echo "Error: On Windows, please run install.ps1 from PowerShell instead." >&2
    exit 1
else
    SETTINGS_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/Vencord/settings"
    pkill -x "Discord" 2>/dev/null || pkill -x "discord" 2>/dev/null || true
fi

if [ "${AUTO_UPDATE:-0}" = "1" ]; then
    node "$PLUGIN_DIR/configure.mjs" "$SETTINGS_DIR/settings.json" "$SETTINGS_DIR/quickCss.css" --auto-update
else
    node "$PLUGIN_DIR/configure.mjs" "$SETTINGS_DIR/settings.json" "$SETTINGS_DIR/quickCss.css"
fi

echo "[6/6] Injecting into Discord ($BRANCH)..."
node scripts/runInstaller.mjs -- --version >/dev/null
if [ "$UNAME_S" = "Darwin" ]; then
    INSTALLER_BIN="$VENCORD_DIR/dist/Installer/VencordInstallerCli-darwin"
else
    INSTALLER_BIN="$VENCORD_DIR/dist/Installer/VencordInstallerCli-linux"
fi

if [ ! -x "$INSTALLER_BIN" ]; then
    echo "Error: Expected installer binary at $INSTALLER_BIN" >&2
    exit 1
fi

VENCORD_USER_DATA_DIR="$VENCORD_DIR" VENCORD_DEV_INSTALL=1 "$INSTALLER_BIN" -install -branch "$BRANCH"

echo ""
echo "Done! WebcamPro is built, enabled, and injected into Discord ($BRANCH)."
echo "1. Reopen Discord and check Settings -> Vencord -> Plugins -> WebcamPro."
echo "2. Recommended: Settings -> Voice & Video -> turn OFF 'Enable Quality of Service High Packet Priority'."
