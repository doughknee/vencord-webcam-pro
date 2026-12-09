/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawn } from "child_process";
import crypto from "crypto";
import { clipboard, shell } from "electron";
import { existsSync } from "fs";
import path from "path";

export interface ObsConfig {
    host: string;
    port: number;
    password: string;
}

export interface ObsFilterInfo {
    sourceName: string;
    filterName: string;
    filterEnabled: boolean;
    /** Set when this source lives inside a nested scene or group (e.g. "[BASE] DSLR"). */
    viaScene?: string;
}

export interface ObsSceneItemInfo {
    sceneItemId: number;
    sourceName: string;
    sceneItemEnabled: boolean;
}

export interface ObsLiveStatus {
    ok: boolean;
    virtualCamActive?: boolean;
    recording?: boolean;
    recordPaused?: boolean;
    streaming?: boolean;
    replayBufferActive?: boolean;
    error?: string;
}

export interface ObsSnapshot extends ObsLiveStatus {
    currentCollection?: string;
    collections?: string[];
    currentScene?: string;
    scenes?: string[];
    sceneItems?: ObsSceneItemInfo[];
    filters?: ObsFilterInfo[];
    audioInputs?: string[];
}

export interface ObsTestResult {
    ok: boolean;
    obsVersion?: string;
    wsVersion?: string;
    virtualCamActive?: boolean;
    recording?: boolean;
    streaming?: boolean;
    error?: string;
}

export interface ObsActionResult {
    ok: boolean;
    changed?: boolean;
    active?: boolean;
    savedPath?: string;
    error?: string;
}

interface PendingReq {
    resolve: (data: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

const REQUEST_TIMEOUT_MS = 4_000;
const IDLE_CLOSE_MS = 30_000;

function isAllowedHost(host: string): boolean {
    const h = host.trim().toLowerCase();
    if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    return false;
}

function normalizeUrl(cfg: ObsConfig): string {
    const host = (cfg?.host || "127.0.0.1").trim();
    const port = Number(cfg?.port) || 4455;
    if (!isAllowedHost(host)) {
        throw new Error("OBS host must be localhost or a private LAN IP.");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("OBS port must be between 1 and 65535.");
    }
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `ws://${formattedHost}:${port}`;
}

function computeObsAuth(password: string, salt: string, challenge: string): string {
    const secret = crypto.createHash("sha256").update(password + salt).digest("base64");
    return crypto.createHash("sha256").update(secret + challenge).digest("base64");
}

class ObsConnection {
    private ws: WebSocket | null = null;
    private identified = false;
    private connectPromise: Promise<void> | null = null;
    private currentKey = "";
    private pending = new Map<string, PendingReq>();
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private reqCounter = 0;

    private configKey(url: string, password: string): string {
        const pwHash = crypto.createHash("sha256").update(password).digest("hex").slice(0, 16);
        return `${url}|${pwHash}`;
    }

    private clearIdleTimer() {
        if (this.idleTimer !== null) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private bumpIdleTimer() {
        this.clearIdleTimer();
        this.idleTimer = setTimeout(() => {
            this.close("idle");
        }, IDLE_CLOSE_MS);
    }

    private rejectAllPending(reason: string) {
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error(reason));
        }
        this.pending.clear();
    }

    close(reason = "closed") {
        this.clearIdleTimer();
        this.identified = false;
        this.connectPromise = null;
        this.currentKey = "";
        const old = this.ws;
        this.ws = null;
        if (old) {
            try { old.close(); } catch { /* ignore */ }
        }
        this.rejectAllPending(reason);
    }

    private async ensureConnected(cfg: ObsConfig): Promise<void> {
        if (typeof WebSocket === "undefined") {
            throw new Error("WebSocket API is unavailable in this Electron build.");
        }

        const url = normalizeUrl(cfg);
        const password = typeof cfg?.password === "string" ? cfg.password : "";
        const key = this.configKey(url, password);

        if (this.ws && this.identified && this.ws.readyState === WebSocket.OPEN && this.currentKey === key) {
            this.bumpIdleTimer();
            return;
        }

        if (this.connectPromise && this.currentKey === key) {
            return this.connectPromise;
        }

        this.close("reconnecting");
        this.currentKey = key;

        const pendingPromise = new Promise<void>((resolve, reject) => {
            let settled = false;
            const ws = new WebSocket(url);
            this.ws = ws;

            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    if (this.ws === ws) this.close("OBS connection timed out");
                    else { try { ws.close(); } catch { /* ignore */ } }
                    reject(new Error("Timed out connecting to OBS WebSocket."));
                }
            }, REQUEST_TIMEOUT_MS);

            const fail = (msg: string) => {
                clearTimeout(timeout);
                if (!settled) {
                    settled = true;
                    if (this.ws === ws) this.close(msg);
                    else { try { ws.close(); } catch { /* ignore */ } }
                    reject(new Error(msg));
                }
            };

            ws.addEventListener("message", ev => {
                if (this.ws !== ws) return;
                try {
                    const text = typeof ev.data === "string" ? ev.data : String(ev.data);
                    const msg = JSON.parse(text) as { op: number; d?: Record<string, any>; };

                    if (msg.op === 0) {
                        const d: Record<string, unknown> = {
                            rpcVersion: 1,
                            eventSubscriptions: 0
                        };
                        const authInfo = msg.d?.authentication;
                        if (authInfo?.challenge && authInfo?.salt) {
                            if (!password) {
                                fail("OBS WebSocket requires a password (set it in WebcamPro settings).");
                                return;
                            }
                            d.authentication = computeObsAuth(password, authInfo.salt, authInfo.challenge);
                        }
                        ws.send(JSON.stringify({ op: 1, d }));
                        return;
                    }

                    if (msg.op === 2) {
                        clearTimeout(timeout);
                        this.identified = true;
                        this.bumpIdleTimer();
                        if (!settled) {
                            settled = true;
                            resolve();
                        }
                        return;
                    }

                    if (msg.op === 7 && msg.d?.requestId) {
                        const req = this.pending.get(String(msg.d.requestId));
                        if (!req) return;
                        this.pending.delete(String(msg.d.requestId));
                        clearTimeout(req.timer);
                        this.bumpIdleTimer();

                        const status = msg.d.requestStatus;
                        if (status?.result) {
                            req.resolve((msg.d.responseData as Record<string, unknown>) ?? {});
                        } else {
                            req.reject(new Error(status?.comment || `OBS error code ${status?.code ?? "unknown"}`));
                        }
                    }
                } catch {
                    // Ignore malformed frames
                }
            });

            ws.addEventListener("error", () => {
                if (this.ws !== ws) return;
                fail("Could not connect to OBS WebSocket (is OBS running with WebSocket Server enabled?)");
            });

            ws.addEventListener("close", ev => {
                clearTimeout(timeout);
                const codeMsg = ev.code === 4009
                    ? "OBS WebSocket authentication failed (wrong password)."
                    : `OBS WebSocket closed (code ${ev.code}).`;
                if (!settled) {
                    settled = true;
                    if (this.ws === ws) this.close(codeMsg);
                    reject(new Error(codeMsg));
                } else if (this.ws === ws) {
                    this.close(codeMsg);
                }
            });
        }).finally(() => {
            if (this.connectPromise === pendingPromise) {
                this.connectPromise = null;
            }
        });

        this.connectPromise = pendingPromise;
        return pendingPromise;
    }

    async request(cfg: ObsConfig, requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, unknown>> {
        await this.ensureConnected(cfg);
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("OBS WebSocket is not open.");
        }

        const requestId = `wp-${++this.reqCounter}`;
        this.bumpIdleTimer();

        return new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`OBS request '${requestType}' timed out.`));
            }, REQUEST_TIMEOUT_MS);

            this.pending.set(requestId, { resolve, reject, timer });

            const payload: Record<string, unknown> = { requestType, requestId };
            if (requestData) payload.requestData = requestData;

            try {
                this.ws!.send(JSON.stringify({ op: 6, d: payload }));
            } catch (err) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
}

const obs = new ObsConnection();

export async function obsTestConnection(cfg: ObsConfig): Promise<ObsTestResult> {
    try {
        const [ver, vcam, rec, stream] = await Promise.all([
            obs.request(cfg, "GetVersion"),
            obs.request(cfg, "GetVirtualCamStatus").catch(() => ({ outputActive: false })),
            obs.request(cfg, "GetRecordStatus").catch(() => ({ outputActive: false })),
            obs.request(cfg, "GetStreamStatus").catch(() => ({ outputActive: false }))
        ]);
        return {
            ok: true,
            obsVersion: String(ver.obsVersion ?? "unknown"),
            wsVersion: String(ver.obsWebSocketVersion ?? "5"),
            virtualCamActive: Boolean(vcam.outputActive),
            recording: Boolean(rec.outputActive),
            streaming: Boolean(stream.outputActive)
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsGetLiveStatus(cfg: ObsConfig): Promise<ObsLiveStatus> {
    try {
        // Fail closed on GetRecordStatus / GetStreamStatus so transient WS failures are never misread as "not recording/live"
        const [rec, stream, vcam, replay] = await Promise.all([
            obs.request(cfg, "GetRecordStatus"),
            obs.request(cfg, "GetStreamStatus"),
            obs.request(cfg, "GetVirtualCamStatus").catch(() => ({ outputActive: false })),
            obs.request(cfg, "GetReplayBufferStatus").catch(() => ({ outputActive: false }))
        ]);
        return {
            ok: true,
            virtualCamActive: Boolean(vcam.outputActive),
            recording: Boolean(rec.outputActive),
            recordPaused: Boolean(rec.outputPaused),
            streaming: Boolean(stream.outputActive),
            replayBufferActive: Boolean(replay.outputActive)
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSetVirtualCam(cfg: ObsConfig, active: boolean): Promise<ObsActionResult> {
    try {
        const status = await obs.request(cfg, "GetVirtualCamStatus");
        const currentlyActive = Boolean(status.outputActive);
        if (currentlyActive === active) {
            return { ok: true, changed: false, active };
        }
        await obs.request(cfg, active ? "StartVirtualCam" : "StopVirtualCam");
        return { ok: true, changed: true, active };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsGetSnapshot(cfg: ObsConfig): Promise<ObsSnapshot> {
    try {
        const [sceneList, live, inputsRes, collRes] = await Promise.all([
            obs.request(cfg, "GetSceneList"),
            obsGetLiveStatus(cfg),
            obs.request(cfg, "GetInputList").catch(() => ({ inputs: [] })),
            obs.request(cfg, "GetSceneCollectionList").catch(() => ({ currentSceneCollectionName: "", sceneCollections: [] }))
        ]);

        if (!live.ok) {
            return { ok: false, error: live.error || "Could not verify OBS live output status." };
        }

        const currentCollection = String(collRes.currentSceneCollectionName ?? "");
        const collections = (Array.isArray(collRes.sceneCollections) ? collRes.sceneCollections : [])
            .map((c: unknown) => String(c ?? ""))
            .filter(Boolean);

        const currentScene = String(sceneList.currentProgramSceneName ?? "");
        const rawScenes = Array.isArray(sceneList.scenes) ? sceneList.scenes : [];
        const scenes = rawScenes
            .map((s: any) => String(s?.sceneName ?? ""))
            .filter(Boolean)
            .reverse();

        const rawInputs = Array.isArray(inputsRes.inputs) ? inputsRes.inputs : [];
        const audioInputs = rawInputs
            .filter((inp: any) => {
                const kind = String(inp?.inputKind ?? "").toLowerCase();
                return kind.includes("audio") || kind.includes("wasapi") || kind.includes("coreaudio") || kind.includes("pulse") || kind.includes("alsa") || kind.includes("mic");
            })
            .map((inp: any) => String(inp?.inputName ?? ""))
            .filter(Boolean);

        const sceneItems: ObsSceneItemInfo[] = [];
        const filters: ObsFilterInfo[] = [];

        if (currentScene) {
            const seenSources = new Set<string>([currentScene]);
            const sourceEntries: Array<{ sourceName: string; viaScene?: string; }> = [{ sourceName: currentScene }];
            const visitedScenes = new Set<string>([currentScene]);

            // Walk top-level scene items and recurse up to 2 levels into nested scenes/groups (e.g. [BASE] DSLR)
            const walkScene = async (sceneName: string, depth: number, isGroup: boolean) => {
                const reqType = isGroup ? "GetGroupSceneItemList" : "GetSceneItemList";
                const itemsRes = await obs.request(cfg, reqType, { sceneName }).catch(() => ({ sceneItems: [] }));
                const items = Array.isArray(itemsRes.sceneItems) ? itemsRes.sceneItems : [];
                const nestedQueue: Array<{ name: string; isGroup: boolean; }> = [];

                // Reverse so top-most OBS layer appears first
                for (const item of [...items].reverse()) {
                    const sourceName = String((item as any)?.sourceName ?? "");
                    const sceneItemId = Number((item as any)?.sceneItemId);
                    if (!sourceName || !Number.isFinite(sceneItemId)) continue;

                    if (depth === 0 && sceneItems.length < 24) {
                        sceneItems.push({
                            sceneItemId,
                            sourceName,
                            sceneItemEnabled: Boolean((item as any)?.sceneItemEnabled)
                        });
                    }

                    if (!seenSources.has(sourceName) && sourceEntries.length < 28) {
                        seenSources.add(sourceName);
                        sourceEntries.push({
                            sourceName,
                            viaScene: depth > 0 ? sceneName : undefined
                        });
                    }

                    const sourceType = String((item as any)?.sourceType ?? "");
                    const itemIsGroup = Boolean((item as any)?.isGroup);
                    const isNestedScene = sourceType === "OBS_SOURCE_TYPE_SCENE" || itemIsGroup;
                    if (depth < 2 && isNestedScene && !visitedScenes.has(sourceName)) {
                        visitedScenes.add(sourceName);
                        nestedQueue.push({ name: sourceName, isGroup: itemIsGroup });
                    }
                }

                if (nestedQueue.length > 0 && sourceEntries.length < 28) {
                    await Promise.all(
                        nestedQueue.slice(0, 8).map(n => walkScene(n.name, depth + 1, n.isGroup))
                    );
                }
            };

            await walkScene(currentScene, 0, false);

            const filterResults = await Promise.all(
                sourceEntries.map(async entry => {
                    try {
                        const res = await obs.request(cfg, "GetSourceFilterList", { sourceName: entry.sourceName });
                        const list = Array.isArray(res.filters) ? res.filters : [];
                        return list.map((f: any) => ({
                            sourceName: entry.sourceName,
                            filterName: String(f?.filterName ?? ""),
                            filterEnabled: Boolean(f?.filterEnabled),
                            viaScene: entry.viaScene
                        })).filter(f => f.filterName);
                    } catch {
                        return [];
                    }
                })
            );

            const seenFilters = new Set<string>();
            for (const group of filterResults) {
                for (const f of group) {
                    const key = `${f.sourceName}::${f.filterName}`;
                    if (seenFilters.has(key)) continue;
                    seenFilters.add(key);
                    filters.push(f);
                }
            }
        }

        return {
            ok: true,
            virtualCamActive: live.virtualCamActive,
            recording: live.recording,
            recordPaused: live.recordPaused,
            streaming: live.streaming,
            replayBufferActive: live.replayBufferActive,
            currentCollection,
            collections,
            currentScene,
            scenes,
            sceneItems,
            filters,
            audioInputs
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSwitchCollection(cfg: ObsConfig, collectionName: string): Promise<ObsActionResult> {
    try {
        const clean = collectionName.trim();
        if (!clean) return { ok: false, error: "Scene collection name is empty." };

        // Hard safety guard (fail closed): never switch OBS collections if recording/streaming or status cannot be verified
        const live = await obsGetLiveStatus(cfg);
        if (!live.ok) {
            return { ok: false, error: `Blocked: Could not verify OBS recording/live status (${live.error ?? "offline"}).` };
        }
        if (live.recording || live.streaming) {
            return { ok: false, error: "Blocked: OBS is currently recording or streaming." };
        }

        const listRes = await obs.request(cfg, "GetSceneCollectionList").catch(() => ({ currentSceneCollectionName: "" }));
        if (String(listRes.currentSceneCollectionName ?? "") === clean) {
            return { ok: true, changed: false };
        }

        await obs.request(cfg, "SetCurrentSceneCollection", { sceneCollectionName: clean });
        return { ok: true, changed: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSwitchScene(cfg: ObsConfig, sceneName: string): Promise<ObsActionResult> {
    try {
        await obs.request(cfg, "SetCurrentProgramScene", { sceneName });
        return { ok: true, changed: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSetSceneItemEnabled(
    cfg: ObsConfig,
    sceneName: string,
    sceneItemId: number,
    enabled: boolean
): Promise<ObsActionResult> {
    try {
        await obs.request(cfg, "SetSceneItemEnabled", {
            sceneName,
            sceneItemId,
            sceneItemEnabled: enabled
        });
        return { ok: true, changed: true, active: enabled };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSetFilter(
    cfg: ObsConfig,
    sourceName: string,
    filterName: string,
    enabled: boolean
): Promise<ObsActionResult> {
    try {
        await obs.request(cfg, "SetSourceFilterEnabled", {
            sourceName,
            filterName,
            filterEnabled: enabled
        });
        return { ok: true, changed: true, active: enabled };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsToggleRecord(cfg: ObsConfig): Promise<ObsActionResult> {
    try {
        const res = await obs.request(cfg, "ToggleRecord");
        return { ok: true, changed: true, active: Boolean(res.outputActive) };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsToggleRecordPause(cfg: ObsConfig): Promise<ObsActionResult> {
    try {
        const res = await obs.request(cfg, "ToggleRecordPause");
        return { ok: true, changed: true, active: Boolean(res.outputPaused) };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSaveReplay(cfg: ObsConfig, revealInFolder = false): Promise<ObsActionResult> {
    try {
        await obs.request(cfg, "SaveReplayBuffer");
        // Give OBS a moment to flush the replay file before querying its path
        await new Promise(r => setTimeout(r, 450));
        const last = await obs.request(cfg, "GetLastReplayBufferReplay").catch(() => ({ savedReplayPath: "" }));
        const savedPath = String(last.savedReplayPath ?? "");

        if (savedPath) {
            try {
                clipboard.writeText(savedPath);
            } catch {
                // Ignore clipboard errors
            }
            if (revealInFolder && existsSync(savedPath)) {
                try {
                    shell.showItemInFolder(savedPath);
                } catch {
                    // Ignore shell reveal errors
                }
            }
        }
        return { ok: true, changed: true, savedPath: savedPath || undefined };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsSetInputMute(cfg: ObsConfig, inputName: string, muted: boolean): Promise<ObsActionResult> {
    try {
        await obs.request(cfg, "SetInputMute", { inputName, inputMuted: muted });
        return { ok: true, changed: true, active: muted };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

function buildObsLaunchArgs(collection?: string, scene?: string): string[] {
    const args = ["--minimize-to-tray", "--startvirtualcam"];
    const cleanColl = typeof collection === "string" ? collection.trim() : "";
    const cleanScene = typeof scene === "string" ? scene.trim() : "";
    if (cleanColl && !cleanColl.startsWith("-")) {
        args.push("--collection", cleanColl);
    }
    if (cleanScene && !cleanScene.startsWith("-")) {
        args.push("--scene", cleanScene);
    }
    return args;
}

export async function obsLaunchMinimized(collection?: string, scene?: string): Promise<ObsActionResult> {
    try {
        const launchArgs = buildObsLaunchArgs(collection, scene);
        if (process.platform === "win32") {
            const pf = process.env.ProgramFiles || "C:\\Program Files";
            const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
            const localApp = process.env.LOCALAPPDATA || "";
            const candidates = [
                path.join(pf, "obs-studio", "bin", "64bit", "obs64.exe"),
                path.join(pf86, "obs-studio", "bin", "64bit", "obs64.exe"),
                localApp ? path.join(localApp, "Programs", "obs-studio", "bin", "64bit", "obs64.exe") : ""
            ].filter(Boolean);

            const exe = candidates.find(p => existsSync(p));
            if (!exe) {
                return { ok: false, error: "Could not find obs64.exe in standard install folders." };
            }

            // OBS on Windows requires cwd to be its bin/64bit directory to locate locale & data files
            const child = spawn(exe, launchArgs, {
                cwd: path.dirname(exe),
                detached: true,
                stdio: "ignore",
                windowsHide: true
            });
            child.unref();
            return { ok: true, changed: true };
        }

        if (process.platform === "darwin") {
            const child = spawn("open", ["-ga", "OBS", "--args", ...launchArgs], {
                detached: true,
                stdio: "ignore"
            });
            child.unref();
            return { ok: true, changed: true };
        }

        const child = spawn("obs", launchArgs, {
            detached: true,
            stdio: "ignore"
        });
        child.unref();
        return { ok: true, changed: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}
