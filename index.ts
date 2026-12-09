/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { React, SelectedChannelStore, showToast } from "@webpack/common";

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

interface RtcConnectionLike {
    destroyed?: boolean;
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

export default definePlugin({
    name: "WebcamPro",
    description: "Forces maximum webcam resolution, FPS, and bitrate floor to prevent random quality drops, and adds local-only horizontal/vertical preview flipping.",
    authors: [{ name: "doughknee", id: 297795474868535298n }],
    settings,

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
        }
    ],

    start() {
        isRunning = true;
        updatePreviewFlipCss();
        refreshActiveConnections();

        if (settings.store.autoUpdate) {
            updateTimer = window.setTimeout(() => {
                updateTimer = null;
                void runAutoUpdateCheck(false);
            }, 3000);
        }

        (window as unknown as Record<string, unknown>).__webcamPro = {
            getStatus: () => ({
                running: isRunning,
                settings: { ...settings.store },
                activeConnections: activeConnections.size,
                lastAppliedQuality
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
