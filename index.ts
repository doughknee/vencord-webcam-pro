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
import {
    FluxDispatcher,
    MediaEngineStore,
    PopoutWindowStore,
    React,
    SelectedChannelStore,
    showToast,
    StreamerModeStore,
    UserStore,
    VoiceStateStore
} from "@webpack/common";

import type { AmaranConfig, AmaranStatusResult } from "./amaranClient";
import { openCameraCheckModal } from "./CameraCheckModal";
import {
    createQuickAccessButton,
    createUserContextPatch,
    createVideoDeviceContextPatch,
    WebcamProMenuActions
} from "./ContextMenu";
import type { ObsConfig, ObsLiveStatus, ObsSnapshot } from "./obsClient";
import { createAmaranStatusComponent, createObsPickersComponent, makeSectionHeader } from "./SettingsUI";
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
const liveIndicatorListeners = new Set<() => void>();

let isRunning = false;
let lastAppliedQuality: Record<string, unknown> | null = null;
let updateTimer: number | null = null;
let reloadTimer: number | null = null;
let statsInterval: number | null = null;
let statsTickInFlight = false;

// OBS & Amaran runtime state
let obsSnapshot: ObsSnapshot | null = null;
let obsLiveStatus: ObsLiveStatus | null = null;
let obsRefreshInFlight = false;
let lastObsRefreshMs = 0;
let obsLiveInterval: number | null = null;
let obsLiveTickInFlight = false;
let lastCamActiveInVoice = false;
let lastMuteSyncActive = false;
let lastDiscordSelfMute: boolean | null = null;
let startedVirtualCamByPlugin = false;
let streamerModeEnabledByPlugin = false;
let sceneBeforeMute: string | null = null;
let camTransitionSeq = 0;

let amaranStatus: AmaranStatusResult | null = null;
let amaranRefreshInFlight = false;
let lastAmaranRefreshMs = 0;
let turnedOnAmaranByPlugin = false;
let voiceSyncRunning = false;
let voiceSyncPending = false;
let amaranSyncRunning = false;
let amaranSyncPending = false;
let lastObsAutoLaunchMs = 0;
let lastOnAirKey = "";
let onAirHeartbeatInterval: number | null = null;

function notifyLiveIndicatorListeners() {
    for (const cb of liveIndicatorListeners) {
        try { cb(); } catch { /* ignore */ }
    }
}

function getAllDocuments(): Document[] {
    const docs: Document[] = [document];
    try {
        const keys = PopoutWindowStore?.getWindowKeys?.() ?? [];
        for (const key of keys) {
            const win = PopoutWindowStore?.getWindow?.(key);
            if (win && !win.closed && win.document && !docs.includes(win.document)) {
                docs.push(win.document);
            }
        }
    } catch {
        // Ignore popout store access errors
    }
    return docs;
}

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
    const docs = getAllDocuments();

    if (!isRunning) {
        for (const doc of docs) {
            try { doc.getElementById(STYLE_ID)?.remove(); } catch { /* ignore */ }
        }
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

    const css = transform
        ? `[class^="mirror_"], [class*=" mirror_"] { transform: ${transform} !important; }`
        : "";

    for (const doc of docs) {
        try {
            let styleEl = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
            if (!css) {
                styleEl?.remove();
                continue;
            }
            if (!styleEl) {
                styleEl = doc.createElement("style");
                styleEl.id = STYLE_ID;
                doc.head.appendChild(styleEl);
            }
            if (styleEl.textContent !== css) {
                styleEl.textContent = css;
            }
        } catch {
            // Ignore closed popouts
        }
    }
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
        clearStatsHud(getAllDocuments());
        return;
    }

    if (statsInterval === null) {
        statsInterval = window.setInterval(() => {
            const docs = getAllDocuments();
            if (!isRunning || !settings.store.showStatsOverlay) {
                clearStatsHud(docs);
                return;
            }
            pruneDestroyedConnections();
            if (activeConnections.size === 0) {
                clearStatsHud(docs);
                return;
            }
            if (statsTickInFlight) return;
            statsTickInFlight = true;
            void updateStatsHud(activeConnections, docs).finally(() => {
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

function getAmaranConfig(): AmaranConfig {
    return {
        port: Number(settings.store.amaranPort) || 7779
    };
}

async function refreshAmaranStatus(force = false): Promise<AmaranStatusResult | null> {
    if (!isRunning || !settings.store.amaranEnabled || !Native?.amaranGetStatus) return null;
    const now = Date.now();
    if (!force && (amaranRefreshInFlight || now - lastAmaranRefreshMs < 2000)) {
        return amaranStatus;
    }

    amaranRefreshInFlight = true;
    lastAmaranRefreshMs = now;
    try {
        const res = await Native.amaranGetStatus(getAmaranConfig(), force);
        amaranStatus = res;
        return res;
    } catch (err) {
        amaranStatus = { ok: false, error: err instanceof Error ? err.message : String(err) };
        return amaranStatus;
    } finally {
        amaranRefreshInFlight = false;
    }
}

async function applyObsLandingPreset(mode: "auto" | "warn", expectedSeq?: number): Promise<boolean> {
    if (!isRunning || !settings.store.obsEnabled || !Native) return false;
    const targetColl = (settings.store.obsLandingCollection ?? "").trim();
    const targetScene = (settings.store.obsLandingScene ?? "").trim();
    if (!targetColl && !targetScene) return false;

    const cfg = getObsConfig();
    const snap = await refreshObsSnapshot(true);
    if (!snap?.ok) return false;
    if (expectedSeq !== undefined && expectedSeq !== camTransitionSeq) return false;

    const collMismatch = Boolean(targetColl && snap.currentCollection && snap.currentCollection !== targetColl);
    const sceneMismatch = Boolean(targetScene && snap.currentScene && snap.currentScene !== targetScene);
    if (!collMismatch && !sceneMismatch) return false;

    if (snap.recording || snap.streaming) {
        if (collMismatch) {
            showToast({
                text: `OBS is ${snap.streaming ? "live" : "recording"} on "${snap.currentCollection}" - Call Guard skipped collection switch.`,
                variant: "default",
                duration: 5000
            });
        }
        return false;
    }

    if (mode === "warn") {
        const where = collMismatch
            ? `collection "${snap.currentCollection}" (expected "${targetColl}")`
            : `scene "${snap.currentScene}" (expected "${targetScene}")`;
        showToast({
            text: `Call Guard: OBS is on ${where}.`,
            variant: "default",
            duration: 6000
        });
        return false;
    }

    let switchedCollection = false;
    if (collMismatch && Native.obsSwitchCollection) {
        const res = await Native.obsSwitchCollection(cfg, targetColl).catch(() => ({ ok: false, changed: false }));
        if (!res.ok) return false;
        switchedCollection = Boolean(res.changed);
        if (switchedCollection) {
            // OBS needs ~1.2s to load sources in the new collection before switching scenes or starting Virtual Cam
            await new Promise(r => window.setTimeout(r, 1200));
            if (!isRunning || (expectedSeq !== undefined && expectedSeq !== camTransitionSeq)) return true;
        }
    }

    let switchedScene = false;
    if (targetScene && (switchedCollection || sceneMismatch) && Native.obsSwitchScene) {
        const sceneRes = await Native.obsSwitchScene(cfg, targetScene).catch(() => ({ ok: false }));
        switchedScene = Boolean(sceneRes?.ok);
    }

    void refreshObsSnapshot(true);
    if (switchedCollection || switchedScene) {
        showToast({
            text: `Call Guard applied: ${[switchedCollection ? targetColl : "", switchedScene ? targetScene : ""].filter(Boolean).join(" -> ")}`,
            variant: "success",
            duration: 4000
        });
    }
    return switchedCollection;
}

function pushOnAirWebhook(force = false) {
    const url = (settings.store.onAirWebhookUrl ?? "").trim();
    if (!isRunning || !url || !Native?.sendOnAirWebhook) return;

    const discordCam = isCamActiveInVoice();
    const payload = {
        source: "webcam_pro" as const,
        discord_cam: discordCam
    };

    const key = JSON.stringify(payload);
    if (!force && key === lastOnAirKey) return;
    lastOnAirKey = key;

    void Native.sendOnAirWebhook(url, payload).catch(() => {});

    if (discordCam && onAirHeartbeatInterval === null) {
        onAirHeartbeatInterval = window.setInterval(() => {
            if (!isRunning || !(settings.store.onAirWebhookUrl ?? "").trim()) {
                if (onAirHeartbeatInterval !== null) {
                    window.clearInterval(onAirHeartbeatInterval);
                    onAirHeartbeatInterval = null;
                }
                return;
            }
            pushOnAirWebhook(true);
        }, 25_000);
    } else if (!discordCam && onAirHeartbeatInterval !== null) {
        window.clearInterval(onAirHeartbeatInterval);
        onAirHeartbeatInterval = null;
    }
}

function applyObsLiveStatusSideEffects(next: ObsLiveStatus) {
    const prevKey = obsLiveStatus
        ? `${obsLiveStatus.ok}|${obsLiveStatus.recording}|${obsLiveStatus.recordPaused}|${obsLiveStatus.streaming}`
        : "";
    const nextKey = `${next.ok}|${next.recording}|${next.recordPaused}|${next.streaming}`;
    obsLiveStatus = next;

    if (prevKey !== nextKey) {
        notifyLiveIndicatorListeners();
    }

    // Opt-in Auto Streamer Mode (strictly OFF by default; fail closed on OBS disconnect so we never drop protection mid-stream)
    if (settings.store.obsAutoStreamerMode && next.ok) {
        const isLive = Boolean(next.streaming);
        const currentlyInStreamerMode = Boolean(StreamerModeStore?.enabled);

        if (isLive && !currentlyInStreamerMode) {
            streamerModeEnabledByPlugin = true;
            FluxDispatcher.dispatch({
                type: "STREAMER_MODE_UPDATE",
                key: "enabled",
                value: true
            });
        } else if (!isLive && streamerModeEnabledByPlugin) {
            streamerModeEnabledByPlugin = false;
            FluxDispatcher.dispatch({
                type: "STREAMER_MODE_UPDATE",
                key: "enabled",
                value: false
            });
        }
    }
}

async function pollObsLiveStatus() {
    if (!isRunning || !settings.store.obsEnabled || !Native?.obsGetLiveStatus) return;
    if (obsLiveTickInFlight) return;
    obsLiveTickInFlight = true;
    try {
        const status = await Native.obsGetLiveStatus(getObsConfig());
        if (isRunning) applyObsLiveStatusSideEffects(status);
    } catch {
        if (isRunning) applyObsLiveStatusSideEffects({ ok: false });
    } finally {
        obsLiveTickInFlight = false;
    }
}

function syncObsLivePolling() {
    const needsPoll = isRunning
        && settings.store.obsEnabled
        && (settings.store.obsRecordingIndicator || settings.store.obsAutoStreamerMode);

    if (!needsPoll) {
        if (obsLiveInterval !== null) {
            window.clearInterval(obsLiveInterval);
            obsLiveInterval = null;
        }
        if (obsLiveStatus !== null) {
            obsLiveStatus = null;
            notifyLiveIndicatorListeners();
        }
        return;
    }

    if (obsLiveInterval === null) {
        void pollObsLiveStatus();
        obsLiveInterval = window.setInterval(() => {
            void pollObsLiveStatus();
        }, 5000);
    }
}

async function refreshObsSnapshot(force = false): Promise<ObsSnapshot | null> {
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
        applyObsLiveStatusSideEffects({
            ok: snap.ok,
            virtualCamActive: snap.virtualCamActive,
            recording: snap.recording,
            recordPaused: snap.recordPaused,
            streaming: snap.streaming,
            replayBufferActive: snap.replayBufferActive,
            error: snap.error
        });
        return snap;
    } catch (err) {
        obsSnapshot = { ok: false, error: err instanceof Error ? err.message : String(err) };
        return obsSnapshot;
    } finally {
        obsRefreshInFlight = false;
    }
}

function isCamActiveInVoice(): boolean {
    if (!SelectedChannelStore?.getVoiceChannelId?.()) return false;
    if (MediaEngineStore?.isVideoEnabled?.()) return true;
    try {
        const meId = UserStore?.getCurrentUser?.()?.id;
        if (meId) {
            const vs = VoiceStateStore?.getVoiceStateForUser?.(meId) as { selfVideo?: boolean; } | undefined;
            if (vs?.selfVideo) return true;
        }
    } catch {
        // Ignore store access errors
    }
    return false;
}

async function reconcileAmaranWithCamera() {
    if (amaranSyncRunning) {
        amaranSyncPending = true;
        return;
    }
    amaranSyncRunning = true;
    try {
        do {
            amaranSyncPending = false;
            if (!isRunning || !settings.store.amaranEnabled || !settings.store.amaranAutoSync || !Native?.amaranGetStatus || !Native?.amaranSetState || !Native?.amaranSetPower) {
                break;
            }
            const wantOn = isCamActiveInVoice();
            const amCfg = getAmaranConfig();

            if (wantOn && !turnedOnAmaranByPlugin) {
                const st = await Native.amaranGetStatus(amCfg, false).catch(() => null);
                if (!isRunning) break;
                if (st) amaranStatus = st;
                // Re-check camera state after async status probe
                if (!isCamActiveInVoice()) continue;
                if (st?.ok && st.connected && st.on === false) {
                    const targetPct = Number(settings.store.amaranCallBrightness) || 35;
                    const next = await Native.amaranSetState(amCfg, true, targetPct).catch(() => null);
                    if (next?.ok) {
                        amaranStatus = next;
                        turnedOnAmaranByPlugin = true;
                        logger.info(`Turned Amaran keylight ON at ${targetPct}% for call.`);
                        // If camera turned off while turning on, loop once more to shut down cleanly
                        if (!isCamActiveInVoice()) amaranSyncPending = true;
                    }
                }
            } else if (!wantOn && turnedOnAmaranByPlugin) {
                // Never turn off keylight if OBS is recording/streaming (or cannot verify when OBS is enabled)
                if (settings.store.obsEnabled && Native.obsGetLiveStatus) {
                    const live = await Native.obsGetLiveStatus(getObsConfig()).catch(() => null);
                    if (!isRunning) break;
                    if (isCamActiveInVoice()) continue;
                    if (live?.ok && (live.recording || live.streaming)) {
                        turnedOnAmaranByPlugin = false;
                        logger.info("Kept Amaran keylight ON because OBS is recording/streaming.");
                        continue;
                    }
                }
                if (isCamActiveInVoice()) continue;
                turnedOnAmaranByPlugin = false;
                const next = await Native.amaranSetPower(amCfg, false).catch(() => null);
                if (next?.ok) amaranStatus = next;
            }
        } while (amaranSyncPending && isRunning);
    } finally {
        amaranSyncRunning = false;
    }
}

async function handleDiscordVoiceStateChange() {
    if (!isRunning || !Native) return;

    // Report Discord cam transitions to optional LAN On-Air webhook (even if OBS/Amaran are off)
    if ((settings.store.onAirWebhookUrl ?? "").trim()) {
        pushOnAirWebhook(false);
    }

    if (!settings.store.obsEnabled && !settings.store.amaranEnabled) return;

    // Trigger serialized Amaran reconciliation independently so it never blocks or races OBS
    if (settings.store.amaranEnabled && settings.store.amaranAutoSync) {
        void reconcileAmaranWithCamera();
    }

    if (!settings.store.obsEnabled) return;

    // Serialize OBS voice/mute/cam transitions so an older async handler can never apply stale selfMute state
    if (voiceSyncRunning) {
        voiceSyncPending = true;
        return;
    }
    voiceSyncRunning = true;
    try {
        do {
            voiceSyncPending = false;
            if (!isRunning || !settings.store.obsEnabled || !Native) break;

            const camActiveInVoice = isCamActiveInVoice();
            const cfg = getObsConfig();

            // 1. OBS Client Call Guard + Auto Virtual Camera
            if (camActiveInVoice !== lastCamActiveInVoice) {
                lastCamActiveInVoice = camActiveInVoice;
                const seq = ++camTransitionSeq;

                if (camActiveInVoice) {
                    const landingMode = settings.store.obsLandingMode;
                    if (landingMode === "auto" || landingMode === "warn") {
                        await applyObsLandingPreset(landingMode, seq);
                        if (!isRunning || seq !== camTransitionSeq) continue;
                    }

                    if (settings.store.obsAutoVirtualCam && isCamActiveInVoice()) {
                        const camName = (getDiscordSelectedCameraName() ?? "").toLowerCase();
                        if (camName.includes("obs")) {
                            const res = await Native.obsSetVirtualCam(cfg, true).catch(() => ({ ok: false, changed: false }));
                            if (res.ok && res.changed) {
                                startedVirtualCamByPlugin = true;
                                logger.info("Started OBS Virtual Camera automatically.");
                                void refreshObsSnapshot(true);
                            } else if (!res.ok && settings.store.obsAutoLaunch && Native.obsLaunchMinimized) {
                                const errMsg = String(("error" in res ? res.error : "") ?? "").toLowerCase();
                                const isAuthErr = errMsg.includes("password") || errMsg.includes("authentication") || errMsg.includes("4009");
                                const now = Date.now();
                                if (!isAuthErr && now - lastObsAutoLaunchMs > 15_000) {
                                    lastObsAutoLaunchMs = now;
                                    const landingColl = (settings.store.obsLandingCollection ?? "").trim() || undefined;
                                    const landingScene = (settings.store.obsLandingScene ?? "").trim() || undefined;
                                    const launched = await Native.obsLaunchMinimized(landingColl, landingScene).catch(() => ({ ok: false }));
                                    if (launched.ok) {
                                        startedVirtualCamByPlugin = true;
                                        showToast({ text: "Launching OBS minimized with Virtual Camera...", variant: "default" });
                                        window.setTimeout(() => void refreshObsSnapshot(true), 4000);
                                    }
                                }
                            }
                        }
                    }
                } else if (settings.store.obsAutoVirtualCam && startedVirtualCamByPlugin) {
                    startedVirtualCamByPlugin = false;
                    await Native.obsSetVirtualCam(cfg, false).catch(() => {});
                    logger.info("Stopped OBS Virtual Camera automatically.");
                    void refreshObsSnapshot(true);
                }
            }

            // Re-read fresh mute/deafen/voice state AFTER any async OBS operations above
            if (!isRunning || !settings.store.obsEnabled) break;
            const inVoice = Boolean(SelectedChannelStore?.getVoiceChannelId?.());
            const selfMute = Boolean(MediaEngineStore?.isSelfMute?.());
            const selfDeaf = Boolean(MediaEngineStore?.isSelfDeaf?.());

            // 2. OBS Mic Mute Sync (syncs Discord Self-Mute -> chosen OBS audio input)
            const micInput = (settings.store.obsMicSyncInput ?? "").trim();
            if (micInput && inVoice) {
                const effectiveMute = selfMute || selfDeaf;
                if (lastDiscordSelfMute !== effectiveMute) {
                    lastDiscordSelfMute = effectiveMute;
                    await Native.obsSetInputMute(cfg, micInput, effectiveMute).catch(() => {});
                }
            } else if (!inVoice) {
                lastDiscordSelfMute = null;
            }

            // 3. Mute / Deafen -> OBS scene or filter sync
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
        } while (voiceSyncPending && isRunning);
    } finally {
        voiceSyncRunning = false;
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
        getDiscordSelectedCameraName,
        amaran: settings.store.amaranEnabled && Native?.amaranGetStatus
            ? {
                getStatus: () => refreshAmaranStatus(true),
                setPower: async on => {
                    if (!Native?.amaranSetPower) return null;
                    const res = await Native.amaranSetPower(getAmaranConfig(), on).catch(() => null);
                    if (res?.ok) {
                        amaranStatus = res;
                        if (!on) turnedOnAmaranByPlugin = false;
                    }
                    return res;
                },
                setBrightness: async percent => {
                    if (!Native?.amaranSetBrightness) return null;
                    const res = await Native.amaranSetBrightness(getAmaranConfig(), percent).catch(() => null);
                    if (res?.ok) amaranStatus = res;
                    return res;
                }
            }
            : undefined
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
    return `${Math.round(kbps / 1000)}M`;
}

function formatBitrateValue(kbps: number): string {
    return `${Math.round(kbps)} kbps`;
}

const VideoQualityHeader = makeSectionHeader("Video Quality", "Lock outbound webcam resolution, FPS, and bitrate (screen shares are untouched).");
const PreviewControlsHeader = makeSectionHeader("Preview & Quick Controls", "Local-only preview flipping, stats HUD, and shortcut visibility.");
const ObsStudioHeader = makeSectionHeader("OBS Studio (WebSocket v5)", "Requires OBS Studio 28+ with Tools -> WebSocket Server Settings enabled.");
const KeylightHeader = makeSectionHeader("Keylight (Amaran / Local HTTP)", "Optional sync with a local amaran-pc HTTP daemon on 127.0.0.1.");
const UpdatesHeader = makeSectionHeader("Updates", "Optional background fast-forward updates from GitHub.");

const ObsPickersPanel = createObsPickersComponent({
    getSnapshot: () => obsSnapshot,
    refreshSnapshot: () => refreshObsSnapshot(true),
    testConnection: async () => (Native?.obsTestConnection ? Native.obsTestConnection(getObsConfig()) : null),
    getValues: () => ({
        landingCollection: settings.store.obsLandingCollection || "",
        landingScene: settings.store.obsLandingScene || "",
        muteScene: settings.store.obsMuteScene || "",
        muteFilterSource: settings.store.obsMuteFilterSource || "",
        muteFilterName: settings.store.obsMuteFilterName || "",
        micSyncInput: settings.store.obsMicSyncInput || "",
        hideHelperScenes: settings.store.obsHideHelperScenes
    }),
    setLandingCollection: val => { settings.store.obsLandingCollection = val; },
    setLandingScene: val => { settings.store.obsLandingScene = val; },
    setMuteScene: val => { settings.store.obsMuteScene = val; },
    setMuteFilter: (source, filter) => {
        settings.store.obsMuteFilterSource = source;
        settings.store.obsMuteFilterName = filter;
    },
    setMicSyncInput: val => { settings.store.obsMicSyncInput = val; }
});

const AmaranStatusPanel = createAmaranStatusComponent({
    getStatus: async refresh => (Native?.amaranGetStatus ? Native.amaranGetStatus(getAmaranConfig(), refresh) : null)
});

const settings = definePluginSettings({
    // --- VIDEO QUALITY ---
    sectionQuality: {
        type: OptionType.COMPONENT,
        component: VideoQualityHeader
    },
    forceQuality: {
        type: OptionType.BOOLEAN,
        displayName: "Force Max Webcam Quality",
        description: "Lock your webcam resolution, FPS, and bitrate floor so Discord stops dropping quality mid-call.",
        default: true,
        onChange: () => refreshActiveConnections()
    },
    resolution: {
        type: OptionType.SELECT,
        displayName: "Webcam Resolution",
        description: "Target capture and encode resolution for your webcam.",
        disabled() { return !this.store.forceQuality; },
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
        disabled() { return !this.store.forceQuality; },
        options: [
            { label: "30 FPS", value: 30, default: true },
            { label: "60 FPS", value: 60 }
        ],
        onChange: () => refreshActiveConnections()
    },
    minBitrateKbps: {
        type: OptionType.SLIDER,
        displayName: "Minimum Bitrate",
        description: "Lowest bitrate Discord is allowed to drop your webcam to (stock Discord floor is 150 kbps; clamped to Max Bitrate).",
        disabled() { return !this.store.forceQuality; },
        markers: [1000, 2000, 3000, 4000, 5000],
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
        displayName: "Maximum Bitrate",
        description: "Target and ceiling bitrate for your webcam (stock Discord max is 2500 kbps).",
        disabled() { return !this.store.forceQuality; },
        markers: [2000, 4000, 6000, 8000, 10000],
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
        disabled() { return !this.store.forceQuality; },
        default: true,
        onChange: () => refreshActiveConnections()
    },

    // --- PREVIEW & CONTROLS ---
    sectionPreview: {
        type: OptionType.COMPONENT,
        component: PreviewControlsHeader
    },
    flipHorizontal: {
        type: OptionType.BOOLEAN,
        displayName: "Flip Own Preview Horizontally (Un-Mirror)",
        description: "Un-mirrors your own webcam preview (including Popout call windows) so you see yourself as others do. Local only.",
        default: true,
        onChange: () => updatePreviewFlipCss()
    },
    flipVertical: {
        type: OptionType.BOOLEAN,
        displayName: "Flip Own Preview Vertically",
        description: "Flips your own webcam preview upside down (including Popout call windows). Local only.",
        default: false,
        onChange: () => updatePreviewFlipCss()
    },
    showStatsOverlay: {
        type: OptionType.BOOLEAN,
        displayName: "Show Live Stats Pill on Preview",
        description: "Displays a live resolution, FPS, and bitrate badge on your own webcam preview during calls.",
        default: true,
        onChange: () => syncStatsPolling()
    },
    showPanelButton: {
        type: OptionType.BOOLEAN,
        displayName: "Show Bottom-Panel Quick Access Button",
        description: "Shows the WebcamPro quick-access button next to Mute & Deafen (left-click: quick menu, right-click: Camera Check).",
        default: true
    },
    showVideoButtonMenu: {
        type: OptionType.BOOLEAN,
        displayName: "Show Right-Click Menu on Video Button",
        description: "Adds the WebcamPro submenu to Discord's Camera / Video button menu in calls (does not affect right-clicking your video preview tile).",
        default: true
    },

    // --- OBS STUDIO ---
    sectionObs: {
        type: OptionType.COMPONENT,
        component: ObsStudioHeader
    },
    obsEnabled: {
        type: OptionType.BOOLEAN,
        displayName: "Enable OBS WebSocket Integration",
        description: "Connect to OBS Studio for Virtual Camera automation, live scene/source/filter switching, recording/replay controls, and Mute/Deafen sync.",
        default: false,
        onChange: (val: boolean) => {
            if (val) void refreshObsSnapshot(true);
            else obsSnapshot = null;
            syncObsLivePolling();
        }
    },
    obsHost: {
        type: OptionType.STRING,
        displayName: "OBS WebSocket Host",
        description: "Localhost or private LAN IP running OBS WebSocket v5.",
        hidden() { return !this.store.obsEnabled; },
        default: "127.0.0.1",
        placeholder: "127.0.0.1"
    },
    obsPort: {
        type: OptionType.NUMBER,
        displayName: "OBS WebSocket Port",
        description: "OBS WebSocket port (default 4455).",
        hidden() { return !this.store.obsEnabled; },
        default: 4455,
        min: 1,
        max: 65535
    },
    obsPassword: {
        type: OptionType.STRING,
        displayName: "OBS WebSocket Password",
        description: "Password from OBS -> Tools -> WebSocket Server Settings -> Show Connect Info (leave blank if auth is off).",
        hidden() { return !this.store.obsEnabled; },
        default: "",
        placeholder: "Optional password"
    },
    obsPickers: {
        type: OptionType.COMPONENT,
        hidden() { return !this.store.obsEnabled; },
        component: ObsPickersPanel
    },
    obsAutoVirtualCam: {
        type: OptionType.BOOLEAN,
        displayName: "Auto Start/Stop OBS Virtual Camera",
        description: "Starts OBS Virtual Camera when your Discord cam turns on (only if OBS Virtual Camera is selected) and stops it when you turn off cam or leave.",
        hidden() { return !this.store.obsEnabled; },
        default: true
    },
    obsAutoLaunch: {
        type: OptionType.BOOLEAN,
        displayName: "Auto-Launch OBS Minimized if Not Running",
        description: "If OBS isn't running when you turn on OBS Virtual Camera in Discord, silently launch OBS minimized to tray with Virtual Camera active.",
        hidden() { return !this.store.obsEnabled; },
        default: false
    },
    obsRecordingIndicator: {
        type: OptionType.BOOLEAN,
        displayName: "Show Recording / Live Dot on Bottom-Panel Button",
        description: "Displays a live red (or amber paused) status dot on the WebcamPro button whenever OBS is recording or streaming.",
        hidden() { return !this.store.obsEnabled; },
        default: true,
        onChange: () => syncObsLivePolling()
    },
    obsReplayOpenFolder: {
        type: OptionType.BOOLEAN,
        displayName: "Reveal Saved Replay Clip in Explorer",
        description: "When clicking 'Save Replay Clip' in the quick menu, highlight the saved clip in File Explorer (path is always copied to clipboard).",
        hidden() { return !this.store.obsEnabled; },
        default: true
    },
    obsSyncTrigger: {
        type: OptionType.SELECT,
        displayName: "Mute / Deafen Sync Trigger",
        description: "When to apply the Mute / Deafen Scene and Filter chosen above.",
        hidden() { return !this.store.obsEnabled; },
        options: [
            { label: "Off", value: "off", default: true },
            { label: "On Deafen Only", value: "deafen" },
            { label: "On Mute or Deafen", value: "mute_or_deafen" }
        ]
    },
    obsAutoStreamerMode: {
        type: OptionType.BOOLEAN,
        displayName: "Auto-Enable Discord Streamer Mode When OBS Goes Live",
        description: "Automatically turns on Discord Streamer Mode while OBS is streaming and restores it when the stream stops.",
        hidden() { return !this.store.obsEnabled; },
        default: false,
        onChange: () => syncObsLivePolling()
    },
    obsHideHelperScenes: {
        type: OptionType.BOOLEAN,
        displayName: "Hide Nested [BASE] / [KIT] Helper Scenes",
        description: "Hides utility scenes prefixed with [BASE], [KIT], or _BASE from scene pickers while still surfacing their nested filters.",
        hidden() { return !this.store.obsEnabled; },
        default: true
    },
    obsLandingMode: {
        type: OptionType.SELECT,
        displayName: "Call Guard Mode (Landing Collection / Scene)",
        description: "Protects calls from starting on the wrong OBS Scene Collection or scene (collection switching is always blocked while recording/live).",
        hidden() { return !this.store.obsEnabled; },
        options: [
            { label: "Off", value: "off", default: true },
            { label: "Warn Only (Toast if wrong collection/scene)", value: "warn" },
            { label: "Auto-Switch on Cam On", value: "auto" }
        ]
    },
    // Backed by ObsPickersPanel dropdowns (hidden raw string storage)
    obsLandingCollection: {
        type: OptionType.STRING,
        description: "Backed by OBS pickers panel",
        hidden: true,
        default: ""
    },
    obsLandingScene: {
        type: OptionType.STRING,
        description: "Backed by OBS pickers panel",
        hidden: true,
        default: ""
    },
    obsMuteScene: {
        type: OptionType.STRING,
        description: "Backed by OBS pickers panel",
        hidden: true,
        default: ""
    },
    obsMuteFilterSource: {
        type: OptionType.STRING,
        description: "Backed by OBS pickers panel",
        hidden: true,
        default: ""
    },
    obsMuteFilterName: {
        type: OptionType.STRING,
        description: "Backed by OBS pickers panel",
        hidden: true,
        default: ""
    },
    obsMicSyncInput: {
        type: OptionType.STRING,
        description: "Backed by OBS pickers panel",
        hidden: true,
        default: ""
    },

    // --- KEYLIGHT (AMARAN) ---
    sectionKeylight: {
        type: OptionType.COMPONENT,
        component: KeylightHeader
    },
    amaranEnabled: {
        type: OptionType.BOOLEAN,
        displayName: "Enable Local Amaran Keylight Control",
        description: "Connect to a local amaran-pc HTTP daemon on 127.0.0.1 for auto-keylight on cam-on, quick brightness presets, and a live dimmer in Camera Check.",
        default: false,
        onChange: (val: boolean) => {
            if (val) void refreshAmaranStatus(true);
            else amaranStatus = null;
        }
    },
    amaranPort: {
        type: OptionType.NUMBER,
        displayName: "Amaran Daemon Port",
        description: "Localhost port for amaran-pc (default 7779).",
        hidden() { return !this.store.amaranEnabled; },
        default: 7779,
        min: 1,
        max: 65535
    },
    amaranStatusPanel: {
        type: OptionType.COMPONENT,
        hidden() { return !this.store.amaranEnabled; },
        component: AmaranStatusPanel
    },
    amaranAutoSync: {
        type: OptionType.BOOLEAN,
        displayName: "Auto Turn Keylight On/Off With Camera",
        description: "Turns your keylight ON at your call preset when Discord cam starts (if currently off), and turns it OFF on cam-off only if WebcamPro turned it on and OBS isn't recording.",
        hidden() { return !this.store.amaranEnabled; },
        default: true
    },
    amaranCallBrightness: {
        type: OptionType.SLIDER,
        displayName: "Call Keylight Brightness (%)",
        description: "Target brightness percentage when WebcamPro turns on your keylight automatically.",
        hidden() { return !this.store.amaranEnabled; },
        markers: [10, 25, 35, 50, 75, 100],
        default: 35,
        stickToMarkers: false,
        componentProps: {
            onMarkerRender: (v: number) => `${Math.round(v)}%`,
            onValueRender: (v: number) => `${Math.round(v)}%`
        }
    },
    onAirWebhookUrl: {
        type: OptionType.STRING,
        displayName: "On-Air Tally LAN Webhook URL (Optional)",
        description: "Optional Home Assistant / LAN webhook (localhost or private IP only) to report Discord camera on/off to an On-Air tally lamp.",
        default: "",
        placeholder: "http://10.205.0.81:8123/api/webhook/on_air_tally_update",
        onChange: () => {
            lastOnAirKey = "";
            pushOnAirWebhook(true);
        }
    },

    // --- UPDATES ---
    sectionUpdates: {
        type: OptionType.COMPONENT,
        component: UpdatesHeader
    },
    autoUpdate: {
        type: OptionType.BOOLEAN,
        displayName: "Auto-Update on Discord Launch (Opt-In)",
        description: "Silently checks GitHub for fast-forward WebcamPro updates when Discord opens and rebuilds in the background (skips dirty or diverged checkouts).",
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
        obsRecordingIndicator: settings.store.obsRecordingIndicator,
        obsHideHelperScenes: settings.store.obsHideHelperScenes,
        obsLandingCollection: settings.store.obsLandingCollection || "",
        obsLandingScene: settings.store.obsLandingScene || "",
        obsSnapshot,
        obsLiveStatus,
        amaranEnabled: settings.store.amaranEnabled,
        amaranStatus
    }),
    subscribeLiveIndicator: cb => {
        liveIndicatorListeners.add(cb);
        return () => liveIndicatorListeners.delete(cb);
    },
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
    obsLaunch: onUpdated => {
        if (!Native?.obsLaunchMinimized) return;
        const landingColl = (settings.store.obsLandingCollection ?? "").trim() || undefined;
        const landingScene = (settings.store.obsLandingScene ?? "").trim() || undefined;
        void Native.obsLaunchMinimized(landingColl, landingScene).then(res => {
            if (res.ok) {
                showToast({ text: "Launching OBS minimized with Virtual Camera...", variant: "success" });
                window.setTimeout(() => void refreshObsSnapshot(true).then(() => onUpdated?.()), 4000);
            } else {
                showToast({ text: `Could not launch OBS: ${res.error ?? "failed"}`, variant: "critical", duration: 6000 });
            }
        });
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
    obsToggleRecord: onUpdated => {
        if (!Native?.obsToggleRecord) return;
        void Native.obsToggleRecord(getObsConfig()).then(res => {
            if (res.ok) {
                showToast({ text: `OBS Recording ${res.active ? "started" : "stopped"}.`, variant: "success" });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `OBS Recording error: ${res.error ?? "failed"}`, variant: "critical" });
            }
        });
    },
    obsToggleRecordPause: onUpdated => {
        if (!Native?.obsToggleRecordPause) return;
        void Native.obsToggleRecordPause(getObsConfig()).then(res => {
            if (res.ok) {
                showToast({ text: `OBS Recording ${res.active ? "paused" : "resumed"}.`, variant: "success" });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `OBS Pause error: ${res.error ?? "failed"}`, variant: "critical" });
            }
        });
    },
    obsSaveReplay: onUpdated => {
        if (!Native?.obsSaveReplay) return;
        void Native.obsSaveReplay(getObsConfig(), settings.store.obsReplayOpenFolder).then(res => {
            if (res.ok) {
                const fileName = res.savedPath ? res.savedPath.split(/[\\/]/).pop() : "";
                showToast({
                    text: fileName
                        ? `Replay saved (${fileName}) - path copied to clipboard.`
                        : "OBS Replay Buffer clip saved.",
                    variant: "success",
                    duration: 5000
                });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `Replay Buffer error: ${res.error ?? "is Replay Buffer active in OBS?"}`, variant: "critical", duration: 6000 });
            }
        });
    },
    obsSwitchCollection: (collectionName, onUpdated) => {
        if (!Native?.obsSwitchCollection) return;
        void Native.obsSwitchCollection(getObsConfig(), collectionName).then(res => {
            if (res.ok) {
                showToast({ text: `Switched OBS collection to "${collectionName}".`, variant: "success" });
                window.setTimeout(() => void refreshObsSnapshot(true).then(() => onUpdated?.()), 1200);
            } else {
                showToast({ text: `OBS collection switch blocked: ${res.error ?? "failed"}`, variant: "critical", duration: 5000 });
            }
        });
    },
    obsApplyLandingPreset: onUpdated => {
        void applyObsLandingPreset("auto").then(() => onUpdated?.());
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
    obsToggleSceneItem: (sceneName, sceneItemId, sourceName, nextEnabled, onUpdated) => {
        if (!Native?.obsSetSceneItemEnabled) return;
        void Native.obsSetSceneItemEnabled(getObsConfig(), sceneName, sceneItemId, nextEnabled).then(res => {
            if (res.ok) {
                showToast({ text: `OBS source "${sourceName}" ${nextEnabled ? "shown" : "hidden"}.`, variant: "success" });
                void refreshObsSnapshot(true).then(() => onUpdated?.());
            } else {
                showToast({ text: `OBS source error: ${res.error ?? "failed"}`, variant: "critical" });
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
    },
    amaranRefresh: onUpdated => {
        void refreshAmaranStatus(false).then(() => onUpdated?.());
    },
    amaranTogglePower: onUpdated => {
        if (!Native?.amaranSetPower) return;
        const nextOn = !amaranStatus?.on;
        void Native.amaranSetPower(getAmaranConfig(), nextOn).then(res => {
            if (res.ok) {
                amaranStatus = res;
                if (!nextOn) turnedOnAmaranByPlugin = false;
                showToast({ text: `Keylight turned ${nextOn ? "ON" : "OFF"}.`, variant: "success" });
                onUpdated?.();
            } else {
                showToast({ text: `Keylight error: ${res.error ?? "failed"}`, variant: "critical" });
            }
        });
    },
    amaranSetPreset: (percent, onUpdated) => {
        if (!Native?.amaranSetState) return;
        void Native.amaranSetState(getAmaranConfig(), true, percent).then(res => {
            if (res.ok) {
                amaranStatus = res;
                showToast({ text: `Keylight set to ${percent}%.`, variant: "success" });
                onUpdated?.();
            } else {
                showToast({ text: `Keylight error: ${res.error ?? "failed"}`, variant: "critical" });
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

function onPopoutWindowStoreChange() {
    // Re-apply preview flip CSS whenever a popout call window opens or closes
    updatePreviewFlipCss();
}

export default definePlugin({
    name: "WebcamPro",
    description: "Forces maximum webcam resolution, FPS, and bitrate floor to prevent random quality drops, adds local-only preview flipping (with Popout support), live stats pill, pre-call Camera Check, and optional OBS WebSocket v5 control.",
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
        lastDiscordSelfMute = null;
        startedVirtualCamByPlugin = false;
        streamerModeEnabledByPlugin = false;
        sceneBeforeMute = null;
        turnedOnAmaranByPlugin = false;
        camTransitionSeq = 0;

        updatePreviewFlipCss();
        refreshActiveConnections();
        syncStatsPolling();
        syncObsLivePolling();

        MediaEngineStore?.addChangeListener?.(onVoiceOrMediaStoreChange);
        SelectedChannelStore?.addChangeListener?.(onVoiceOrMediaStoreChange);
        VoiceStateStore?.addChangeListener?.(onVoiceOrMediaStoreChange);
        PopoutWindowStore?.addChangeListener?.(onPopoutWindowStoreChange);

        lastOnAirKey = "";
        if ((settings.store.onAirWebhookUrl ?? "").trim()) {
            pushOnAirWebhook(true);
        }

        if (settings.store.obsEnabled) {
            void refreshObsSnapshot(true);
        }
        if (settings.store.amaranEnabled) {
            void refreshAmaranStatus(false);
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
                obsConnected: Boolean(obsSnapshot?.ok),
                obsLiveStatus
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
        if (onAirHeartbeatInterval !== null) {
            window.clearInterval(onAirHeartbeatInterval);
            onAirHeartbeatInterval = null;
        }
        const hadActiveOnAir = lastOnAirKey.includes("\"discord_cam\":true");
        lastOnAirKey = "";
        const stopWebhookUrl = (settings.store.onAirWebhookUrl ?? "").trim();
        if (hadActiveOnAir && stopWebhookUrl && Native?.sendOnAirWebhook) {
            void Native.sendOnAirWebhook(stopWebhookUrl, { source: "webcam_pro", discord_cam: false }).catch(() => {});
        }
        MediaEngineStore?.removeChangeListener?.(onVoiceOrMediaStoreChange);
        SelectedChannelStore?.removeChangeListener?.(onVoiceOrMediaStoreChange);
        VoiceStateStore?.removeChangeListener?.(onVoiceOrMediaStoreChange);
        PopoutWindowStore?.removeChangeListener?.(onPopoutWindowStoreChange);

        if (streamerModeEnabledByPlugin) {
            streamerModeEnabledByPlugin = false;
            try {
                FluxDispatcher.dispatch({
                    type: "STREAMER_MODE_UPDATE",
                    key: "enabled",
                    value: false
                });
            } catch {
                // Ignore dispatcher errors during teardown
            }
        }
        obsSnapshot = null;
        obsLiveStatus = null;
        amaranStatus = null;
        startedVirtualCamByPlugin = false;
        sceneBeforeMute = null;
        turnedOnAmaranByPlugin = false;
        voiceSyncPending = false;
        amaranSyncPending = false;
        camTransitionSeq++;
        syncObsLivePolling();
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
