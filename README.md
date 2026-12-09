# WebcamPro (Vencord Userplugin)

Forces maximum webcam quality in Discord so your camera stops randomly dropping to blurry low-bitrate video mid-call, and adds local-only horizontal/vertical webcam preview flip toggles.

## Features

- **Force Max Webcam Quality:** Overrides Discord's `VideoQualityManager` (webcam only — never affects Go Live screen shares) to lock capture/encode resolution (`720p` / `1080p` / `1440p` / `4K`), frame rate (`30` / `60 FPS`), minimum bitrate floor (default `2500 kbps` instead of Discord's `150 kbps`), and max/target bitrate (default `6000 kbps`).
- **No Idle FPS Drops:** Stops Discord from cutting your webcam framerate after 15 seconds of silence or while muted.
- **Prevent Resolution Downscaling:** Uses Discord's native no-degradation WebRTC encoder preference.
- **Flip Own Preview (Local-Only):** Independently toggle horizontal (un-mirror) and vertical flip for your own camera preview without changing what anyone else sees.
- **Right-Click Quick Menu:** Right-click your own video tile (or open the Discord Camera button dropdown) to toggle Flip H/V, Force Quality, Live Stats Pill, Resolution, or FPS without opening Settings.
- **Pre-Call Camera Check Modal:** One-click camera preview button next to Mute/Deafen (and in the right-click menu) to inspect your live camera, swap devices, and adjust flip/resolution locally before turning on your cam in a call.
- **Live Stats Pill:** Subtle corner badge (`1080p · 30fps · 4.2 Mbps`) on your own preview showing live outbound encode stats and a green/amber health indicator.
- **OBS WebSocket v5 Integration (Opt-In):** Connect directly to OBS Studio (`Tools -> WebSocket Server Settings`, port `4455`) with zero extra dependencies to auto start/stop OBS Virtual Camera with your Discord cam, switch OBS scenes & toggle source filters from the right-click tile menu, and sync Discord Mute/Deafen to an OBS scene or camera filter.
- **Live Updates:** Changing sliders or toggles in **Settings -> Vencord -> Plugins -> WebcamPro** applies mid-call immediately.
- **Opt-In Auto-Updates & One-Click Update Check:** Off by default for security transparency. Enable **Auto-Update on Discord Launch** in plugin settings (or pass `-AutoUpdate` / `AUTO_UPDATE=1` on install) for silent background fast-forward updates on launch, or click **Check for Updates Now** anytime.

## Install or Update

On Windows 10/11, the installer automatically installs `Git`, `Node.js 22+`, and `pnpm` via `winget` if missing, builds Vencord with `WebcamPro`, enables it cleanly in `settings.json`, and injects it into Discord.

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/doughknee/vencord-webcam-pro/main/install.ps1 | iex
```

To opt into automatic background updates from install:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/doughknee/vencord-webcam-pro/main/install.ps1))) -AutoUpdate
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/doughknee/vencord-webcam-pro/main/install.sh | bash
```

*(Prefix with `AUTO_UPDATE=1` to opt into automatic updates on launch.)*

## Verify It's Working

1. Join a voice channel and turn on your webcam.
2. Click the green **Voice Connected** signal icon -> **Debug** -> **Outbound** to see your live resolution, FPS, and bitrate hold steady.
3. **Recommended Discord setting:** Go to **Settings -> Voice & Video -> Quality of Service** and turn **OFF** *Enable Quality of Service High Packet Priority* — Windows and routers frequently mishandle QoS tags and cause WebRTC bitrate collapses.
