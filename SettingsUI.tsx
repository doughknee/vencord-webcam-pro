/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { React, showToast, useEffect, useState } from "@webpack/common";

import type { ObsSnapshot, ObsTestResult } from "./obsClient";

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
        muteScene: string;
        muteFilterSource: string;
        muteFilterName: string;
        micSyncInput: string;
    };
    setMuteScene: (val: string) => void;
    setMuteFilter: (source: string, filter: string) => void;
    setMicSyncInput: (val: string) => void;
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
                    showToast({ text: `Loaded ${fresh.scenes?.length ?? 0} scenes, ${fresh.filters?.length ?? 0} filters, ${fresh.audioInputs?.length ?? 0} audio inputs.`, variant: "success" });
                } else {
                    showToast({ text: `OBS offline: ${fresh?.error ?? "could not connect"}`, variant: "critical" });
                }
            } finally {
                setRefreshing(false);
            }
        }

        const scenes = snap?.ok ? (snap.scenes ?? []) : [];
        const filters = snap?.ok ? (snap.filters ?? []) : [];
        const audioInputs = snap?.ok ? (snap.audioInputs ?? []) : [];

        const sceneOptions = muteScene && !scenes.includes(muteScene) ? [muteScene, ...scenes] : scenes;
        const filterEntries = filters.map(f => ({
            key: `${f.sourceName}::${f.filterName}`,
            label: `${f.sourceName}: ${f.filterName}`
        }));
        if (muteFilterKey && !filterEntries.some(e => e.key === muteFilterKey)) {
            const [s, f] = muteFilterKey.split("::");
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
                            ? `Connected · ${scenes.length} scenes`
                            : "OBS Offline"}
                    </span>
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
                        {sceneOptions.map(s => (
                            <option key={s} value={s}>{s}</option>
                        ))}
                    </select>
                </div>

                <div>
                    <div style={labelStyle}>Mute / Deafen Source Filter</div>
                    <div style={hintStyle}>Enable this OBS filter while muted/deafened and disable it when you unmute.</div>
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
