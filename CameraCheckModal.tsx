/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, React, useEffect, useRef, useState } from "@webpack/common";

import type { AmaranStatusResult } from "./amaranClient";

export interface CameraCheckAmaranBridge {
    getStatus: () => Promise<AmaranStatusResult | null>;
    setPower: (on: boolean) => Promise<AmaranStatusResult | null>;
    setBrightness: (percent: number) => Promise<AmaranStatusResult | null>;
}

export interface CameraCheckOptions {
    getSettings: () => {
        resolution: string;
        fps: number;
        flipHorizontal: boolean;
        flipVertical: boolean;
    };
    onToggleFlipH: () => void;
    onToggleFlipV: () => void;
    onChangeResolution: (res: string) => void;
    onChangeFps: (fps: number) => void;
    getDiscordSelectedCameraName?: () => string | null;
    amaran?: CameraCheckAmaranBridge;
}

function getPreviewTransform(flipHorizontal: boolean, flipVertical: boolean): string {
    // Match Discord's local preview behavior: mirrored horizontally by default when flipHorizontal=false
    if (flipHorizontal && flipVertical) return "scaleY(-1)";
    if (flipHorizontal) return "none";
    if (flipVertical) return "scale(-1, -1)";
    return "scaleX(-1)";
}

function parseDims(res: string): { width: number; height: number; } {
    const [w, h] = res.split("x").map(Number);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return { width: 1920, height: 1080 };
    }
    return { width: w, height: h };
}

function CameraCheckDialog({ modalProps, opts }: { modalProps: RenderModalProps; opts: CameraCheckOptions; }) {
    const initial = opts.getSettings();
    const [resolution, setResolution] = useState(initial.resolution);
    const [fps, setFps] = useState(initial.fps);
    const [flipH, setFlipH] = useState(initial.flipHorizontal);
    const [flipV, setFlipV] = useState(initial.flipVertical);

    const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
    const [devicesReady, setDevicesReady] = useState(false);
    const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
    const [actualInfo, setActualInfo] = useState<string>("Starting camera...");
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [amaranStatus, setAmaranStatus] = useState<AmaranStatusResult | null>(null);
    const [amaranSlider, setAmaranSlider] = useState<number>(35);
    const [amaranBusy, setAmaranBusy] = useState(false);

    const videoRef = useRef<HTMLVideoElement | null>(null);

    // Fetch read-only Amaran keylight status when enabled (never turns the light on automatically here)
    useEffect(() => {
        if (!opts.amaran) return;
        let cancelled = false;
        void opts.amaran.getStatus().then(res => {
            if (cancelled || !res) return;
            setAmaranStatus(res);
            if (typeof res.percent === "number") {
                setAmaranSlider(Math.max(5, Math.min(100, Math.round(res.percent))));
            }
        });
        return () => { cancelled = true; };
    }, []);

    // Enumerate video input devices once on open before starting the stream (prevents double camera open)
    useEffect(() => {
        let cancelled = false;

        async function loadDevices() {
            try {
                const all = await navigator.mediaDevices.enumerateDevices();
                if (cancelled) return;
                const cams = all.filter(d => d.kind === "videoinput");
                setDevices(cams);

                if (cams.length > 0) {
                    const preferredName = opts.getDiscordSelectedCameraName?.()?.toLowerCase();
                    const match = preferredName
                        ? cams.find(c => c.label.toLowerCase().includes(preferredName) || preferredName.includes(c.label.toLowerCase()))
                        : undefined;
                    setSelectedDeviceId(match?.deviceId ?? cams[0].deviceId);
                }
            } catch {
                // Fall back to default camera in getUserMedia
            } finally {
                if (!cancelled) setDevicesReady(true);
            }
        }

        void loadDevices();
        return () => { cancelled = true; };
    }, []);

    // Open and cleanly tear down local-only MediaStream whenever device/res/fps changes
    useEffect(() => {
        if (!devicesReady) return;
        let cancelled = false;
        let activeStream: MediaStream | null = null;

        async function startStream() {
            setErrorMsg(null);
            setActualInfo("Starting camera...");

            try {
                const { width, height } = parseDims(resolution);
                const videoConstraint: MediaTrackConstraints = {
                    width: { ideal: width },
                    height: { ideal: height },
                    frameRate: { ideal: fps }
                };
                if (selectedDeviceId) {
                    videoConstraint.deviceId = { exact: selectedDeviceId };
                }

                const stream = await navigator.mediaDevices.getUserMedia({
                    video: videoConstraint,
                    audio: false
                });

                if (cancelled) {
                    stream.getTracks().forEach(t => t.stop());
                    return;
                }

                activeStream = stream;

                if (videoRef.current) {
                    videoRef.current.srcObject = stream;
                    await videoRef.current.play().catch(() => {});
                }

                const track = stream.getVideoTracks()[0];
                const trackSettings = track?.getSettings?.();
                const actualW = trackSettings?.width ?? videoRef.current?.videoWidth ?? width;
                const actualH = trackSettings?.height ?? videoRef.current?.videoHeight ?? height;
                const actualFps = trackSettings?.frameRate ? Math.round(trackSettings.frameRate) : fps;
                setActualInfo(`${actualW}x${actualH} · ${actualFps}fps · Local Only`);

                // Refresh device labels now that camera permission is active
                const refreshed = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput");
                if (!cancelled && refreshed.length > 0) {
                    setDevices(refreshed);
                    if (!selectedDeviceId && trackSettings?.deviceId) {
                        setSelectedDeviceId(trackSettings.deviceId);
                    }
                }
            } catch (err) {
                if (cancelled) return;
                const name = err instanceof DOMException ? err.name : "";
                if (name === "NotReadableError") {
                    setErrorMsg("Camera is busy (already in use by Discord or another app). Close other camera feeds to preview here.");
                } else if (name === "NotAllowedError") {
                    setErrorMsg("Camera access was denied. Allow webcam permission in Windows/Discord settings.");
                } else if (name === "NotFoundError") {
                    setErrorMsg("No webcam found. Check that your camera is plugged in.");
                } else {
                    setErrorMsg(`Could not open camera: ${err instanceof Error ? err.message : String(err)}`);
                }
                setActualInfo("Camera unavailable");
            }
        }

        void startStream();

        return () => {
            cancelled = true;
            if (activeStream) {
                activeStream.getTracks().forEach(t => t.stop());
                activeStream = null;
            }
            if (videoRef.current) {
                videoRef.current.srcObject = null;
            }
        };
    }, [devicesReady, selectedDeviceId, resolution, fps]);

    const selectStyle: React.CSSProperties = {
        background: "var(--input-background, #1e1f22)",
        color: "var(--text-normal, #f2f3f5)",
        border: "1px solid var(--border-subtle, rgba(255,255,255,0.1))",
        borderRadius: 6,
        padding: "6px 10px",
        fontSize: 13,
        outline: "none"
    };

    return (
        <Modal
            {...modalProps}
            title="Camera Check"
            subtitle="Local-only preview using your WebcamPro settings. Nobody else can see this."
            actions={[
                {
                    text: "Done",
                    variant: "primary",
                    onClick: modalProps.onClose
                }
            ]}
            notice={errorMsg ? { message: errorMsg, type: "critical" } : undefined}
        >
            <Flex flexDirection="column" gap={12}>
                <div
                    style={{
                        position: "relative",
                        width: "100%",
                        aspectRatio: "16 / 9",
                        background: "#0d0e10",
                        borderRadius: 8,
                        overflow: "hidden",
                        border: "1px solid var(--border-subtle, rgba(255,255,255,0.08))"
                    }}
                >
                    <video
                        ref={videoRef}
                        autoPlay
                        muted
                        playsInline
                        style={{
                            width: "100%",
                            height: "100%",
                            objectFit: "contain",
                            transform: getPreviewTransform(flipH, flipV)
                        }}
                    />
                    <div
                        style={{
                            position: "absolute",
                            top: 10,
                            left: 10,
                            padding: "4px 8px",
                            borderRadius: 6,
                            background: "rgba(17, 18, 20, 0.78)",
                            color: "#f2f3f5",
                            fontSize: 11,
                            fontFamily: "var(--font-code, monospace)",
                            fontVariantNumeric: "tabular-nums",
                            pointerEvents: "none"
                        }}
                    >
                        {actualInfo}
                    </div>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    {devices.length > 0 && (
                        <select
                            aria-label="Camera Device"
                            value={selectedDeviceId}
                            onChange={e => setSelectedDeviceId(e.target.value)}
                            style={{ ...selectStyle, flex: "1 1 180px", minWidth: 160 }}
                        >
                            {devices.map((d, idx) => (
                                <option key={d.deviceId || idx} value={d.deviceId}>
                                    {d.label || `Camera ${idx + 1}`}
                                </option>
                            ))}
                        </select>
                    )}

                    <select
                        aria-label="Target Resolution"
                        value={resolution}
                        onChange={e => {
                            setResolution(e.target.value);
                            opts.onChangeResolution(e.target.value);
                        }}
                        style={selectStyle}
                    >
                        <option value="1280x720">720p</option>
                        <option value="1920x1080">1080p</option>
                        <option value="2560x1440">1440p</option>
                        <option value="3840x2160">4K</option>
                    </select>

                    <select
                        aria-label="Target FPS"
                        value={fps}
                        onChange={e => {
                            const next = Number(e.target.value) === 60 ? 60 : 30;
                            setFps(next);
                            opts.onChangeFps(next);
                        }}
                        style={selectStyle}
                    >
                        <option value={30}>30 FPS</option>
                        <option value={60}>60 FPS</option>
                    </select>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <Button
                        size="small"
                        variant={flipH ? "primary" : "secondary"}
                        onClick={() => {
                            setFlipH(v => !v);
                            opts.onToggleFlipH();
                        }}
                    >
                        {flipH ? "Un-Mirrored (H)" : "Mirrored (H)"}
                    </Button>
                    <Button
                        size="small"
                        variant={flipV ? "primary" : "secondary"}
                        onClick={() => {
                            setFlipV(v => !v);
                            opts.onToggleFlipV();
                        }}
                    >
                        {flipV ? "Flipped Vertically: ON" : "Flip Vertically"}
                    </Button>
                </div>

                {opts.amaran && (
                    <div
                        style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 10,
                            padding: "8px 10px",
                            borderRadius: 6,
                            background: "var(--background-secondary, rgba(0,0,0,0.2))",
                            border: "1px solid var(--border-subtle, rgba(255,255,255,0.08))"
                        }}
                    >
                        {amaranStatus?.ok && amaranStatus?.connected ? (
                            <>
                                <Button
                                    size="small"
                                    variant={amaranStatus.on ? "primary" : "secondary"}
                                    disabled={amaranBusy}
                                    onClick={async () => {
                                        if (!opts.amaran || amaranBusy) return;
                                        setAmaranBusy(true);
                                        try {
                                            const next = await opts.amaran.setPower(!amaranStatus.on);
                                            if (next) {
                                                setAmaranStatus(next);
                                                if (typeof next.percent === "number") {
                                                    setAmaranSlider(Math.max(5, Math.min(100, Math.round(next.percent))));
                                                }
                                            }
                                        } finally {
                                            setAmaranBusy(false);
                                        }
                                    }}
                                >
                                    {amaranStatus.on ? "Keylight: ON" : "Keylight: OFF"}
                                </Button>
                                <input
                                    type="range"
                                    aria-label="Keylight Brightness"
                                    min={5}
                                    max={100}
                                    step={1}
                                    value={amaranSlider}
                                    disabled={amaranBusy}
                                    onChange={e => setAmaranSlider(Number(e.target.value))}
                                    onPointerUp={async e => {
                                        const val = Number((e.target as HTMLInputElement).value);
                                        if (!opts.amaran || amaranBusy) return;
                                        setAmaranBusy(true);
                                        try {
                                            const next = await opts.amaran.setBrightness(val);
                                            if (next) setAmaranStatus(next);
                                        } finally {
                                            setAmaranBusy(false);
                                        }
                                    }}
                                    onKeyUp={async e => {
                                        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
                                        const val = Number((e.target as HTMLInputElement).value);
                                        if (!opts.amaran || amaranBusy) return;
                                        setAmaranBusy(true);
                                        try {
                                            const next = await opts.amaran.setBrightness(val);
                                            if (next) setAmaranStatus(next);
                                        } finally {
                                            setAmaranBusy(false);
                                        }
                                    }}
                                    style={{ flex: 1, minWidth: 120, cursor: "pointer" }}
                                />
                                <span
                                    style={{
                                        minWidth: 36,
                                        textAlign: "right",
                                        fontSize: 12,
                                        fontFamily: "var(--font-code, monospace)",
                                        fontVariantNumeric: "tabular-nums",
                                        color: "var(--text-normal, #f2f3f5)"
                                    }}
                                >
                                    {amaranSlider}%
                                </span>
                            </>
                        ) : (
                            <span style={{ fontSize: 12, color: "var(--text-muted, #949ba4)" }}>
                                Keylight offline ({amaranStatus?.error ?? "amaran-pc not reachable"})
                            </span>
                        )}
                    </div>
                )}
            </Flex>
        </Modal>
    );
}

export function openCameraCheckModal(opts: CameraCheckOptions) {
    openModal(modalProps => <CameraCheckDialog modalProps={modalProps} opts={opts} />);
}
