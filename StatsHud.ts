/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const HUD_ATTR = "data-webcam-pro-hud";

export interface OutboundVideoStat {
    type?: string;
    bytesSent?: number;
    bitrate?: number;
    resolution?: { width?: number; height?: number; };
    frameRateEncode?: number;
    frameRateInput?: number;
    bandwidthLimitedResolution?: boolean;
    cpuLimitedResolution?: boolean;
}

export interface StatsConnectionLike {
    destroyed?: boolean;
    stats?: {
        rtp?: {
            outbound?: OutboundVideoStat[];
        };
    };
    getStats?: () => Promise<{
        rtp?: {
            outbound?: OutboundVideoStat[];
        };
    } | null>;
}

interface BitrateSample {
    bytes: number;
    timeMs: number;
}

const prevSamples = new WeakMap<StatsConnectionLike, BitrateSample>();

function formatResolution(w?: number, h?: number): string {
    if (!w || !h) return "?p";
    if (h === 2160) return "4K";
    if (h === 1440 || h === 1080 || h === 720 || h === 480 || h === 360) return `${h}p`;
    return `${w}x${h}`;
}

function formatBitrate(bps: number): string {
    if (!Number.isFinite(bps) || bps <= 0) return "--";
    if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
    return `${Math.round(bps / 1000)} kbps`;
}

function pickPrimaryOutboundVideo(entries: OutboundVideoStat[] | undefined): OutboundVideoStat | null {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const videos = entries.filter(e => e && e.type === "video");
    if (videos.length === 0) return null;

    // Pick highest resolution active stream (main simulcast layer)
    return videos.reduce((best, cur) => {
        const bestPx = (best.resolution?.width ?? 0) * (best.resolution?.height ?? 0);
        const curPx = (cur.resolution?.width ?? 0) * (cur.resolution?.height ?? 0);
        if (curPx !== bestPx) return curPx > bestPx ? cur : best;
        return (cur.bytesSent ?? 0) > (best.bytesSent ?? 0) ? cur : best;
    });
}

function findOwnPreviewHost(): HTMLElement | null {
    const mirrors = document.querySelectorAll<HTMLElement>('[class^="mirror_"], [class*=" mirror_"]');
    let bestHost: HTMLElement | null = null;
    let bestArea = 0;

    for (const el of mirrors) {
        // Skip tiny thumbnails or hidden elements
        const rect = el.getBoundingClientRect();
        if (rect.width < 110 || rect.height < 60) continue;

        // Attach to the untransformed parent container so text is never mirrored or upside-down
        const parent = el.parentElement;
        if (!parent) continue;

        const area = rect.width * rect.height;
        if (area > bestArea) {
            bestArea = area;
            bestHost = parent;
        }
    }
    return bestHost;
}

export function clearStatsHud() {
    document.querySelectorAll(`[${HUD_ATTR}]`).forEach(el => el.remove());
}

export async function updateStatsHud(connections: Iterable<StatsConnectionLike>) {
    let activeConn: StatsConnectionLike | null = null;
    let stat: OutboundVideoStat | null = null;

    for (const conn of connections) {
        if (!conn || conn.destroyed) continue;

        let outbound = conn.stats?.rtp?.outbound;
        if (!outbound && typeof conn.getStats === "function") {
            try {
                const fetched = await conn.getStats();
                outbound = fetched?.rtp?.outbound;
            } catch {
                // Ignore transient stats errors
            }
        }

        const candidate = pickPrimaryOutboundVideo(outbound);
        if (candidate && ((candidate.resolution?.height ?? 0) > 0 || (candidate.bytesSent ?? 0) > 0)) {
            activeConn = conn;
            stat = candidate;
            break;
        }
    }

    const host = findOwnPreviewHost();
    if (!activeConn || !stat || !host) {
        clearStatsHud();
        return;
    }

    // Compute bitrate (prefer Discord's live mediaBitrate, fall back to bytesSent delta)
    let bps = Number(stat.bitrate ?? 0);
    const now = performance.now();
    const bytes = Number(stat.bytesSent ?? 0);
    const prev = prevSamples.get(activeConn);
    if (prev && bytes >= prev.bytes && now > prev.timeMs + 250) {
        const deltaBps = ((bytes - prev.bytes) * 8 * 1000) / (now - prev.timeMs);
        if (bps <= 0) bps = deltaBps;
    }
    if (bytes > 0) {
        prevSamples.set(activeConn, { bytes, timeMs: now });
    }

    const resLabel = formatResolution(stat.resolution?.width, stat.resolution?.height);
    const fps = Math.round(stat.frameRateEncode ?? stat.frameRateInput ?? 0);
    const bitrateLabel = formatBitrate(bps);
    const throttled = Boolean(stat.bandwidthLimitedResolution || stat.cpuLimitedResolution);

    // Ensure only one pill exists and sits on the current host
    document.querySelectorAll<HTMLElement>(`[${HUD_ATTR}]`).forEach(el => {
        if (el.parentElement !== host) el.remove();
    });

    if (getComputedStyle(host).position === "static") {
        host.style.position = "relative";
    }

    let pill = host.querySelector<HTMLElement>(`:scope > [${HUD_ATTR}]`);
    if (!pill) {
        pill = document.createElement("div");
        pill.setAttribute(HUD_ATTR, "1");
        Object.assign(pill.style, {
            position: "absolute",
            top: "8px",
            left: "8px",
            zIndex: "20",
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            padding: "3px 8px",
            borderRadius: "6px",
            background: "rgba(17, 18, 20, 0.78)",
            backdropFilter: "blur(6px)",
            color: "#f2f3f5",
            fontSize: "11px",
            fontWeight: "600",
            lineHeight: "1.3",
            fontFamily: "var(--font-code, ui-monospace, SFMono-Regular, Menlo, monospace)",
            fontVariantNumeric: "tabular-nums",
            letterSpacing: "0.01em",
            pointerEvents: "none",
            userSelect: "none",
            boxShadow: "0 1px 4px rgba(0, 0, 0, 0.35)"
        });
        host.appendChild(pill);
    }

    const dotColor = throttled ? "#f0b232" : "#23a55a";
    const text = `${resLabel} · ${fps > 0 ? `${fps}fps` : "--"} · ${bitrateLabel}`;

    pill.replaceChildren();
    const dot = document.createElement("span");
    Object.assign(dot.style, {
        width: "6px",
        height: "6px",
        borderRadius: "50%",
        background: dotColor,
        flexShrink: "0"
    });
    const label = document.createElement("span");
    label.textContent = text;
    pill.append(dot, label);
}
