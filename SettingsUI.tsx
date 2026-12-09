/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { React, showToast, useEffect, useState } from "@webpack/common";

import type { AmaranStatusResult } from "./amaranClient";
import type { ObsFilterInfo, ObsSnapshot, ObsTestResult } from "./obsClient";

const HELPER_SCENE_RE = /^(\[(base|kit|helper|audio|ref)\]|_base\b)/i;

export function isHelperScene(sceneName: string): boolean {
    return HELPER_SCENE_RE.test(sceneName.trim());
}

export function formatFilterLabel(f: ObsFilterInfo): string {
    return f.viaScene ? `${f.viaScene} -> ${f.sourceName}: ${f.filterName}` : `${f.sourceName}: ${f.filterName}`;
}

export function makeSectionHeader(title: string, subtitle?: string) {
    return function WebcamProSectionHeader() {
        return (
            <div
                style={{
                    marginTop: 8,
                    paddingTop: 14,
                    borderTop: "1px solid var(--border-subtle, rgba(255,255,255,0.08))"
                }}
            >
                <div
                    style={{
                        fontSize: 12,
                        fontWeight: 700,
                        letterSpacing: "0.06em",
                        textTransform: "uppercase",
                        color: "var(--header-secondary, #b5bac1)"
                    }}
                >
                    {title}
                </div>
                {subtitle && (
                    <div
                        style={{
                            marginTop: 2,
                            fontSize: 12,
                            color: "var(--text-muted, #949ba4)"
                        }}
                    >
                        {subtitle}
                    </div>
                )}
            </div>
        );
    };
}

export interface ObsPickersProps {
    getSnapshot: () => ObsSnapshot | null;
    refreshSnapshot: () => Promise<ObsSnapshot | null>;
    testConnection: () => Promise<ObsTestResult | null>;
    getValues: () => {
        landingCollection: string;
        landingScene: string;
        muteScene: string;
        muteFilterSource: string;
        muteFilterName: string;
        micSyncInput: string;
        hideHelperScenes: boolean;
    };
    setLandingCollection: (val: string) => void;
    setLandingScene: (val: string) => void;
    setMuteScene: (val: string) => void;
    setMuteFilter: (source: string, filter: string) => void;
    setMicSyncInput: (val: string) => void;
}

export interface AmaranStatusPanelProps {
    getStatus: (refresh: boolean) => Promise<AmaranStatusResult | null>;
}

const selectStyle: React.CSSProperties = {
    width: "100%",
    background: "var(--input-background, #1e1f22)",
    color: "var(--text-normal, #f2f3f5)",
    border: "1px solid var(--border-subtle, rgba(255,255,255,0.12))",
    borderRadius: 6,
    padding: "8px 10px",
    fontSize: 13,
    outline: "none"
};

const labelStyle: React.CSSProperties = {
    fontSize: 13,
    fontWeight: 600,
    color: "var(--header-primary, #f2f3f5)",
    marginBottom: 4
};

const hintStyle: React.CSSProperties = {
    fontSize: 12,
    color: "var(--text-muted, #949ba4)",
    marginBottom: 6
};

export function createObsPickersComponent(props: ObsPickersProps) {
    return function ObsPickersPanel() {
        const init = props.getValues();
        const [snap, setSnap] = useState<ObsSnapshot | null>(() => props.getSnapshot());
        const [testing, setTesting] = useState(false);
        const [refreshing, setRefreshing] = useState(false);
        const [landingCollection, setLandingCollection] = useState(init.landingCollection);
        const [landingScene, setLandingScene] = useState(init.landingScene);
        const [muteScene, setMuteScene] = useState(init.muteScene);
        const [muteFilterKey, setMuteFilterKey] = useState(
            init.muteFilterSource && init.muteFilterName
                ? `${init.muteFilterSource}::${init.muteFilterName}`
                : ""
        );
        const [micInput, setMicInput] = useState(init.micSyncInput);

        useEffect(() => {
            let cancelled = false;
            void props.refreshSnapshot().then(next => {
                if (!cancelled && next) setSnap(next);
            });
            return () => { cancelled = true; };
        }, []);

        async function onTest() {
            if (testing) return;
            setTesting(true);
            try {
                const res = await props.testConnection();
                if (!res) {
                    showToast({ text: "Restart Discord once to load OBS native support.", variant: "critical", duration: 6000 });
                    return;
                }
                if (res.ok) {
                    showToast({
                        text: `Connected to OBS ${res.obsVersion} (WS ${res.wsVersion}) · Virtual Cam: ${res.virtualCamActive ? "ON" : "OFF"}`,
                        variant: "success",
                        duration: 5000
                    });
                    const fresh = await props.refreshSnapshot();
                    if (fresh) setSnap(fresh);
                } else {
                    showToast({ text: `OBS connection failed: ${res.error ?? "unknown error"}`, variant: "critical", duration: 6000 });
                }
            } finally {
                setTesting(false);
            }
        }

        async function onRefresh() {
            if (refreshing) return;
            setRefreshing(true);
            try {
                const fresh = await props.refreshSnapshot();
                setSnap(fresh);
                if (fresh?.ok) {
                    showToast({
                        text: `Loaded ${fresh.collections?.length ?? 0} collections, ${fresh.scenes?.length ?? 0} scenes, ${fresh.filters?.length ?? 0} filters.`,
                        variant: "success"
                    });
                } else {
                    showToast({ text: `OBS offline: ${fresh?.error ?? "could not connect"}`, variant: "critical" });
                }
            } finally {
                setRefreshing(false);
            }
        }

        const currentVals = props.getValues();
        const collections = snap?.ok ? (snap.collections ?? []) : [];
        const rawScenes = snap?.ok ? (snap.scenes ?? []) : [];
        const scenes = currentVals.hideHelperScenes
            ? rawScenes.filter(s => !isHelperScene(s))
            : rawScenes;
        const filters = snap?.ok ? (snap.filters ?? []) : [];
        const audioInputs = snap?.ok ? (snap.audioInputs ?? []) : [];

        const collectionOptions = landingCollection && !collections.includes(landingCollection)
            ? [landingCollection, ...collections]
            : collections;
        const landingSceneOptions = landingScene && !scenes.includes(landingScene)
            ? [landingScene, ...scenes]
            : scenes;
        const muteSceneOptions = muteScene && !scenes.includes(muteScene)
            ? [muteScene, ...scenes]
            : scenes;
        const filterEntries = filters.map(f => ({
            key: `${f.sourceName}::${f.filterName}`,
            label: formatFilterLabel(f)
        }));
        if (muteFilterKey && !filterEntries.some(e => e.key === muteFilterKey)) {
            const idx = muteFilterKey.indexOf("::");
            const s = idx >= 0 ? muteFilterKey.slice(0, idx) : muteFilterKey;
            const f = idx >= 0 ? muteFilterKey.slice(idx + 2) : "";
            filterEntries.unshift({ key: muteFilterKey, label: `${s}: ${f} (saved)` });
        }
        const audioOptions = micInput && !audioInputs.includes(micInput) ? [micInput, ...audioInputs] : audioInputs;

        return (
            <div
                style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                    padding: 12,
                    borderRadius: 8,
                    background: "var(--background-secondary, rgba(0,0,0,0.18))",
                    border: "1px solid var(--border-subtle, rgba(255,255,255,0.08))"
                }}
            >
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <Button size="small" onClick={onTest} disabled={testing}>
                        {testing ? "Testing..." : "Test OBS Connection"}
                    </Button>
                    <Button size="small" variant="secondary" onClick={onRefresh} disabled={refreshing}>
                        {refreshing ? "Refreshing..." : "Refresh OBS Lists"}
                    </Button>
                    <span
                        style={{
                            marginLeft: "auto",
                            fontSize: 12,
                            fontWeight: 600,
                            color: snap?.ok ? "#23a55a" : "var(--text-muted, #949ba4)"
                        }}
                    >
                        {snap?.ok
                            ? `Connected · ${snap.currentCollection || `${scenes.length} scenes`}`
                            : "OBS Offline"}
                    </span>
                </div>

                <div>
                    <div style={labelStyle}>Call Guard: Landing Scene Collection</div>
                    <div style={hintStyle}>Preferred OBS Scene Collection for Discord calls (also passed to --collection on auto-launch; blocked while recording/live).</div>
                    <select
                        aria-label="Landing OBS Scene Collection"
                        value={landingCollection}
                        onChange={e => {
                            setLandingCollection(e.target.value);
                            props.setLandingCollection(e.target.value);
                        }}
                        style={selectStyle}
                    >
                        <option value="">None (Keep current collection)</option>
                        {collectionOptions.map(c => (
                            <option key={c} value={c}>{c}</option>
                        ))}
                    </select>
                </div>

                <div>
                    <div style={labelStyle}>Call Guard: Landing Scene</div>
                    <div style={hintStyle}>Safe scene to land on when turning on your camera in Discord (e.g. 1. Full Cam).</div>
                    <select
                        aria-label="Landing OBS Scene"
                        value={landingScene}
                        onChange={e => {
                            setLandingScene(e.target.value);
                            props.setLandingScene(e.target.value);
                        }}
                        style={selectStyle}
                    >
                        <option value="">None (Keep current scene)</option>
                        {landingSceneOptions.map(s => (
                            <option key={s} value={s}>{s}</option>
                        ))}
                    </select>
                </div>

                <div>
                    <div style={labelStyle}>Mute / Deafen Scene</div>
                    <div style={hintStyle}>Switch to this OBS scene when muted/deafened (restores previous scene on unmute).</div>
                    <select
                        aria-label="Mute or Deafen OBS Scene"
                        value={muteScene}
                        onChange={e => {
                            setMuteScene(e.target.value);
                            props.setMuteScene(e.target.value);
                        }}
                        style={selectStyle}
                    >
                        <option value="">None (Don&apos;t switch scenes)</option>
                        {muteSceneOptions.map(s => (
                            <option key={s} value={s}>{s}</option>
                        ))}
                    </select>
                </div>

                <div>
                    <div style={labelStyle}>Mute / Deafen Source Filter</div>
                    <div style={hintStyle}>Enable this OBS filter while muted/deafened and disable it when you unmute (includes nested [BASE] sources).</div>
                    <select
                        aria-label="Mute or Deafen OBS Filter"
                        value={muteFilterKey}
                        onChange={e => {
                            const val = e.target.value;
                            setMuteFilterKey(val);
                            if (!val) {
                                props.setMuteFilter("", "");
                            } else {
                                const idx = val.indexOf("::");
                                props.setMuteFilter(val.slice(0, idx), val.slice(idx + 2));
                            }
                        }}
                        style={selectStyle}
                    >
                        <option value="">None (Don&apos;t toggle a filter)</option>
                        {filterEntries.map(f => (
                            <option key={f.key} value={f.key}>{f.label}</option>
                        ))}
                    </select>
                </div>

                <div>
                    <div style={labelStyle}>OBS Mic Mute Sync (Optional)</div>
                    <div style={hintStyle}>Automatically mute/unmute this OBS audio input whenever you mute/unmute in Discord.</div>
                    <select
                        aria-label="OBS Audio Input for Mic Mute Sync"
                        value={micInput}
                        onChange={e => {
                            setMicInput(e.target.value);
                            props.setMicSyncInput(e.target.value);
                        }}
                        style={selectStyle}
                    >
                        <option value="">None (Off)</option>
                        {audioOptions.map(inp => (
                            <option key={inp} value={inp}>{inp}</option>
                        ))}
                    </select>
                </div>
            </div>
        );
    };
}

export function createAmaranStatusComponent(props: AmaranStatusPanelProps) {
    return function AmaranStatusPanel() {
        const [status, setStatus] = useState<AmaranStatusResult | null>(null);
        const [testing, setTesting] = useState(false);

        useEffect(() => {
            let cancelled = false;
            void props.getStatus(false).then(res => {
                if (!cancelled) setStatus(res);
            });
            return () => { cancelled = true; };
        }, []);

        async function onTest() {
            if (testing) return;
            setTesting(true);
            try {
                const res = await props.getStatus(true);
                setStatus(res);
                if (!res) {
                    showToast({ text: "Restart Discord once to load Keylight native support.", variant: "critical", duration: 6000 });
                } else if (res.ok && res.connected) {
                    showToast({
                        text: `Connected to ${res.name ?? "Amaran"} · ${res.on ? `ON (${res.percent ?? 0}%)` : "OFF"}`,
                        variant: "success"
                    });
                } else {
                    showToast({ text: `Amaran offline: ${res.error ?? "daemon reachable but light disconnected"}`, variant: "critical" });
                }
            } finally {
                setTesting(false);
            }
        }

        const connected = Boolean(status?.ok && status?.connected);
        const statusLabel = connected
            ? `${status?.name ?? "Keylight"} · ${status?.on ? `ON ${status.percent ?? 0}%` : "OFF"}`
            : status?.ok
                ? "Daemon running (Light disconnected)"
                : "Daemon offline";

        return (
            <div
                style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    flexWrap: "wrap",
                    padding: 10,
                    borderRadius: 8,
                    background: "var(--background-secondary, rgba(0,0,0,0.18))",
                    border: "1px solid var(--border-subtle, rgba(255,255,255,0.08))"
                }}
            >
                <Button size="small" onClick={onTest} disabled={testing}>
                    {testing ? "Checking..." : "Test Keylight Connection"}
                </Button>
                <span
                    style={{
                        marginLeft: "auto",
                        fontSize: 12,
                        fontWeight: 600,
                        color: connected ? "#23a55a" : "var(--text-muted, #949ba4)"
                    }}
                >
                    {statusLabel}
                </span>
            </div>
        );
    };
}
