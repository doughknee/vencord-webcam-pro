/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import http from "http";

export interface AmaranConfig {
    port: number;
}

export interface AmaranStatusResult {
    ok: boolean;
    name?: string;
    connected?: boolean;
    on?: boolean;
    percent?: number;
    kelvin?: number;
    error?: string;
}

const AMARAN_TIMEOUT_MS = 2_500;

function validatePort(portRaw: unknown): number {
    const port = Number(portRaw) || 7779;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Amaran daemon port must be between 1 and 65535.");
    }
    return port;
}

function clampPercent(percent: number): number {
    if (!Number.isFinite(percent)) return 35;
    return Math.round(Math.max(0, Math.min(100, percent)));
}

function requestAmaran(
    port: number,
    method: "GET" | "POST",
    reqPath: string,
    body?: Record<string, unknown>
): Promise<AmaranStatusResult> {
    return new Promise(resolve => {
        const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
        const headers: Record<string, string | number> = {
            Accept: "application/json"
        };
        if (payload) {
            headers["Content-Type"] = "application/json";
            headers["Content-Length"] = payload.length;
        }

        let settled = false;
        const finish = (res: AmaranStatusResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(res);
        };

        // Strictly loopback (127.0.0.1) so this client can never be pointed at remote hosts
        const req = http.request(
            {
                hostname: "127.0.0.1",
                port,
                path: reqPath,
                method,
                headers,
                timeout: AMARAN_TIMEOUT_MS
            },
            res => {
                const chunks: Buffer[] = [];
                res.on("data", chunk => {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                });
                res.on("aborted", () => {
                    finish({ ok: false, error: "Amaran daemon closed response prematurely." });
                });
                res.on("error", err => {
                    finish({ ok: false, error: err?.message || "Amaran daemon response stream error." });
                });
                res.on("close", () => {
                    if (!res.complete) {
                        finish({ ok: false, error: "Amaran daemon connection closed before response finished." });
                    }
                });
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    try {
                        const data = JSON.parse(text) as Record<string, unknown>;
                        const statusOk = (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300;
                        if (!statusOk || data.ok === false) {
                            finish({
                                ok: false,
                                error: String(data.error ?? `HTTP ${res.statusCode ?? 500}`)
                            });
                            return;
                        }
                        finish({
                            ok: true,
                            name: typeof data.name === "string" ? data.name : "Keylight",
                            connected: Boolean(data.connected),
                            on: typeof data.on === "boolean" ? data.on : undefined,
                            percent: typeof data.percent === "number" ? Math.round(data.percent) : undefined,
                            kelvin: typeof data.kelvin === "number" ? Math.round(data.kelvin) : undefined,
                            error: typeof data.error === "string" ? data.error : undefined
                        });
                    } catch {
                        finish({ ok: false, error: "Invalid JSON response from Amaran daemon." });
                    }
                });
            }
        );

        const deadline = setTimeout(() => {
            req.destroy();
            finish({ ok: false, error: "Amaran daemon timed out (is amaran-pc running?)." });
        }, AMARAN_TIMEOUT_MS + 500);

        req.on("timeout", () => {
            req.destroy();
            finish({ ok: false, error: "Amaran daemon timed out (is amaran-pc running?)." });
        });

        req.on("error", err => {
            finish({ ok: false, error: err?.message || "Could not reach Amaran daemon on 127.0.0.1." });
        });

        if (payload) req.write(payload);
        req.end();
    });
}

export async function amaranGetStatus(cfg: AmaranConfig, refresh = false): Promise<AmaranStatusResult> {
    try {
        const port = validatePort(cfg?.port);
        return await requestAmaran(port, "GET", `/status?refresh=${refresh ? "1" : "0"}`);
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function amaranSetPower(cfg: AmaranConfig, on: boolean): Promise<AmaranStatusResult> {
    try {
        const port = validatePort(cfg?.port);
        return await requestAmaran(port, "POST", "/power", { on: Boolean(on) });
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function amaranSetBrightness(cfg: AmaranConfig, percent: number): Promise<AmaranStatusResult> {
    try {
        const port = validatePort(cfg?.port);
        return await requestAmaran(port, "POST", "/brightness", { percent: clampPercent(percent) });
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function amaranSetState(cfg: AmaranConfig, on: boolean, percent?: number): Promise<AmaranStatusResult> {
    try {
        const port = validatePort(cfg?.port);
        const body: Record<string, unknown> = { on: Boolean(on) };
        if (typeof percent === "number" && Number.isFinite(percent)) {
            body.percent = clampPercent(percent);
        }
        return await requestAmaran(port, "POST", "/state", body);
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}
