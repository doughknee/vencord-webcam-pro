/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";

const logger = new Logger("WebcamPro");

const STYLE_ID = "webcam-pro-flip-css";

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

function parseResolution(value: string): { width: number; height: number; } {
    const [w, h] = value.split("x").map(Number);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return { width: 1920, height: 1080 };
    }
    return { width: w, height: h };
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
    for (const conn of activeConnections) {
        if (conn.destroyed) {
            activeConnections.delete(conn);
            continue;
        }
        try {
            conn.updateVideoQuality?.();
            conn.applyVideoTransportOptions?.();
        } catch (err) {
            logger.warn("Failed to refresh active RTC connection quality", err);
        }
    }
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
        description: "Target capture and encode resolution for your webcam (clamped to what your camera supports).",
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
        description: "Target frame rate. Also stops Discord from halving FPS after 15 seconds of silence or when muted.",
        options: [
            { label: "30 FPS", value: 30, default: true },
            { label: "60 FPS", value: 60 }
        ],
        onChange: () => refreshActiveConnections()
    },
    minBitrateKbps: {
        type: OptionType.SLIDER,
        displayName: "Minimum Bitrate (kbps)",
        description: "Lowest bitrate Discord is allowed to drop your webcam to (stock Discord floor is 150 kbps).",
        markers: [500, 1000, 1500, 2000, 2500, 3000, 4000, 5000],
        default: 2500,
        stickToMarkers: false,
        onChange: () => refreshActiveConnections()
    },
    maxBitrateKbps: {
        type: OptionType.SLIDER,
        displayName: "Maximum Bitrate (kbps)",
        description: "Target and ceiling bitrate for your webcam (stock Discord max is 2500 kbps).",
        markers: [2500, 3500, 4500, 6000, 8000, 10000],
        default: 6000,
        stickToMarkers: false,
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
    }
});

export default definePlugin({
    name: "WebcamPro",
    description: "Forces maximum webcam resolution, FPS, and bitrate floor to prevent random quality drops, and adds local-only horizontal/vertical preview flipping.",
    authors: [{ name: "Doni", id: 0n }],
    settings,

    patches: [
        {
            find: "getGoliveQuality(",
            replacement: [
                {
                    match: /return (null!=this\.qualityOverwrite\?new \i\(\{encode:\i\.extend\(\i\.encode,this\.qualityOverwrite\.encode\),capture:\i\.extend\(\i\.capture,this\.qualityOverwrite\.capture\),bitrateMin:this\.qualityOverwrite\.bitrateMin\?\?\i\.bitrateMin,bitrateMax:this\.qualityOverwrite\.bitrateMax\?\?\i\.bitrateMax,bitrateTarget:this\.qualityOverwrite\.bitrateTarget\?\?\i\.bitrateTarget,localWant:\i\.localWant\}\):\i)\}/,
                    replace: "return $self.overrideQuality(this,$1)}"
                },
                {
                    match: /applyQualityConstraints\((\i),(\i)\)\{let (\i)=this\.getQuality\(\2\);/,
                    replace: "applyQualityConstraints($1,$2){let $3=this.getQuality($2);$self.applyDegradationOverride(this,$1);"
                }
            ]
        }
    ],

    start() {
        isRunning = true;
        updatePreviewFlipCss();
        refreshActiveConnections();
        (window as unknown as Record<string, unknown>).__webcamPro = {
            getStatus: () => ({
                running: isRunning,
                settings: { ...settings.store },
                activeConnections: activeConnections.size,
                lastAppliedQuality
            }),
            refresh: () => refreshActiveConnections()
        };
    },

    stop() {
        isRunning = false;
        updatePreviewFlipCss();
        refreshActiveConnections();
        delete (window as unknown as Record<string, unknown>).__webcamPro;
    },

    overrideQuality(manager: VideoQualityManagerLike, quality: VideoQuality): VideoQuality {
        if (!manager || manager.isStreamContext) return quality;

        if (manager.connection && !manager.connection.destroyed) {
            activeConnections.add(manager.connection);
        }

        if (!isRunning || !settings.store.forceQuality || !quality) {
            return quality;
        }

        const { width, height } = parseResolution(settings.store.resolution);
        const fps = Number(settings.store.fps) || 30;
        const pixelCount = width * height;
        const minBps = Math.max(150_000, Math.round(settings.store.minBitrateKbps * 1000));
        const maxBps = Math.max(minBps, Math.round(settings.store.maxBitrateKbps * 1000));

        if (quality.capture) {
            quality.capture.width = width;
            quality.capture.height = height;
            quality.capture.framerate = fps;
            quality.capture.pixelCount = pixelCount;
        } else {
            quality.capture = { width, height, framerate: fps, pixelCount };
        }

        if (quality.encode) {
            quality.encode.width = width;
            quality.encode.height = height;
            quality.encode.framerate = fps;
            quality.encode.pixelCount = pixelCount;
        } else {
            quality.encode = { width, height, framerate: fps, pixelCount };
        }

        quality.bitrateMin = minBps;
        quality.bitrateMax = maxBps;
        quality.bitrateTarget = maxBps;
        quality.localWant = 100;

        lastAppliedQuality = {
            width,
            height,
            fps,
            bitrateMin: minBps,
            bitrateMax: maxBps,
            bitrateTarget: maxBps
        };

        return quality;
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
