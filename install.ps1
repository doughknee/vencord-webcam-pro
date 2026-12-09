param(
    [string]$VencordDir = "$HOME\Vencord",
    [ValidateSet("stable", "ptb", "canary")]
    [string]$Branch = "stable",
    [string]$RepoUrl = "https://github.com/doughknee/vencord-webcam-pro.git",
    [switch]$NoInject
)

$ErrorActionPreference = "Stop"

function Require-Command {
    param([string]$Name, [string]$Hint)
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        Write-Error "$Name is not installed or not on PATH. $Hint"
        exit 1
    }
}

Write-Host "=== WebcamPro for Vencord (Install / Update) ==="
Require-Command "git" "Install Git from https://git-scm.com/downloads"
Require-Command "node" "Install Node.js 22+ from https://nodejs.org"

$nodeMajor = [int]((node -v).TrimStart("v").Split(".")[0])
if ($nodeMajor -lt 22) {
    Write-Error "Node.js 22+ is required by Vencord (found $(node -v)). Update from https://nodejs.org"
    exit 1
}

if (-not (Get-Command "pnpm" -ErrorAction SilentlyContinue)) {
    Write-Host "[+] Installing pnpm..."
    npm install -g pnpm
    if ($LASTEXITCODE -ne 0) { throw "Failed to install pnpm" }
}

if (-not (Test-Path (Join-Path $VencordDir ".git"))) {
    Write-Host "[1/5] Cloning Vencord into $VencordDir..."
    git clone --depth 1 https://github.com/Vendicated/Vencord.git $VencordDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to clone Vencord" }
} else {
    Write-Host "[1/5] Updating existing Vencord in $VencordDir..."
    Push-Location $VencordDir
    try {
        git pull --ff-only
        if ($LASTEXITCODE -ne 0) { throw "git pull failed in $VencordDir" }
    } finally {
        Pop-Location
    }
}

$pluginDir = Join-Path $VencordDir "src\userplugins\webcamPro"
$userPluginsRoot = Join-Path $VencordDir "src\userplugins"
if (-not (Test-Path $userPluginsRoot)) {
    New-Item -ItemType Directory -Path $userPluginsRoot -Force | Out-Null
}

if (-not (Test-Path (Join-Path $pluginDir ".git"))) {
    if (Test-Path $pluginDir) {
        Remove-Item -Path $pluginDir -Recurse -Force
    }
    Write-Host "[2/5] Installing WebcamPro plugin..."
    git clone --depth 1 $RepoUrl $pluginDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to clone WebcamPro from $RepoUrl" }
} else {
    Write-Host "[2/5] Updating WebcamPro plugin..."
    Push-Location $pluginDir
    try {
        git pull --ff-only
        if ($LASTEXITCODE -ne 0) { throw "git pull failed in $pluginDir" }
    } finally {
        Pop-Location
    }
}

Push-Location $VencordDir
try {
    Write-Host "[3/5] Installing Vencord dependencies..."
    pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }

    Write-Host "[4/5] Building Vencord with WebcamPro..."
    pnpm build
    if ($LASTEXITCODE -ne 0) { throw "pnpm build failed" }

    if (-not $NoInject) {
        Write-Host "[5/5] Injecting into Discord ($Branch)..."
        node scripts/runInstaller.mjs -- -install -branch $Branch
        if ($LASTEXITCODE -ne 0) { throw "Vencord injection failed" }
    } else {
        Write-Host "[5/5] Skipping injection (-NoInject)."
    }
} finally {
    Pop-Location
}

# Pre-enable WebcamPro in Vencord settings.json without touching other settings
$settingsFile = Join-Path $env:APPDATA "Vencord\settings\settings.json"
if (Test-Path $settingsFile) {
    try {
        $nodeEnableScript = @"
const fs = require('fs');
const p = process.argv[1];
const data = JSON.parse(fs.readFileSync(p, 'utf8'));
data.plugins = data.plugins || {};
const wp = data.plugins.WebcamPro || {};
wp.enabled = true;
if (wp.forceQuality === undefined) wp.forceQuality = true;
if (wp.resolution === undefined) wp.resolution = '1920x1080';
if (wp.fps === undefined) wp.fps = 30;
if (wp.minBitrateKbps === undefined) wp.minBitrateKbps = 2500;
if (wp.maxBitrateKbps === undefined) wp.maxBitrateKbps = 6000;
if (wp.preventDegradation === undefined) wp.preventDegradation = true;
if (wp.flipHorizontal === undefined) wp.flipHorizontal = true;
if (wp.flipVertical === undefined) wp.flipVertical = false;
data.plugins.WebcamPro = wp;
fs.writeFileSync(p, JSON.stringify(data, null, 4));
"@
        node -e $nodeEnableScript $settingsFile
        Write-Host "[+] Pre-enabled WebcamPro in $settingsFile"
    } catch {
        Write-Warning "Could not auto-enable WebcamPro in settings.json; enable it manually in Settings -> Vencord -> Plugins."
    }
}

Write-Host ""
Write-Host "Done! WebcamPro is installed."
Write-Host "1. Press Ctrl+R in Discord to reload if needed."
Write-Host "2. Open Settings -> Vencord -> Plugins -> WebcamPro to customize sliders & preview flip."
Write-Host "3. Recommended: Settings -> Voice & Video -> turn OFF 'Enable Quality of Service High Packet Priority'."
Write-Host "To update later, just run this same command again."
