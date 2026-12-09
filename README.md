# WebcamPro (Vencord Userplugin)

Forces maximum webcam quality in Discord so your camera stops randomly dropping to blurry low-bitrate video mid-call, and adds local-only horizontal/vertical webcam preview flip toggles.

## Features

- **Force Max Webcam Quality:** Overrides Discord's `VideoQualityManager` (webcam only — never affects Go Live screen shares) to lock capture/encode resolution (`720p` / `1080p` / `1440p` / `4K`), frame rate (`30` / `60 FPS`), minimum bitrate floor (default `2500 kbps` instead of Discord's `150 kbps`), and max/target bitrate (default `6000 kbps`).
- **No Idle FPS Drops:** Stops Discord from cutting your webcam framerate after 15 seconds of silence or while muted.
- **Prevent Resolution Downscaling:** Uses Discord's native no-degradation WebRTC encoder preference.
- **Flip Own Preview (Local-Only):** Independently toggle horizontal (un-mirror) and vertical flip for your own camera preview without changing what anyone else sees.
- **Live Updates:** Changing sliders or toggles in **Settings -> Vencord -> Plugins -> WebcamPro** applies mid-call immediately.
- **Auto-Updates on Discord Launch:** Whenever Discord opens, WebcamPro silently checks GitHub in the background (zero console popups), pulls any new update, rebuilds in <1s, and reloads cleanly if you're not in a voice call. Can be toggled off in plugin settings.

## Install or Update

Requires `git` and `Node.js 22+` (`pnpm` is installed automatically if missing). Running the same command later pulls the latest Vencord + latest WebcamPro, rebuilds, and reinjects.

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/doughknee/vencord-webcam-pro/main/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/doughknee/vencord-webcam-pro/main/install.sh | bash
```

### Via Claude Code (or any coding agent)

Paste this prompt:

> Clone/install `https://github.com/doughknee/vencord-webcam-pro` into my Vencord by running its `install.ps1` (Windows) or `install.sh` (macOS/Linux), then confirm `WebcamPro` is enabled in Vencord settings.

## Recommended Discord Setting

In Discord **Settings -> Voice & Video -> Quality of Service**, turn **OFF** *Enable Quality of Service High Packet Priority* — Windows/routers frequently mishandle QoS tags and trigger WebRTC bitrate drops.
