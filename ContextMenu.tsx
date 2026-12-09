/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { findComponentByCodeLazy } from "@webpack";
import { Menu, React, UserStore } from "@webpack/common";

import type { ObsSnapshot } from "./obsClient";

export interface WebcamProMenuActions {
    getState: () => {
        forceQuality: boolean;
        resolution: string;
        fps: number;
        flipHorizontal: boolean;
        flipVertical: boolean;
        showStatsOverlay: boolean;
        obsEnabled: boolean;
        obsSnapshot: ObsSnapshot | null;
    };
    toggleForceQuality: () => void;
    toggleFlipH: () => void;
    toggleFlipV: () => void;
    toggleStatsOverlay: () => void;
    setResolution: (res: string) => void;
    setFps: (fps: number) => void;
    openCameraCheck: () => void;
    obsRefresh: () => void;
    obsToggleVirtualCam: () => void;
    obsSwitchScene: (sceneName: string) => void;
    obsToggleFilter: (sourceName: string, filterName: string, nextEnabled: boolean) => void;
}

const PanelButton = findComponentByCodeLazy(".GREEN,positionKeyStemOverride:");

function CameraCheckIcon() {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
                fill="currentColor"
                d="M4 6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1.8l4.2 2.4A1 1 0 0 0 21.7 15.7V8.3a1 1 0 0 0-1.5-.87L16 9.8V8a2 2 0 0 0-2-2H4Zm5 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z"
            />
        </svg>
    );
}

export function createCameraCheckButton(
    shouldShow: () => boolean,
    onOpen: () => void
) {
    return ErrorBoundary.wrap(function CameraCheckPanelButton(props: { nameplate?: unknown; }) {
        if (!shouldShow()) return null;

        return (
            <PanelButton
                tooltipText="Camera Check (Local Preview)"
                icon={CameraCheckIcon}
                plated={props?.nameplate != null}
                onClick={onOpen}
            />
        );
    }, { noop: true });
}

function buildObsSubmenu(actions: WebcamProMenuActions, snap: ObsSnapshot | null) {
    const connected = Boolean(snap?.ok);
    const scenes = snap?.scenes ?? [];
    const filters = snap?.filters ?? [];

    return (
        <Menu.MenuItem id="webcam-pro-obs" label="OBS Studio">
            {connected ? (
                <>
                    <Menu.MenuCheckboxItem
                        id="webcam-pro-obs-vcam"
                        label="OBS Virtual Camera"
                        checked={Boolean(snap?.virtualCamActive)}
                        action={actions.obsToggleVirtualCam}
                    />
                    <Menu.MenuSeparator />
                    <Menu.MenuItem
                        id="webcam-pro-obs-scenes"
                        label={`Scene${snap?.currentScene ? ` (${snap.currentScene})` : ""}`}
                        disabled={scenes.length === 0}
                    >
                        {scenes.map(sceneName => (
                            <Menu.MenuRadioItem
                                key={sceneName}
                                id={`webcam-pro-obs-scene-${sceneName}`}
                                group="webcam-pro-obs-scene"
                                label={sceneName}
                                checked={snap?.currentScene === sceneName}
                                action={() => actions.obsSwitchScene(sceneName)}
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
                                label={`${f.sourceName}: ${f.filterName}`}
                                checked={f.filterEnabled}
                                action={() => actions.obsToggleFilter(f.sourceName, f.filterName, !f.filterEnabled)}
                            />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuSeparator />
                    <Menu.MenuItem
                        id="webcam-pro-obs-refresh"
                        label="Refresh OBS State"
                        action={actions.obsRefresh}
                    />
                </>
            ) : (
                <Menu.MenuItem
                    id="webcam-pro-obs-connect"
                    label={snap?.error ? "OBS Offline (Click to Retry)" : "Connect / Refresh OBS"}
                    action={actions.obsRefresh}
                />
            )}
        </Menu.MenuItem>
    );
}

function buildWebcamProSubmenu(actions: WebcamProMenuActions) {
    const state = actions.getState();

    // Refresh OBS snapshot quietly in background when opening menu so state stays fresh
    if (state.obsEnabled) {
        actions.obsRefresh();
    }

    return (
        <Menu.MenuGroup key="webcam-pro-group">
            <Menu.MenuItem id="webcam-pro-root" label="WebcamPro">
                <Menu.MenuItem
                    id="webcam-pro-camera-check"
                    label="Camera Check (Local Preview)"
                    action={actions.openCameraCheck}
                />
                <Menu.MenuSeparator />
                <Menu.MenuCheckboxItem
                    id="webcam-pro-force-quality"
                    label="Force Max Quality"
                    checked={state.forceQuality}
                    action={actions.toggleForceQuality}
                />
                <Menu.MenuCheckboxItem
                    id="webcam-pro-stats-pill"
                    label="Show Live Stats Pill"
                    checked={state.showStatsOverlay}
                    action={actions.toggleStatsOverlay}
                />
                <Menu.MenuCheckboxItem
                    id="webcam-pro-flip-h"
                    label="Flip Preview Horizontally"
                    checked={state.flipHorizontal}
                    action={actions.toggleFlipH}
                />
                <Menu.MenuCheckboxItem
                    id="webcam-pro-flip-v"
                    label="Flip Preview Vertically"
                    checked={state.flipVertical}
                    action={actions.toggleFlipV}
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
                            action={() => actions.setResolution(opt.value)}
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
                            action={() => actions.setFps(val)}
                        />
                    ))}
                </Menu.MenuItem>
                {state.obsEnabled && (
                    <>
                        <Menu.MenuSeparator />
                        {buildObsSubmenu(actions, state.obsSnapshot)}
                    </>
                )}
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
        children.push(buildWebcamProSubmenu(actions));
    };
}
