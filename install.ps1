param(
    [string]$VencordDir = "$HOME\Vencord",
    [ValidateSet("stable", "ptb", "canary")]
    [string]$Branch = "stable",
    [string]$RepoUrl = "https://github.com/doughknee/vencord-webcam-pro.git",
    [switch]$AutoUpdate,
    [switch]$NoInject
)

& {
    param($VencordDir, $Branch, $RepoUrl, $AutoUpdate, $NoInject)

    $ErrorActionPreference = "Stop"

    function Merge-SessionPath {
        param([string]$PrependDir = "")
        $existing = @()
        if ($env:Path) { $existing = $env:Path -split ";" | Where-Object { $_ } }

        $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
        $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
        $regParts = @()
        if ($machinePath) { $regParts += ($machinePath -split ";") }
        if ($userPath) { $regParts += ($userPath -split ";") }

        $known = @(
            "$env:ProgramFiles\Git\cmd",
            "$env:ProgramFiles\nodejs",
            "$env:APPDATA\npm"
        ) | Where-Object { Test-Path -LiteralPath $_ }

        $ordered = New-Object System.Collections.Generic.List[string]
        $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

        $candidates = @()
        if ($PrependDir -and (Test-Path -LiteralPath $PrependDir)) { $candidates += $PrependDir }
        $candidates += $existing
        $candidates += $regParts
        $candidates += $known

        foreach ($p in $candidates) {
            $trimmed = $p.Trim()
            if ($trimmed -and $seen.Add($trimmed)) {
                $ordered.Add($trimmed)
            }
        }
        $env:Path = ($ordered -join ";")
    }

    function Resolve-CmdTool {
        param([string]$Name)
        foreach ($candidate in @("$Name.cmd", "$Name.exe", $Name)) {
            $cmd = Get-Command $candidate -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($cmd -and $cmd.Source -and ($cmd.Source -notlike "*.ps1")) {
                return $cmd.Source
            }
        }
        return $null
    }

    function Get-NodeMajor {
        param([string]$NodeExe)
        if (-not $NodeExe) { return 0 }
        try {
            $ver = (& $NodeExe -v 2>$null | Select-Object -First 1)
            if ($ver -match '^v?(\d+)\.') { return [int]$Matches[1] }
        } catch {}
        return 0
    }

    function Get-PnpmMajor {
        param([string]$PnpmCmd)
        if (-not $PnpmCmd) { return 0 }
        try {
            $ver = (& $PnpmCmd -v 2>$null | Select-Object -First 1)
            if ($ver -match '^(\d+)\.') { return [int]$Matches[1] }
        } catch {}
        return 0
    }

    function Ensure-WingetPackage {
        param([string]$Id, [string]$DisplayName, [string]$ManualUrl, [string]$PrependDir = "", [switch]$Upgrade)
        $winget = Resolve-CmdTool "winget"
        if (-not $winget) {
            throw "$DisplayName is required and winget is unavailable. Install it from $ManualUrl, reopen PowerShell, and re-run."
        }
        $action = if ($Upgrade) { "upgrade" } else { "install" }
        Write-Host "[+] Running winget $action for $DisplayName..."
        & $winget $action --id $Id -e --source winget --accept-package-agreements --accept-source-agreements --silent
        $rc = $LASTEXITCODE
        # Benign winget exit codes: 0, already installed / no applicable update (-1978335189 / 0x8A150061, -1978335212 / 0x8A15004C, -1978335186 / 0x8A150064, -1978335215 / 0x8A15002B)
        $benign = @(0, -1978335189, -1978335212, -1978335186, -1978335215)
        if ($rc -notin $benign -and $Upgrade) {
            Write-Host "[+] Retrying winget install for $DisplayName..."
            & $winget install --id $Id -e --source winget --accept-package-agreements --accept-source-agreements --silent
            $rc = $LASTEXITCODE
        }
        if ($rc -notin $benign) {
            throw "Failed to install $DisplayName via winget (exit $rc). Install manually from $ManualUrl, reopen PowerShell, and re-run."
        }
        Merge-SessionPath -PrependDir $PrependDir
    }

    function Run-ExternalWithEnv {
        param([string]$FilePath, [string[]]$Arguments, [string]$WorkingDir, [hashtable]$ExtraEnv)
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $FilePath
        $psi.WorkingDirectory = $WorkingDir
        $psi.UseShellExecute = $false
        $quotedArgs = $Arguments | ForEach-Object {
            if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
        }
        $psi.Arguments = ($quotedArgs -join " ")
        foreach ($k in $ExtraEnv.Keys) {
            $psi.EnvironmentVariables[$k] = [string]$ExtraEnv[$k]
        }
        $proc = [System.Diagnostics.Process]::Start($psi)
        $proc.WaitForExit()
        return $proc.ExitCode
    }

    function Stop-DiscordBranch {
        param([string]$BranchName)
        $procMap = @{ stable = "Discord"; ptb = "DiscordPTB"; canary = "DiscordCanary" }
        $procName = $procMap[$BranchName]
        $procs = @(Get-Process -Name $procName -ErrorAction SilentlyContinue)
        if ($procs.Count -eq 0) { return $false }

        Write-Host "[+] Closing running $procName so settings and injection stay clean..."
        foreach ($p in $procs) {
            try { $null = $p.CloseMainWindow() } catch {}
        }
        $deadline = (Get-Date).AddSeconds(4)
        while ((Get-Date) -lt $deadline) {
            if (-not (Get-Process -Name $procName -ErrorAction SilentlyContinue)) { return $true }
            Start-Sleep -Milliseconds 250
        }
        Get-Process -Name $procName -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
        return $true
    }

    function Start-DiscordBranch {
        param([string]$BranchName)
        $folderMap = @{ stable = "Discord"; ptb = "DiscordPTB"; canary = "DiscordCanary" }
        $exeMap = @{ stable = "Discord.exe"; ptb = "DiscordPTB.exe"; canary = "DiscordCanary.exe" }
        $updateExe = Join-Path $env:LOCALAPPDATA "$($folderMap[$BranchName])\Update.exe"
        if (Test-Path -LiteralPath $updateExe) {
            Write-Host "[+] Relaunching $($folderMap[$BranchName])..."
            Start-Process -FilePath $updateExe -ArgumentList "--processStart", $exeMap[$BranchName]
            return $true
        }
        return $false
    }

    Write-Host "=== WebcamPro for Vencord (Install / Update) ==="
    Merge-SessionPath

    # 1. Ensure Git
    $gitExe = Resolve-CmdTool "git"
    if (-not $gitExe) {
        Ensure-WingetPackage -Id "Git.Git" -DisplayName "Git" -ManualUrl "https://git-scm.com/downloads" -PrependDir "$env:ProgramFiles\Git\cmd"
        $gitExe = Resolve-CmdTool "git"
        if (-not $gitExe) { throw "Git was installed but not found on PATH yet. Reopen PowerShell and re-run." }
    }

    # 2. Ensure Node.js 22+
    $nodeExe = Resolve-CmdTool "node"
    $nodeMajor = Get-NodeMajor $nodeExe
    if (-not $nodeExe -or $nodeMajor -lt 22) {
        Ensure-WingetPackage -Id "OpenJS.NodeJS.LTS" -DisplayName "Node.js LTS (22+)" -ManualUrl "https://nodejs.org" -PrependDir "$env:ProgramFiles\nodejs" -Upgrade:([bool]$nodeExe)
        $nodeExe = Resolve-CmdTool "node"
        $nodeMajor = Get-NodeMajor $nodeExe
        if (-not $nodeExe -or $nodeMajor -lt 22) {
            throw "Node.js 22+ is required by Vencord (found v$nodeMajor). Update from https://nodejs.org, reopen PowerShell, and re-run."
        }
    }

    # 3. Ensure pnpm >= 10 (always call .cmd/.exe, never .ps1)
    $pnpmCmd = Resolve-CmdTool "pnpm"
    $pnpmMajor = Get-PnpmMajor $pnpmCmd
    if (-not $pnpmCmd -or $pnpmMajor -lt 10) {
        $npmCmd = Resolve-CmdTool "npm"
        if (-not $npmCmd) { throw "npm was not found alongside Node.js. Reinstall Node.js from https://nodejs.org." }
        Write-Host "[+] Installing latest pnpm..."
        & $npmCmd install -g pnpm@latest
        if ($LASTEXITCODE -ne 0) { throw "Failed to install pnpm" }
        Merge-SessionPath -PrependDir "$env:APPDATA\npm"
        $pnpmCmd = Resolve-CmdTool "pnpm"
        $pnpmMajor = Get-PnpmMajor $pnpmCmd
        if (-not $pnpmCmd -or $pnpmMajor -lt 10) {
            throw "pnpm 10+ is required (found v$pnpmMajor). Reopen PowerShell and re-run."
        }
    }

    # 4. Clone or update Vencord (blobless clone keeps fast download + full history)
    if (-not (Test-Path -LiteralPath (Join-Path $VencordDir ".git"))) {
        if ((Test-Path -LiteralPath $VencordDir) -and (@(Get-ChildItem -LiteralPath $VencordDir -Force -ErrorAction SilentlyContinue).Count -gt 0)) {
            throw "$VencordDir already exists and is not a git repository. Pass -VencordDir to use a different path or clean it manually."
        }
        Write-Host "[1/6] Cloning Vencord into $VencordDir..."
        & $gitExe clone --filter=blob:none https://github.com/Vendicated/Vencord.git $VencordDir
        if ($LASTEXITCODE -ne 0) { throw "Failed to clone Vencord" }
    } else {
        Write-Host "[1/6] Updating existing Vencord in $VencordDir..."
        Push-Location -LiteralPath $VencordDir
        try {
            & $gitExe pull --ff-only
            if ($LASTEXITCODE -ne 0) { throw "git pull --ff-only failed in $VencordDir" }
        } finally {
            Pop-Location
        }
    }

    # 5. Clone or fast-forward WebcamPro userplugin (never delete or hard-reset local work)
    $userPluginsRoot = Join-Path $VencordDir "src\userplugins"
    $pluginDir = Join-Path $userPluginsRoot "webcamPro"
    if (-not (Test-Path -LiteralPath $userPluginsRoot)) {
        New-Item -ItemType Directory -Path $userPluginsRoot -Force | Out-Null
    }

    if (-not (Test-Path -LiteralPath (Join-Path $pluginDir ".git"))) {
        if (Test-Path -LiteralPath $pluginDir) {
            $backupDir = "$pluginDir.bak-$(Get-Date -Format 'yyyyMMddHHmmss')"
            Write-Host "[!] Backing up existing non-git $pluginDir to $backupDir..."
            Move-Item -LiteralPath $pluginDir -Destination $backupDir
        }
        Write-Host "[2/6] Cloning WebcamPro plugin..."
        & $gitExe clone $RepoUrl $pluginDir
        if ($LASTEXITCODE -ne 0) { throw "Failed to clone WebcamPro from $RepoUrl" }
    } else {
        Write-Host "[2/6] Updating WebcamPro plugin..."
        Push-Location -LiteralPath $pluginDir
        try {
            $dirty = & $gitExe status --porcelain
            if ($dirty) {
                throw "Local uncommitted changes found in $pluginDir. Commit or stash them before updating."
            }
            & $gitExe fetch origin main
            if ($LASTEXITCODE -ne 0) { throw "git fetch failed in $pluginDir" }
            & $gitExe merge --ff-only FETCH_HEAD
            if ($LASTEXITCODE -ne 0) {
                throw "Cannot fast-forward $pluginDir (local commits or diverged history). Resolve manually."
            }
        } finally {
            Pop-Location
        }
    }

    # 6. Install Vencord dependencies and build
    Push-Location -LiteralPath $VencordDir
    try {
        Write-Host "[3/6] Installing Vencord dependencies..."
        & $pnpmCmd install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }

        Write-Host "[4/6] Building Vencord with WebcamPro..."
        $suppressScript = Join-Path $VencordDir "scripts\suppressExperimentalWarnings.js"
        if (Test-Path -LiteralPath $suppressScript) {
            & $nodeExe --require=./scripts/suppressExperimentalWarnings.js scripts/build/build.mjs
        } else {
            & $nodeExe scripts/build/build.mjs
        }
        if ($LASTEXITCODE -ne 0) { throw "Vencord build failed" }
    } finally {
        Pop-Location
    }

    # 7. Stop Discord FIRST so settings.json cannot be overwritten and installer won't inherit VENCORD_USER_DATA_DIR
    $wasRunning = Stop-DiscordBranch -BranchName $Branch

    # 8. Pre-enable WebcamPro atomically via configure.mjs (zero PS 5.1 quoting issues)
    Write-Host "[5/6] Configuring Vencord settings..."
    $vencordDataDir = if ($env:VENCORD_USER_DATA_DIR) { $env:VENCORD_USER_DATA_DIR } else { Join-Path $env:APPDATA "Vencord" }
    $settingsFile = Join-Path $vencordDataDir "settings\settings.json"
    $quickCssFile = Join-Path $vencordDataDir "settings\quickCss.css"
    $configureScript = Join-Path $pluginDir "configure.mjs"
    $configureArgs = @($configureScript, $settingsFile, $quickCssFile)
    if ($AutoUpdate) { $configureArgs += "--auto-update" }
    & $nodeExe @configureArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to configure $settingsFile"
    }

    # 9. Download/verify VencordInstallerCli.exe and run it directly to capture real exit code
    $injected = $false
    if (-not $NoInject) {
        Write-Host "[6/6] Injecting local Vencord build into Discord ($Branch)..."
        Push-Location -LiteralPath $VencordDir
        try {
            # Ensure latest VencordInstallerCli.exe is present without swallowing install errors
            & $nodeExe scripts/runInstaller.mjs -- --version | Out-Null
            $installerExe = Join-Path $VencordDir "dist\Installer\VencordInstallerCli.exe"
            if (-not (Test-Path -LiteralPath $installerExe)) {
                throw "VencordInstallerCli.exe was not downloaded to $installerExe"
            }
            $rc = Run-ExternalWithEnv -FilePath $installerExe -Arguments @("-install", "-branch", $Branch) -WorkingDir $VencordDir -ExtraEnv @{
                VENCORD_USER_DATA_DIR = $VencordDir
                VENCORD_DEV_INSTALL   = "1"
            }
            if ($rc -ne 0) {
                throw "VencordInstallerCli.exe failed with exit code $rc"
            }
            $injected = $true
        } finally {
            Pop-Location
        }
    } else {
        Write-Host "[6/6] Skipping injection (-NoInject)."
    }

    # 10. Relaunch Discord from the clean original environment (without VENCORD_USER_DATA_DIR)
    $relaunched = $false
    if ($wasRunning -or $injected) {
        $relaunched = Start-DiscordBranch -BranchName $Branch
    }

    Write-Host ""
    if ($injected) {
        Write-Host "Done! WebcamPro is built, enabled in Vencord settings, and injected into Discord ($Branch)."
    } else {
        Write-Host "Done! WebcamPro is built and enabled in Vencord settings (injection skipped)."
    }
    if (-not $relaunched) {
        Write-Host "Launch Discord to start using WebcamPro."
    }
    Write-Host "1. Open Settings -> Vencord -> Plugins -> WebcamPro to adjust sliders & preview flip."
    Write-Host "2. Recommended: Settings -> Voice & Video -> turn OFF 'Enable Quality of Service High Packet Priority'."
} $VencordDir $Branch $RepoUrl $AutoUpdate $NoInject
