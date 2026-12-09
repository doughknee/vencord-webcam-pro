# WebcamPro (Vencord Userplugin)

Forces maximum webcam quality in Discord so your camera stops randomly dropping to blurry low-bitrate video mid-call, adds local-only preview flipping (including Popout windows), a live outbound stats pill, a pre-call Camera Check modal, and optional OBS Studio WebSocket v5 control.

## Features

### Video Quality
- **Force Max Webcam Quality:** Overrides Discord's `VideoQualityManager` (webcam only — never affects Go Live screen shares) to lock capture/encode resolution (`720p` / `1080p` / `1440p` / `4K`), frame rate (`30` / `60 FPS`), minimum bitrate floor (default `2500 kbps` instead of Discord's `150 kbps`), and max/target bitrate (default `6000 kbps`).
- **No Idle FPS Drops:** Stops Discord from cutting your webcam framerate after 15 seconds of silence or while muted.
- **Prevent Resolution Downscaling:** Uses Discord's native no-degradation WebRTC encoder preference.

### Preview & Quick Controls
- **Bottom-Panel Quick Access Button:** Camera icon next to Mute/Deafen — **left-click** opens the full WebcamPro quick menu (Camera Check, Force Quality, Live Stats Pill, Flip H/V, Resolution, FPS, OBS Studio controls, and Open WebcamPro Settings); **right-click** jumps straight into **Camera Check**.
- **Flip Own Preview (Local-Only + Popout Support):** Independently toggle horizontal (un-mirror) and vertical flip for your own camera preview across both the main Discord window and Popout call windows without changing what anyone else sees.
- **Live Outbound Stats Pill:** Subtle corner badge (`1080p · 30fps · 4.2 Mbps`) with a green/amber throttle dot on your preview during calls (works in Popout windows too).
- **Pre-Call Camera Check Modal:** Local-only 16:9 preview with your flip settings applied, real negotiated `WxH · fps` readout, camera switcher, and quick controls before turning on your cam in a call.
- **Independent Menu Toggles:** Toggle the bottom-panel button and the Video button right-click menu independently in settings.

### OBS Studio Integration (Opt-In, Zero Dependencies)
Enable **OBS WebSocket Integration** in plugin settings (requires OBS Studio 28+ with *Tools -> WebSocket Server Settings* enabled):
- **Auto Start/Stop OBS Virtual Camera** (+ optional **Auto-Launch OBS Minimized** if OBS isn't running yet).
- **Live Red / Amber Status Dot** on the bottom-panel button whenever OBS is recording or streaming, plus **Start/Stop/Pause Recording** in the quick menu.
- **Save Replay Clip** from the quick menu — copies the saved clip path to your clipboard and optionally reveals it in File Explorer.
- **Live Scene Collection, Scene, Source Visibility & Nested Filter Controls:** Recursively surfaces filters inside nested `[BASE]` / `[KIT]` scenes (e.g. `[BASE] DSLR -> DSLR Camera: Sharpen`) and hides utility `[BASE]` / `[KIT]` scenes from scene switchers by default.
- **Client Call Guard (Landing Collection & Scene):** Optional Warn or Auto-Switch guardrail on cam-on (+ passes `--collection` / `--scene` on auto-launch) so you never enter a call on the wrong OBS Scene Collection. Collection switches are strictly blocked while OBS is recording or streaming.
- **Live OBS Dropdown Pickers in Settings** for Landing Collection/Scene, Mute/Deafen Scene, Mute/Deafen Source Filter, and OBS Mic Mute Sync.
- **Auto-Enable Discord Streamer Mode** when OBS goes live (opt-in, off by default; fails closed on transient disconnects).

### Local Keylight Control (Opt-In — Amaran / Local HTTP)
Enable **Local Amaran Keylight Control** in plugin settings (off by default; talks strictly to `127.0.0.1`):
- **Auto-Keylight on Cam-On / Cam-Off:** Turns your keylight on at your call preset when Discord camera starts (if currently off), and turns it off on cam-off only if WebcamPro turned it on **and** OBS isn't recording/streaming.
- **Quick Brightness Presets & Camera Check Dimmer:** Toggle power or pick presets from the quick menu, or adjust brightness live while previewing in **Camera Check** (commits on release).

### Updates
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

1. Join a voice channel and turn on your webcam — your live stats pill will appear in the top-left of your preview, or click **Voice Connected -> Debug -> Outbound**.
2. **Recommended Discord setting:** Go to **Settings -> Voice & Video -> Quality of Service** and turn **OFF** *Enable Quality of Service High Packet Priority* — Windows and routers frequently mishandle QoS tags and cause WebRTC bitrate collapses.
