/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import crypto from "crypto";

export interface ObsConfig {
    host: string;
    port: number;
    password: string;
}

export interface ObsFilterInfo {
    sourceName: string;
    filterName: string;
    filterEnabled: boolean;
}

export interface ObsSnapshot {
    ok: boolean;
    virtualCamActive?: boolean;
    currentScene?: string;
    scenes?: string[];
    filters?: ObsFilterInfo[];
    error?: string;
}

export interface ObsTestResult {
    ok: boolean;
    obsVersion?: string;
    wsVersion?: string;
    virtualCamActive?: boolean;
    error?: string;
}

export interface ObsActionResult {
    ok: boolean;
    changed?: boolean;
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

        this.connectPromise = new Promise<void>((resolve, reject) => {
            let settled = false;
            const ws = new WebSocket(url);
            this.ws = ws;

            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    this.close("OBS connection timed out");
                    reject(new Error("Timed out connecting to OBS WebSocket."));
                }
            }, REQUEST_TIMEOUT_MS);

            const fail = (msg: string) => {
                clearTimeout(timeout);
                if (!settled) {
                    settled = true;
                    this.close(msg);
                    reject(new Error(msg));
                }
            };

            ws.addEventListener("message", ev => {
                try {
                    const text = typeof ev.data === "string" ? ev.data : String(ev.data);
                    const msg = JSON.parse(text) as { op: number; d?: Record<string, any>; };

                    if (msg.op === 0) {
                        // Hello -> send Identify (op: 1)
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
                        // Identified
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
                fail("Could not connect to OBS WebSocket (is OBS running with WebSocket Server enabled?)");
            });

            ws.addEventListener("close", ev => {
                clearTimeout(timeout);
                const codeMsg = ev.code === 4009
                    ? "OBS WebSocket authentication failed (wrong password)."
                    : `OBS WebSocket closed (code ${ev.code}).`;
                if (!settled) {
                    settled = true;
                    this.close(codeMsg);
                    reject(new Error(codeMsg));
                } else {
                    this.close(codeMsg);
                }
            });
        }).finally(() => {
            this.connectPromise = null;
        });

        return this.connectPromise;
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
        const ver = await obs.request(cfg, "GetVersion");
        const vcam = await obs.request(cfg, "GetVirtualCamStatus").catch(() => ({ outputActive: false }));
        return {
            ok: true,
            obsVersion: String(ver.obsVersion ?? "unknown"),
            wsVersion: String(ver.obsWebSocketVersion ?? "5"),
            virtualCamActive: Boolean(vcam.outputActive)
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
            return { ok: true, changed: false };
        }
        await obs.request(cfg, active ? "StartVirtualCam" : "StopVirtualCam");
        return { ok: true, changed: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function obsGetSnapshot(cfg: ObsConfig): Promise<ObsSnapshot> {
    try {
        const [sceneList, vcam] = await Promise.all([
            obs.request(cfg, "GetSceneList"),
            obs.request(cfg, "GetVirtualCamStatus").catch(() => ({ outputActive: false }))
        ]);

        const currentScene = String(sceneList.currentProgramSceneName ?? "");
        const rawScenes = Array.isArray(sceneList.scenes) ? sceneList.scenes : [];
        // OBS returns scenes in reverse UI order; reverse so it matches OBS's scene list top-to-bottom
        const scenes = rawScenes
            .map((s: any) => String(s?.sceneName ?? ""))
            .filter(Boolean)
            .reverse();

        const filters: ObsFilterInfo[] = [];
        if (currentScene) {
            const itemsRes = await obs.request(cfg, "GetSceneItemList", { sceneName: currentScene }).catch(() => ({ sceneItems: [] }));
            const items = Array.isArray(itemsRes.sceneItems) ? itemsRes.sceneItems : [];
            const seenSources = new Set<string>();

            // Include the scene itself + up to 15 unique sources inside the scene
            const sourceNames: string[] = [currentScene];
            for (const item of items) {
                const name = String((item as any)?.sourceName ?? "");
                if (name && !seenSources.has(name) && sourceNames.length < 16) {
                    seenSources.add(name);
                    sourceNames.push(name);
                }
            }

            const filterResults = await Promise.all(
                sourceNames.map(async sourceName => {
                    try {
                        const res = await obs.request(cfg, "GetSourceFilterList", { sourceName });
                        const list = Array.isArray(res.filters) ? res.filters : [];
                        return list.map((f: any) => ({
                            sourceName,
                            filterName: String(f?.filterName ?? ""),
                            filterEnabled: Boolean(f?.filterEnabled)
                        })).filter(f => f.filterName);
                    } catch {
                        return [];
                    }
                })
            );

            for (const group of filterResults) {
                filters.push(...group);
            }
        }

        return {
            ok: true,
            virtualCamActive: Boolean(vcam.outputActive),
            currentScene,
            scenes,
            filters
        };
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
        return { ok: true, changed: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}
