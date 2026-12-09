/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { plugins } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { openPluginModal } from "@components/settings";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { MediaEngineStore, React, SelectedChannelStore, showToast } from "@webpack/common";

import { openCameraCheckModal } from "./CameraCheckModal";
import {
    createQuickAccessButton,
    createUserContextPatch,
    createVideoDeviceContextPatch,
    WebcamProMenuActions
} from "./ContextMenu";
import type { ObsConfig, ObsSnapshot } from "./obsClient";
import { clearStatsHud, StatsConnectionLike, updateStatsHud } from "./StatsHud";

const logger = new Logger("WebcamPro");

const Native = (typeof VencordNative !== "undefined"
    ? VencordNative?.pluginHelpers?.WebcamPro
    : undefined) as PluginNative<typeof import("./native")> | undefined;

const STYLE_ID = "webcam-pro-flip-css";
const SESSION_CHECKED_KEY = "webcamProUpdateChecked";

const ALLOWED_RESOLUTIONS: Record<string, { width: number; height: number; }> = {
    "1280x720": { width: 1280, height: 720 },
    "1920x1080": { width: 1920, height: 1080 },
    "2560x1440": { width: 2560, height: 1440 },
    "3840x2160": { width: 3840, height: 2160 }
};

interface VideoResolution {
    width: number;
    height: number;
    framerate?: number;
    pixelCount: number;
}

interface VideoQuality {
    capture?: VideoResolution;
    encode?: VideoResolution;
    bitrateMin?: number;
    bitrateMax?: number;
    bitrateTarget?: number;
    localWant?: number;
}

interface RtcConnectionLike extends StatsConnectionLike {
    sourceDesktopDegradationPreference?: unknown;
    updateVideoQuality?: () => void;
    applyVideoTransportOptions?: () => void;
}

interface VideoQualityManagerLike {
    isStreamContext?: boolean;
    connection?: RtcConnectionLike;
}

const activeConnections = new Set<RtcConnectionLike>();
let isRunning = false;
let lastAppliedQuality: Record<string, unknown> | null = null;
let updateTimer: number | null = null;
let reloadTimer: number | null = null;
let statsInterval: number | null = null;
let statsTickInFlight = false;

// OBS runtime state
let obsSnapshot: ObsSnapshot | null = null;
let obsRefreshInFlight = false;
let lastObsRefreshMs = 0;
let lastCamActiveInVoice = false;
let lastMuteSyncActive = false;
let startedVirtualCamByPlugin = false;
let sceneBeforeMute: string | null = null;

function cloneWithPrototype<T extends object>(obj: T, patch: Partial<T>): T {
    return Object.assign(Object.create(Object.getPrototypeOf(obj)), obj, patch);
}

function getValidatedResolution(value: unknown): { width: number; height: number; } {
    if (typeof value === "string" && Object.prototype.hasOwnProperty.call(ALLOWED_RESOLUTIONS, value)) {
        return ALLOWED_RESOLUTIONS[value];
    }
    return ALLOWED_RESOLUTIONS["1920x1080"];
}

function getValidatedFps(value: unknown): number {
    const n = Number(value);
    return n === 60 ? 60 : 30;
}

function getValidatedBitratesBps(minKbpsRaw: unknown, maxKbpsRaw: unknown): { minBps: number; maxBps: number; } {
    const minKbps = Number.isFinite(Number(minKbpsRaw)) ? Math.min(20_000, Math.max(150, Number(minKbpsRaw))) : 2500;
    const maxKbps = Number.isFinite(Number(maxKbpsRaw)) ? Math.min(20_000, Math.max(150, Number(maxKbpsRaw))) : 6000;
    const maxBps = Math.round(maxKbps * 1000);
    const minBps = Math.min(maxBps, Math.round(minKbps * 1000));
    return { minBps, maxBps };
}

function pruneDestroyedConnections() {
    for (const conn of activeConnections) {
        if (conn.destroyed) {
            activeConnections.delete(conn);
        }
    }
}

function updatePreviewFlipCss() {
    let styleEl = document.getElementById(STYLE_ID) as HTMLStyleElement | null;

    if (!isRunning) {
        styleEl?.remove();
        return;
    }

    const { flipHorizontal, flipVertical } = settings.store;
    let transform: string | null = null;

    // Discord mirrors only your own camera preview using transform: scaleX(-1) on .mirror_<hash>.
    if (flipHorizontal && flipVertical) {
        transform = "scaleY(-1)";
    } else if (flipHorizontal) {
        transform = "none";
    } else if (flipVertical) {
        transform = "scale(-1, -1)";
    }

    if (!transform) {
        styleEl?.remove();
        return;
    }

    if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.id = STYLE_ID;
        document.head.appendChild(styleEl);
    }

    styleEl.textContent = `[class^="mirror_"], [class*=" mirror_"] { transform: ${transform} !important; }`;
}

function refreshActiveConnections() {
    pruneDestroyedConnections();
    for (const conn of activeConnections) {
        try {
            conn.updateVideoQuality?.();
            conn.applyVideoTransportOptions?.();
        } catch (err) {
            logger.warn("Failed to refresh active RTC connection quality", err);
        }
    }
}

function syncStatsPolling() {
    if (!isRunning || !settings.store.showStatsOverlay) {
        if (statsInterval !== null) {
            window.clearInterval(statsInterval);
            statsInterval = null;
        }
        clearStatsHud();
        return;
    }

    if (statsInterval === null) {
        statsInterval = window.setInterval(() => {
            if (!isRunning || !settings.store.showStatsOverlay) {
                clearStatsHud();
                return;
            }
            pruneDestroyedConnections();
            if (activeConnections.size === 0) {
                clearStatsHud();
                return;
            }
            if (statsTickInFlight) return;
            statsTickInFlight = true;
            void updateStatsHud(activeConnections).finally(() => {
                statsTickInFlight = false;
            });
        }, 1000);
    }
}

function getDiscordSelectedCameraName(): string | null {
    try {
        const store = MediaEngineStore as unknown as {
            getVideoDeviceId?: () => string;
            getVideoDevices?: () => Record<string, { name?: string; }>;
        } | undefined;
        const id = store?.getVideoDeviceId?.();
        const devices = store?.getVideoDevices?.();
        return (id && devices?.[id]?.name) ? devices[id].name! : null;
    } catch {
        return null;
    }
}

function getObsConfig(): ObsConfig {
    return {
        host: settings.store.obsHost || "127.0.0.1",
        port: Number(settings.store.obsPort) || 4455,
        password: settings.store.obsPassword || ""
    };
}

async function refreshObsSnapshot(force = false) {
    if (!isRunning || !settings.store.obsEnabled || !Native?.obsGetSnapshot) return null;
    const now = Date.now();
    if (!force && (obsRefreshInFlight || now - lastObsRefreshMs < 2000)) {
        return obsSnapshot;
    }

    obsRefreshInFlight = true;
    lastObsRefreshMs = now;
    try {
        const snap = await Native.obsGetSnapshot(getObsConfig());
        obsSnapshot = snap;
        return snap;
    } catch (err) {
        obsSnapshot = { ok: false, error: err instanceof Error ? err.message : String(err) };
        return obsSnapshot;
    } finally {
        obsRefreshInFlight = false;
    }
}

async function handleDiscordVoiceStateChange() {
    if (!isRunning || !settings.store.obsEnabled || !Native) return;

    const inVoice = Boolean(SelectedChannelStore?.getVoiceChannelId?.());
    const videoOn = Boolean(MediaEngineStore?.isVideoEnabled?.());
    const selfMute = Boolean(MediaEngineStore?.isSelfMute?.());
    const selfDeaf = Boolean(MediaEngineStore?.isSelfDeaf?.());

    const camActiveInVoice = inVoice && videoOn;
    const cfg = getObsConfig();

    // 1. Auto Start/Stop OBS Virtual Camera
    if (camActiveInVoice !== lastCamActiveInVoice) {
        lastCamActiveInVoice = camActiveInVoice;

        if (settings.store.obsAutoVirtualCam) {
            if (camActiveInVoice) {
                const camName = (getDiscordSelectedCameraName() ?? "").toLowerCase();
                if (camName.includes("obs")) {
                    const res = await Native.obsSetVirtualCam(cfg, true).catch(() => ({ ok: false, changed: false }));
                    if (res.ok && res.changed) {
                        startedVirtualCamByPlugin = true;
                        logger.info("Started OBS Virtual Camera automatically.");
                        void refreshObsSnapshot(true);
                    }
                }
            } else if (startedVirtualCamByPlugin) {
                startedVirtualCamByPlugin = false;
                await Native.obsSetVirtualCam(cfg, false).catch(() => {});
                logger.info("Stopped OBS Virtual Camera automatically.");
                void refreshObsSnapshot(true);
            }
        }
    }

    // 2. Mute / Deafen -> OBS scene or filter sync
    const trigger = settings.store.obsSyncTrigger;
    const muteSyncActive = inVoice && (
        trigger === "deafen"
            ? selfDeaf
            : trigger === "mute_or_deafen"
                ? (selfMute || selfDeaf)
                : false
    );

    if (muteSyncActive !== lastMuteSyncActive) {
        lastMuteSyncActive = muteSyncActive;

        const targetScene = (settings.store.obsMuteScene ?? "").trim();
        const filterSource = (settings.store.obsMuteFilterSource ?? "").trim();
        const filterName = (settings.store.obsMuteFilterName ?? "").trim();

        if (muteSyncActive) {
            if (targetScene) {
                const snap = await refreshObsSnapshot(true);
                if (snap?.ok && snap.currentScene && snap.currentScene !== targetScene) {
                    sceneBeforeMute = snap.currentScene;
                }
                await Native.obsSwitchScene(cfg, targetScene).catch(() => {});
            }
            if (filterSource && filterName) {
                await Native.obsSetFilter(cfg, filterSource, filterName, true).catch(() => {});
            }
            if (targetScene || (filterSource && filterName)) {
                void refreshObsSnapshot(true);
            }
        } else {
            if (sceneBeforeMute) {
                const restore = sceneBeforeMute;
                sceneBeforeMute = null;
                await Native.obsSwitchScene(cfg, restore).catch(() => {});
            }
            if (filterSource && filterName) {
                await Native.obsSetFilter(cfg, filterSource, filterName, false).catch(() => {});
            }
            if (targetScene || (filterSource && filterName)) {
                void refreshObsSnapshot(true);
            }
        }
    }
}

function launchCameraCheckModal() {
    openCameraCheckModal({
        getSettings: () => ({
            resolution: settings.store.resolution,
            fps: Number(settings.store.fps) === 60 ? 60 : 30,
            flipHorizontal: settings.store.flipHorizontal,
            flipVertical: settings.store.flipVertical
        }),
        onToggleFlipH: () => {
            settings.store.flipHorizontal = !settings.store.flipHorizontal;
            updatePreviewFlipCss();
        },
        onToggleFlipV: () => {
            settings.store.flipVertical = !settings.store.flipVertical;
            updatePreviewFlipCss();
        },
        onChangeResolution: res => {
            settings.store.resolution = res;
            refreshActiveConnections();
        },
        onChangeFps: fps => {
            settings.store.fps = fps;
            refreshActiveConnections();
        },
        getDiscordSelectedCameraName
    });
}

async function runAutoUpdateCheck(manual = false) {
    if (!Native?.checkAndUpdate) {
        if (manual) {
            showToast({ text: "WebcamPro updater is only available on Discord Desktop.", variant: "critical" });
        }
        return null;
    }
    if (!manual && (!isRunning || !settings.store.autoUpdate)) return null;

    if (!manual) {
        try {
            if (sessionStorage.getItem(SESSION_CHECKED_KEY) === "1") return null;
        } catch {
            // Ignore sessionStorage errors
        }
    }

    try {
        const res = await Native.checkAndUpdate();
        if (!manual && !isRunning) return null;

        if (res.status === "error") {
            logger.warn("Update check failed:", res.reason);
            if (manual) {
                showToast({ text: `WebcamPro update failed: ${res.reason ?? "unknown error"}`, variant: "critical", duration: 6000 });
            }
            return res;
        }

        try {
            sessionStorage.setItem(SESSION_CHECKED_KEY, "1");
        } catch {
            // Ignore sessionStorage errors
        }

        logger.info("Update check:", res);

        if (res.status === "up-to-date") {
            if (manual) {
                showToast({ text: `WebcamPro is up to date (${res.commit ?? "latest"}).`, variant: "success" });
            }
            return res;
        }

        if (res.status === "skipped") {
            if (manual) {
                showToast({ text: `WebcamPro update skipped (${res.reason ?? "local changes"}).`, variant: "default" });
            }
            return res;
        }

        if (res.status === "updated") {
            const inVoiceCall = Boolean(SelectedChannelStore?.getVoiceChannelId?.());
            const needsRestart = Boolean(res.nativeChanged);

            if (settings.store.autoReloadOnUpdate && !inVoiceCall) {
                showToast({
                    text: needsRestart
                        ? `WebcamPro updated (${res.commit ?? "latest"}) - restarting Discord...`
                        : `WebcamPro updated (${res.commit ?? "latest"}) - reloading Discord...`,
                    variant: "success"
                });

                reloadTimer = window.setTimeout(() => {
                    reloadTimer = null;
                    if (!isRunning || !settings.store.autoReloadOnUpdate) return;
                    if (SelectedChannelStore?.getVoiceChannelId?.()) return;
                    if (needsRestart) {
                        relaunch();
                    } else {
                        location.reload();
                    }
                }, 1500);
            } else {
                showToast({
                    text: needsRestart
                        ? `WebcamPro updated (${res.commit ?? "latest"}) - restart Discord when ready.`
                        : `WebcamPro updated (${res.commit ?? "latest"}) - press Ctrl+R when ready.`,
                    variant: "success",
                    duration: 6000
                });
            }
        }
        return res;
    } catch (err) {
        logger.warn("Update check threw:", err);
        if (manual) {
            showToast({ text: "WebcamPro update check failed. See console for details.", variant: "critical" });
        }
        return null;
    }
}

function TestObsButtonComponent() {
    const [testing, setTesting] = React.useState(false);

    async function onClick() {
        if (testing) return;
        if (!Native?.obsTestConnection) {
            showToast({ text: "OBS WebSocket integration requires Discord Desktop (restart Discord if you just updated).", variant: "critical", duration: 6000 });
            return;
        }
        setTesting(true);
        try {
            const res = await Native.obsTestConnection(getObsConfig());
            if (res.ok) {
                showToast({
                    text: `Connected to OBS ${res.obsVersion} (WS ${res.wsVersion}) · Virtual Cam: ${res.virtualCamActive ? "ON" : "OFF"}`,
                    variant: "success",
                    duration: 5000
                });
                void refreshObsSnapshot(true);
            } else {
                showToast({
                    text: `OBS connection failed: ${res.error ?? "unknown error"}`,
                    variant: "critical",
                    duration: 6000
                });
            }
        } finally {
            setTesting(false);
        }
    }

    return React.createElement(
        Button,
        { onClick, disabled: testing },
        testing ? "Testing OBS Connection..." : "Test OBS Connection"
    );
}

function CheckForUpdatesComponent() {
    const [checking, setChecking] = React.useState(false);

    async function onClick() {
        if (checking) return;
        setChecking(true);
        try {
            await runAutoUpdateCheck(true);
        } finally {
            setChecking(false);
        }
    }

    return React.createElement(
        Button,
        { onClick, disabled: checking },
        checking ? "Checking for Updates..." : "Check for Updates Now"
    );
}

function formatBitrateMarker(kbps: number): string {
    const mbps = kbps / 1000;
    return Number.isInteger(mbps) ? `${mbps}M` : `${mbps.toFixed(1)}M`;
}

function formatBitrateValue(kbps: number): string {
    return `${Math.round(kbps)} kbps`;
}

const settings = definePluginSettings({
    forceQuality: {
        type: OptionType.BOOLEAN,
        displayName: "Force Max Webcam Quality",
        description: "Lock your webcam resolution, FPS, and bitrate floor so Discord stops dropping quality mid-call. Does not affect screen shares.",
        default: true,
        onChange: () => refreshActiveConnections()
    },
    resolution: {
        type: OptionType.SELECT,
        displayName: "Webcam Resolution",
        description: "Target capture and encode resolution for your webcam.",
        options: [
            { label: "720p (1280x720)", value: "1280x720" },
            { label: "1080p (1920x1080)", value: "1920x1080", default: true },
            { label: "1440p (2560x1440)", value: "2560x1440" },
            { label: "4K (3840x2160)", value: "3840x2160" }
        ],
        onChange: () => refreshActiveConnections()
    },
    fps: {
        type: OptionType.SELECT,
        displayName: "Webcam Frame Rate",
        description: "Target frame rate. Also prevents Discord from halving FPS after 15 seconds of silence or when muted.",
        options: [
            { label: "30 FPS", value: 30, default: true },
            { label: "60 FPS", value: 60 }
        ],
        onChange: () => refreshActiveConnections()
    },
    minBitrateKbps: {
        type: OptionType.SLIDER,
        displayName: "Minimum Bitrate (kbps)",
        description: "Lowest bitrate Discord is allowed to drop your webcam to (stock Discord floor is 150 kbps; clamped to Maximum Bitrate).",
        markers: [500, 1000, 1500, 2000, 2500, 3000, 4000, 5000],
        default: 2500,
        stickToMarkers: false,
        componentProps: {
            onMarkerRender: formatBitrateMarker,
            onValueRender: formatBitrateValue
        },
        onChange: () => refreshActiveConnections()
    },
    maxBitrateKbps: {
        type: OptionType.SLIDER,
        displayName: "Maximum Bitrate (kbps)",
        description: "Target and ceiling bitrate for your webcam (stock Discord max is 2500 kbps).",
        markers: [2500, 3500, 4500, 6000, 8000, 10000],
        default: 6000,
        stickToMarkers: false,
        componentProps: {
            onMarkerRender: formatBitrateMarker,
            onValueRender: formatBitrateValue
        },
        onChange: () => refreshActiveConnections()
    },
    preventDegradation: {
        type: OptionType.BOOLEAN,
        displayName: "Prevent Resolution Downscaling",
        description: "Uses Discord's native no-degradation encoder mode so minor network blips don't downscale your webcam.",
        default: true,
        onChange: () => refreshActiveConnections()
    },
    flipHorizontal: {
        type: OptionType.BOOLEAN,
        displayName: "Flip Own Preview Horizontally (Un-Mirror)",
        description: "Un-mirrors your own webcam preview so you see yourself the way others see you. Local only.",
        default: true,
        onChange: () => updatePreviewFlipCss()
    },
    flipVertical: {
        type: OptionType.BOOLEAN,
        displayName: "Flip Own Preview Vertically",
        description: "Flips your own webcam preview upside down. Local only.",
        default: false,
        onChange: () => updatePreviewFlipCss()
    },
    showStatsOverlay: {
        type: OptionType.BOOLEAN,
        displayName: "Show Live Stats Pill on Preview",
        description: "Displays a subtle live resolution, FPS, and bitrate badge on your own webcam preview during calls.",
        default: true,
        onChange: () => syncStatsPolling()
    },
    showPanelButton: {
        type: OptionType.BOOLEAN,
        displayName: "Show Bottom-Panel Quick Access Button",
        description: "Shows the WebcamPro quick-access button next to Mute & Deafen (left-click: quick options menu, right-click: Camera Check).",
        default: true
    },
    showVideoButtonMenu: {
        type: OptionType.BOOLEAN,
        displayName: "Show Right-Click Menu on Video Button",
        description: "Adds the WebcamPro submenu to Discord's Camera / Video button menu in calls (does not affect right-clicking your video preview tile).",
        default: true
    },
    obsEnabled: {
        type: OptionType.BOOLEAN,
        displayName: "Enable OBS WebSocket Integration",
        description: "Connect to OBS Studio (Tools -> WebSocket Server Settings) for auto Virtual Camera, right-click scene/filter switching, and Mute/Deafen sync.",
        default: false,
        onChange: (val: boolean) => {
            if (val) void refreshObsSnapshot(true);
            else obsSnapshot = null;
        }
    },
    obsHost: {
        type: OptionType.STRING,
        displayName: "OBS WebSocket Host",
        description: "Localhost or private LAN IP running OBS WebSocket v5.",
        default: "127.0.0.1",
        placeholder: "127.0.0.1"
    },
    obsPort: {
        type: OptionType.NUMBER,
        displayName: "OBS WebSocket Port",
        description: "OBS WebSocket port (default 4455).",
        default: 4455,
        min: 1,
        max: 65535
    },
    obsPassword: {
        type: OptionType.STRING,
        displayName: "OBS WebSocket Password",
        description: "Password from OBS -> Tools -> WebSocket Server Settings -> Show Connect Info (leave blank if auth is disabled).",
        default: "",
        placeholder: "Optional password"
    },
    obsTestButton: {
        type: OptionType.COMPONENT,
        component: TestObsButtonComponent
    },
    obsAutoVirtualCam: {
        type: OptionType.BOOLEAN,
        displayName: "OBS: Auto Start/Stop Virtual Camera",
        description: "Automatically starts OBS Virtual Camera when your Discord camera turns on (only if OBS Virtual Camera is selected) and stops it when you turn off cam or leave.",
        default: true
    },
    obsSyncTrigger: {
        type: OptionType.SELECT,
        displayName: "OBS: Mute / Deafen Sync Trigger",
        description: "Automatically switch OBS scene or toggle an OBS filter when you mute or deafen in a Discord call.",
        options: [
            { label: "Off", value: "off", default: true },
            { label: "On Deafen Only", value: "deafen" },
            { label: "On Mute or Deafen", value: "mute_or_deafen" }
        ]
    },
    obsMuteScene: {
        type: OptionType.STRING,
        displayName: "OBS: Mute / Deafen Scene (Optional)",
        description: "OBS scene to switch to while muted/deafened (restores your previous scene when you unmute).",
        default: "",
        placeholder: "e.g. BRB"
    },
    obsMuteFilterSource: {
        type: OptionType.STRING,
        displayName: "OBS: Mute / Deafen Filter Source (Optional)",
        description: "OBS source name that holds the filter below (e.g. Webcam).",
        default: "",
        placeholder: "e.g. Webcam"
    },
    obsMuteFilterName: {
        type: OptionType.STRING,
        displayName: "OBS: Mute / Deafen Filter Name (Optional)",
        description: "OBS filter to enable while muted/deafened and disable on unmute (e.g. Blur).",
        default: "",
        placeholder: "e.g. Blur"
    },
    autoUpdate: {
        type: OptionType.BOOLEAN,
        displayName: "Auto-Update on Discord Launch (Opt-In)",
        description: "When enabled, silently checks GitHub for fast-forward WebcamPro updates when Discord opens and rebuilds in the background (skips dirty or diverged checkouts).",
        default: false
    },
    autoReloadOnUpdate: {
        type: OptionType.BOOLEAN,
        displayName: "Auto-Reload After Update",
        description: "Automatically reloads or restarts Discord once an update finishes building (skipped if you are in a voice call).",
        default: true
    },
    checkForUpdates: {
        type: OptionType.COMPONENT,
        component: CheckForUpdatesComponent
    }
});

const menuActions: WebcamProMenuActions = {
    getState: () => ({
        forceQuality: settings.store.forceQuality,
        resolution: settings.store.resolution,
        fps: Number(settings.store.fps) === 60 ? 60 : 30,
        flipHorizontal: settings.store.flipHorizontal,
        flipVertical: settings.store.flipVertical,
        showStatsOverlay: settings.store.showStatsOverlay,
        showVideoButtonMenu: settings.store.showVideoButtonMenu,
        obsEnabled: settings.store.obsEnabled,
        obsSnapshot
    }),
    toggleForceQuality: () => {
        settings.store.forceQuality = !settings.store.forceQuality;
        refreshActiveConnections();
    },
    toggleFlipH: () => {
        settings.store.flipHorizontal = !settings.store.flipHorizontal;
        updatePreviewFlipCss();
    },
    toggleFlipV: () => {
        settings.store.flipVertical = !settings.store.flipVertical;
        updatePreviewFlipCss();
    },
    toggleStatsOverlay: () => {
        settings.store.showStatsOverlay = !settings.store.showStatsOverlay;
        syncStatsPolling();
    },
    setResolution: res => {
        settings.store.resolution = res;
        refreshActiveConnections();
    },
    setFps: fps => {
        settings.store.fps = fps;
        refreshActiveConnections();
    },
    openCameraCheck: () => launchCameraCheckModal(),
    openPluginSettings: () => {
        const plugin = plugins.WebcamPro;
        if (plugin) {
            openPluginModal(plugin);
        } else {
            showToast({ text: "Could not open WebcamPro settings modal.", variant: "critical" });
        }
    },
    obsRefresh: onUpdated => {
        void refreshObsSnapshot(false).then(() => onUpdated?.());
    },
    obsToggleVirtualCam: onUpdated => {
        if (!Native?.obsSetVirtualCam) return;
        const next = !obsSnapshot?.virtualCamActive;
        void Native.obsSetVirtualCam(getObsConfig(), next).then(res => {
            if (res.ok) {
                startedVirtualCamByPlugin = false;
                showToast({ text: `OBS Virtual Camera turned ${next ? "ON" : "OFF"}.`, variant: "success" });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `OBS Virtual Camera error: ${res.error ?? "failed"}`, variant: "critical" });
            }
        });
    },
    obsSwitchScene: (sceneName, onUpdated) => {
        if (!Native?.obsSwitchScene) return;
        void Native.obsSwitchScene(getObsConfig(), sceneName).then(res => {
            if (res.ok) {
                showToast({ text: `Switched OBS scene to "${sceneName}".`, variant: "success" });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `OBS scene switch failed: ${res.error ?? "failed"}`, variant: "critical" });
            }
        });
    },
    obsToggleFilter: (sourceName, filterName, nextEnabled, onUpdated) => {
        if (!Native?.obsSetFilter) return;
        void Native.obsSetFilter(getObsConfig(), sourceName, filterName, nextEnabled).then(res => {
            if (res.ok) {
                showToast({
                    text: `OBS filter "${filterName}" ${nextEnabled ? "enabled" : "disabled"}.`,
                    variant: "success"
                });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `OBS filter error: ${res.error ?? "failed"}`, variant: "critical" });
            }
        });
    }
};

const QuickAccessPanelButton = createQuickAccessButton(
    () => {
        const { showPanelButton } = settings.use(["showPanelButton"]);
        return isRunning && showPanelButton;
    },
    menuActions
);

function onVoiceOrMediaStoreChange() {
    void handleDiscordVoiceStateChange();
}

export default definePlugin({
    name: "WebcamPro",
    description: "Forces maximum webcam resolution, FPS, and bitrate floor to prevent random quality drops, adds local-only preview flipping, live stats pill, pre-call Camera Check, and optional OBS WebSocket v5 control.",
    authors: [{ name: "doughknee", id: 297795474868535298n }],
    settings,

    contextMenus: {
        "user-context": createUserContextPatch(menuActions),
        "video-device-context": createVideoDeviceContextPatch(menuActions)
    },

    patches: [
        {
            find: "getGoliveQuality(",
            replacement: {
                match: /return (null!=this\.qualityOverwrite\?new \i\(\{encode:\i\.extend\(\i\.encode,this\.qualityOverwrite\.encode\),capture:\i\.extend\(\i\.capture,this\.qualityOverwrite\.capture\),bitrateMin:this\.qualityOverwrite\.bitrateMin\?\?\i\.bitrateMin,bitrateMax:this\.qualityOverwrite\.bitrateMax\?\?\i\.bitrateMax,bitrateTarget:this\.qualityOverwrite\.bitrateTarget\?\?\i\.bitrateTarget,localWant:\i\.localWant\}\):\i)\}/,
                replace: "return $self.overrideQuality(this,$1)}"
            }
        },
        {
            find: "getGoliveQuality(",
            replacement: {
                match: /applyQualityConstraints\((\i),(\i)\)\{let (\i)=this\.getQuality\(\2\);/,
                replace: "applyQualityConstraints($1,$2){let $3=this.getQuality($2);$self.applyDegradationOverride(this,$1);"
            }
        },
        {
            find: "#{intl::USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL}",
            replacement: {
                match: /children:\[(?=.{0,25}?accountContainerRef)/,
                replace: "children:[$self.CameraCheckButton(arguments[0]),"
            }
        }
    ],

    CameraCheckButton: QuickAccessPanelButton,

    start() {
        isRunning = true;
        lastCamActiveInVoice = Boolean(SelectedChannelStore?.getVoiceChannelId?.() && MediaEngineStore?.isVideoEnabled?.());
        lastMuteSyncActive = false;
        startedVirtualCamByPlugin = false;
        sceneBeforeMute = null;

        updatePreviewFlipCss();
        refreshActiveConnections();
        syncStatsPolling();

        MediaEngineStore?.addChangeListener?.(onVoiceOrMediaStoreChange);
        SelectedChannelStore?.addChangeListener?.(onVoiceOrMediaStoreChange);

        if (settings.store.obsEnabled) {
            void refreshObsSnapshot(true);
        }

        if (settings.store.autoUpdate) {
            updateTimer = window.setTimeout(() => {
                updateTimer = null;
                void runAutoUpdateCheck(false);
            }, 3000);
        }

        (window as unknown as Record<string, unknown>).__webcamPro = {
            getStatus: () => ({
                running: isRunning,
                settings: { ...settings.store, obsPassword: settings.store.obsPassword ? "***" : "" },
                activeConnections: activeConnections.size,
                lastAppliedQuality,
                obsConnected: Boolean(obsSnapshot?.ok)
            })
        };
    },

    stop() {
        isRunning = false;
        if (updateTimer !== null) {
            window.clearTimeout(updateTimer);
            updateTimer = null;
        }
        if (reloadTimer !== null) {
            window.clearTimeout(reloadTimer);
            reloadTimer = null;
        }
        MediaEngineStore?.removeChangeListener?.(onVoiceOrMediaStoreChange);
        SelectedChannelStore?.removeChangeListener?.(onVoiceOrMediaStoreChange);
        obsSnapshot = null;
        startedVirtualCamByPlugin = false;
        sceneBeforeMute = null;
        syncStatsPolling();
        updatePreviewFlipCss();
        refreshActiveConnections();
        activeConnections.clear();
        delete (window as unknown as Record<string, unknown>).__webcamPro;
    },

    overrideQuality(manager: VideoQualityManagerLike, quality: VideoQuality): VideoQuality {
        try {
            if (!manager || manager.isStreamContext || !quality) return quality;

            if (isRunning && manager.connection && !manager.connection.destroyed) {
                pruneDestroyedConnections();
                activeConnections.add(manager.connection);
                syncStatsPolling();
            }

            if (!isRunning || !settings.store.forceQuality) {
                return quality;
            }

            const { width, height } = getValidatedResolution(settings.store.resolution);
            const fps = getValidatedFps(settings.store.fps);
            const pixelCount = width * height;
            const { minBps, maxBps } = getValidatedBitratesBps(
                settings.store.minBitrateKbps,
                settings.store.maxBitrateKbps
            );

            const resPatch: VideoResolution = { width, height, framerate: fps, pixelCount };
            const capture = quality.capture ? cloneWithPrototype(quality.capture, resPatch) : { ...resPatch };
            const encode = quality.encode ? cloneWithPrototype(quality.encode, resPatch) : { ...resPatch };

            const nextQuality = cloneWithPrototype(quality, {
                capture,
                encode,
                bitrateMin: minBps,
                bitrateMax: maxBps,
                bitrateTarget: maxBps,
                localWant: 100
            });

            lastAppliedQuality = {
                width,
                height,
                fps,
                bitrateMin: minBps,
                bitrateMax: maxBps,
                bitrateTarget: maxBps
            };

            return nextQuality;
        } catch (err) {
            logger.warn("overrideQuality failed; falling back to Discord default", err);
            return quality;
        }
    },

    applyDegradationOverride(manager: VideoQualityManagerLike, constraints: Record<string, unknown>) {
        if (!isRunning || !settings.store.forceQuality || !settings.store.preventDegradation) return;
        if (!manager || manager.isStreamContext || !constraints) return;

        const pref = manager.connection?.sourceDesktopDegradationPreference;
        if (pref != null) {
            constraints.encodingVideoDegradationPreference = pref;
        }
    }
});
