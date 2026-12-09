/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { findComponentByCodeLazy } from "@webpack";
import { Menu, Popout, React, useEffect, useRef, UserStore, useState } from "@webpack/common";

import type { AmaranStatusResult } from "./amaranClient";
import type { ObsLiveStatus, ObsSnapshot } from "./obsClient";
import { formatFilterLabel, isHelperScene } from "./SettingsUI";

export interface WebcamProMenuActions {
    getState: () => {
        forceQuality: boolean;
        resolution: string;
        fps: number;
        flipHorizontal: boolean;
        flipVertical: boolean;
        showStatsOverlay: boolean;
        showVideoButtonMenu: boolean;
        obsEnabled: boolean;
        obsRecordingIndicator: boolean;
        obsHideHelperScenes: boolean;
        obsLandingCollection: string;
        obsLandingScene: string;
        obsSnapshot: ObsSnapshot | null;
        obsLiveStatus: ObsLiveStatus | null;
        amaranEnabled: boolean;
        amaranStatus: AmaranStatusResult | null;
    };
    subscribeLiveIndicator: (cb: () => void) => () => void;
    toggleForceQuality: () => void;
    toggleFlipH: () => void;
    toggleFlipV: () => void;
    toggleStatsOverlay: () => void;
    setResolution: (res: string) => void;
    setFps: (fps: number) => void;
    openCameraCheck: () => void;
    openPluginSettings: () => void;
    obsRefresh: (onUpdated?: () => void) => void;
    obsLaunch: (onUpdated?: () => void) => void;
    obsToggleVirtualCam: (onUpdated?: () => void) => void;
    obsToggleRecord: (onUpdated?: () => void) => void;
    obsToggleRecordPause: (onUpdated?: () => void) => void;
    obsSaveReplay: (onUpdated?: () => void) => void;
    obsSwitchCollection: (collectionName: string, onUpdated?: () => void) => void;
    obsApplyLandingPreset: (onUpdated?: () => void) => void;
    obsSwitchScene: (sceneName: string, onUpdated?: () => void) => void;
    obsToggleSceneItem: (sceneName: string, sceneItemId: number, sourceName: string, nextEnabled: boolean, onUpdated?: () => void) => void;
    obsToggleFilter: (sourceName: string, filterName: string, nextEnabled: boolean, onUpdated?: () => void) => void;
    amaranRefresh: (onUpdated?: () => void) => void;
    amaranTogglePower: (onUpdated?: () => void) => void;
    amaranSetPreset: (percent: number, onUpdated?: () => void) => void;
}

const PanelButton = findComponentByCodeLazy(".GREEN,positionKeyStemOverride:");

function buildObsSubmenu(
    actions: WebcamProMenuActions,
    snap: ObsSnapshot | null,
    hideHelperScenes: boolean,
    landingCollection: string,
    landingScene: string,
    rerender?: () => void
) {
    const connected = Boolean(snap?.ok);
    const collections = snap?.collections ?? [];
    const currentCollection = snap?.currentCollection ?? "";
    const currentScene = snap?.currentScene ?? "";
    const rawScenes = snap?.scenes ?? [];
    const scenes = hideHelperScenes
        ? rawScenes.filter(s => !isHelperScene(s) || s === currentScene)
        : rawScenes;
    const sceneItems = snap?.sceneItems ?? [];
    const filters = snap?.filters ?? [];
    const isBusyLive = Boolean(snap?.recording || snap?.streaming);
    const hasLanding = Boolean(landingCollection || landingScene);

    return (
        <Menu.MenuItem id="webcam-pro-obs" label="OBS Studio">
            {connected ? (
                <>
                    <Menu.MenuCheckboxItem
                        id="webcam-pro-obs-vcam"
                        label="OBS Virtual Camera"
                        checked={Boolean(snap?.virtualCamActive)}
                        action={() => actions.obsToggleVirtualCam(rerender)}
                    />
                    <Menu.MenuCheckboxItem
                        id="webcam-pro-obs-record"
                        label={snap?.recording ? (snap.recordPaused ? "Recording (Paused)" : "Recording (Active)") : "Start Recording"}
                        checked={Boolean(snap?.recording)}
                        action={() => actions.obsToggleRecord(rerender)}
                    />
                    {snap?.recording && (
                        <Menu.MenuItem
                            id="webcam-pro-obs-record-pause"
                            label={snap.recordPaused ? "Resume Recording" : "Pause Recording"}
                            action={() => actions.obsToggleRecordPause(rerender)}
                        />
                    )}
                    <Menu.MenuItem
                        id="webcam-pro-obs-replay"
                        label={snap?.replayBufferActive ? "Save Replay Clip" : "Save Replay Clip (Buffer Off)"}
                        action={() => actions.obsSaveReplay(rerender)}
                    />
                    <Menu.MenuSeparator />
                    {hasLanding && (
                        <Menu.MenuItem
                            id="webcam-pro-obs-landing"
                            label={isBusyLive ? "Apply Call Preset (Locked: Rec/Live)" : "Apply Call Guard Preset"}
                            disabled={isBusyLive}
                            action={() => actions.obsApplyLandingPreset(rerender)}
                        />
                    )}
                    <Menu.MenuItem
                        id="webcam-pro-obs-collections"
                        label={`Collection${currentCollection ? ` (${currentCollection})` : ""}${isBusyLive ? " · Locked" : ""}`}
                        disabled={collections.length === 0 || isBusyLive}
                    >
                        {collections.map(coll => (
                            <Menu.MenuRadioItem
                                key={coll}
                                id={`webcam-pro-obs-coll-${coll}`}
                                group="webcam-pro-obs-collection"
                                label={coll}
                                checked={currentCollection === coll}
                                action={() => actions.obsSwitchCollection(coll, rerender)}
                            />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuItem
                        id="webcam-pro-obs-scenes"
                        label={`Scene${currentScene ? ` (${currentScene})` : ""}`}
                        disabled={scenes.length === 0}
                    >
                        {scenes.map(sceneName => (
                            <Menu.MenuRadioItem
                                key={sceneName}
                                id={`webcam-pro-obs-scene-${sceneName}`}
                                group="webcam-pro-obs-scene"
                                label={sceneName}
                                checked={currentScene === sceneName}
                                action={() => actions.obsSwitchScene(sceneName, rerender)}
                            />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuItem
                        id="webcam-pro-obs-sources"
                        label={`Sources (${sceneItems.length})`}
                        disabled={sceneItems.length === 0 || !currentScene}
                    >
                        {sceneItems.map(item => (
                            <Menu.MenuCheckboxItem
                                key={`${item.sceneItemId}`}
                                id={`webcam-pro-obs-src-${item.sceneItemId}`}
                                label={item.sourceName}
                                checked={item.sceneItemEnabled}
                                action={() => actions.obsToggleSceneItem(currentScene, item.sceneItemId, item.sourceName, !item.sceneItemEnabled, rerender)}
                            />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuItem
                        id="webcam-pro-obs-filters"
                        label={`Filters (${filters.length})`}
                        disabled={filters.length === 0}
                    >
                        {filters.map(f => (
                            <Menu.MenuCheckboxItem
                                key={`${f.sourceName}::${f.filterName}`}
                                id={`webcam-pro-obs-filter-${f.sourceName}-${f.filterName}`}
                                label={formatFilterLabel(f)}
                                checked={f.filterEnabled}
                                action={() => actions.obsToggleFilter(f.sourceName, f.filterName, !f.filterEnabled, rerender)}
                            />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuSeparator />
                    <Menu.MenuItem
                        id="webcam-pro-obs-refresh"
                        label="Refresh OBS State"
                        action={() => actions.obsRefresh(rerender)}
                    />
                </>
            ) : (
                <>
                    <Menu.MenuItem
                        id="webcam-pro-obs-launch"
                        label="Launch OBS Minimized (Virtual Cam)"
                        action={() => actions.obsLaunch(rerender)}
                    />
                    <Menu.MenuItem
                        id="webcam-pro-obs-connect"
                        label={snap?.error ? "OBS Offline (Click to Retry)" : "Connect / Refresh OBS"}
                        action={() => actions.obsRefresh(rerender)}
                    />
                </>
            )}
        </Menu.MenuItem>
    );
}

function buildAmaranSubmenu(actions: WebcamProMenuActions, status: AmaranStatusResult | null, rerender?: () => void) {
    const connected = Boolean(status?.ok && status?.connected);
    const isOn = Boolean(status?.on);
    const pct = typeof status?.percent === "number" ? status.percent : null;
    const label = connected
        ? `Keylight (${isOn ? `ON${pct !== null ? ` · ${pct}%` : ""}` : "Off"})`
        : "Keylight (Offline)";

    return (
        <Menu.MenuItem id="webcam-pro-amaran" label={label}>
            {connected ? (
                <>
                    <Menu.MenuCheckboxItem
                        id="webcam-pro-amaran-power"
                        label={isOn ? "Power (ON)" : "Power (OFF)"}
                        checked={isOn}
                        action={() => actions.amaranTogglePower(rerender)}
                    />
                    <Menu.MenuSeparator />
                    {[20, 35, 50, 75, 100].map(val => (
                        <Menu.MenuRadioItem
                            key={val}
                            id={`webcam-pro-amaran-pct-${val}`}
                            group="webcam-pro-amaran-pct"
                            label={`${val}% Brightness`}
                            checked={isOn && pct !== null && Math.abs(pct - val) <= 2}
                            action={() => actions.amaranSetPreset(val, rerender)}
                        />
                    ))}
                    <Menu.MenuSeparator />
                    <Menu.MenuItem
                        id="webcam-pro-amaran-refresh"
                        label="Refresh Keylight Status"
                        action={() => actions.amaranRefresh(rerender)}
                    />
                </>
            ) : (
                <Menu.MenuItem
                    id="webcam-pro-amaran-retry"
                    label="Retry Keylight Connection"
                    action={() => actions.amaranRefresh(rerender)}
                />
            )}
        </Menu.MenuItem>
    );
}

function buildQuickMenuItems(actions: WebcamProMenuActions, closeMenu?: () => void, rerender?: () => void) {
    const state = actions.getState();

    const wrapToggle = (fn: () => void) => () => {
        fn();
        rerender?.();
    };

    return (
        <>
            <Menu.MenuItem
                id="webcam-pro-camera-check"
                label="Camera Check (Local Preview)"
                action={() => {
                    closeMenu?.();
                    actions.openCameraCheck();
                }}
            />
            <Menu.MenuSeparator />
            <Menu.MenuCheckboxItem
                id="webcam-pro-force-quality"
                label="Force Max Quality"
                checked={state.forceQuality}
                action={wrapToggle(actions.toggleForceQuality)}
            />
            <Menu.MenuCheckboxItem
                id="webcam-pro-stats-pill"
                label="Show Live Stats Pill"
                checked={state.showStatsOverlay}
                action={wrapToggle(actions.toggleStatsOverlay)}
            />
            <Menu.MenuCheckboxItem
                id="webcam-pro-flip-h"
                label="Flip Preview Horizontally"
                checked={state.flipHorizontal}
                action={wrapToggle(actions.toggleFlipH)}
            />
            <Menu.MenuCheckboxItem
                id="webcam-pro-flip-v"
                label="Flip Preview Vertically"
                checked={state.flipVertical}
                action={wrapToggle(actions.toggleFlipV)}
            />
            <Menu.MenuSeparator />
            <Menu.MenuItem id="webcam-pro-res" label="Resolution">
                {[
                    { label: "720p (1280x720)", value: "1280x720" },
                    { label: "1080p (1920x1080)", value: "1920x1080" },
                    { label: "1440p (2560x1440)", value: "2560x1440" },
                    { label: "4K (3840x2160)", value: "3840x2160" }
                ].map(opt => (
                    <Menu.MenuRadioItem
                        key={opt.value}
                        id={`webcam-pro-res-${opt.value}`}
                        group="webcam-pro-resolution"
                        label={opt.label}
                        checked={state.resolution === opt.value}
                        action={wrapToggle(() => actions.setResolution(opt.value))}
                    />
                ))}
            </Menu.MenuItem>
            <Menu.MenuItem id="webcam-pro-fps" label="Frame Rate">
                {[30, 60].map(val => (
                    <Menu.MenuRadioItem
                        key={val}
                        id={`webcam-pro-fps-${val}`}
                        group="webcam-pro-fps"
                        label={`${val} FPS`}
                        checked={Number(state.fps) === val}
                        action={wrapToggle(() => actions.setFps(val))}
                    />
                ))}
            </Menu.MenuItem>
            {(state.obsEnabled || state.amaranEnabled) && (
                <>
                    <Menu.MenuSeparator />
                    {state.obsEnabled && buildObsSubmenu(
                        actions,
                        state.obsSnapshot,
                        state.obsHideHelperScenes,
                        state.obsLandingCollection,
                        state.obsLandingScene,
                        rerender
                    )}
                    {state.amaranEnabled && buildAmaranSubmenu(actions, state.amaranStatus, rerender)}
                </>
            )}
            <Menu.MenuSeparator />
            <Menu.MenuItem
                id="webcam-pro-open-settings"
                label="Open WebcamPro Settings"
                action={() => {
                    closeMenu?.();
                    actions.openPluginSettings();
                }}
            />
        </>
    );
}

function PanelQuickMenu({ actions, onClose }: { actions: WebcamProMenuActions; onClose: () => void; }) {
    const [, setTick] = useState(0);
    const rerender = () => setTick(t => t + 1);

    useEffect(() => {
        const st = actions.getState();
        if (st.obsEnabled) actions.obsRefresh(rerender);
        if (st.amaranEnabled) actions.amaranRefresh(rerender);
    }, []);

    return (
        <Menu.Menu navId="webcam-pro-panel-menu" onClose={onClose}>
            {buildQuickMenuItems(actions, onClose, rerender)}
        </Menu.Menu>
    );
}

export function createQuickAccessButton(
    shouldShow: () => boolean,
    actions: WebcamProMenuActions
) {
    return ErrorBoundary.wrap(function WebcamProPanelButton(props: { nameplate?: unknown; }) {
        const buttonRef = useRef<HTMLButtonElement | null>(null);
        const [, setIndicatorTick] = useState(0);
        const visible = shouldShow();

        useEffect(() => {
            if (!visible) return;
            return actions.subscribeLiveIndicator(() => setIndicatorTick(t => t + 1));
        }, [visible]);

        if (!visible) return null;

        const state = actions.getState();
        const live = state.obsLiveStatus;
        const showDot = state.obsEnabled && state.obsRecordingIndicator && Boolean(live?.ok) && Boolean(live?.recording || live?.streaming);
        const dotColor = live?.streaming || (live?.recording && !live?.recordPaused) ? "#f23f42" : "#f0b232";

        const statusSuffix = showDot
            ? (live?.streaming && live?.recording
                ? " · OBS LIVE + REC"
                : live?.streaming
                    ? " · OBS LIVE"
                    : live?.recordPaused
                        ? " · OBS REC PAUSED"
                        : " · OBS REC")
            : "";

        const IconWithDot = () => (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                    fill="currentColor"
                    d="M4 6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1.8l4.2 2.4A1 1 0 0 0 21.7 15.7V8.3a1 1 0 0 0-1.5-.87L16 9.8V8a2 2 0 0 0-2-2H4Zm5 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z"
                />
                {showDot && (
                    <circle cx="19.5" cy="4.5" r="3.5" fill={dotColor} stroke="var(--bg-overlay-3, #111214)" strokeWidth="1.5" />
                )}
            </svg>
        );

        return (
            <Popout
                position="top"
                align="left"
                targetElementRef={buttonRef}
                renderPopout={({ closePopout }) => (
                    <PanelQuickMenu actions={actions} onClose={closePopout} />
                )}
            >
                {popoutProps => (
                    <PanelButton
                        ref={buttonRef}
                        tooltipText={`WebcamPro Quick Options (Right-click: Camera Check)${statusSuffix}`}
                        icon={IconWithDot}
                        redGlow={showDot && dotColor === "#f23f42"}
                        plated={props?.nameplate != null}
                        onClick={popoutProps.onClick}
                        onContextMenu={(e: React.MouseEvent) => {
                            e.preventDefault();
                            actions.openCameraCheck();
                        }}
                    />
                )}
            </Popout>
        );
    }, { noop: true });
}

function buildWebcamProSubmenu(actions: WebcamProMenuActions) {
    const st = actions.getState();
    if (st.obsEnabled) actions.obsRefresh();
    if (st.amaranEnabled) actions.amaranRefresh();

    return (
        <Menu.MenuGroup key="webcam-pro-group">
            <Menu.MenuItem id="webcam-pro-root" label="WebcamPro">
                {buildQuickMenuItems(actions)}
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
}

export function createUserContextPatch(actions: WebcamProMenuActions): NavContextMenuPatchCallback {
    return (children, props) => {
        const currentUserId = UserStore?.getCurrentUser?.()?.id;
        if (!currentUserId || props?.user?.id !== currentUserId) return;
        children.push(buildWebcamProSubmenu(actions));
    };
}

export function createVideoDeviceContextPatch(actions: WebcamProMenuActions): NavContextMenuPatchCallback {
    return children => {
        if (!actions.getState().showVideoButtonMenu) return;
        children.push(buildWebcamProSubmenu(actions));
    };
}
