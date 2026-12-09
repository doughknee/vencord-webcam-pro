/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import http from "http";
import https from "https";

export interface OnAirPayload {
    source: "webcam_pro";
    discord_cam: boolean;
    obs_vcam?: boolean;
    obs_recording?: boolean;
    obs_streaming?: boolean;
}

export interface OnAirWebhookResult {
    ok: boolean;
    error?: string;
}

const WEBHOOK_TIMEOUT_MS = 2_500;

function isPrivateLanHost(host: string): boolean {
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    return false;
}

export async function sendOnAirWebhook(urlRaw: string, payload: OnAirPayload): Promise<OnAirWebhookResult> {
    let parsed: URL;
    try {
        parsed = new URL(urlRaw.trim());
    } catch {
        return { ok: false, error: "Invalid On-Air webhook URL." };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "On-Air webhook URL must use http:// or https://." };
    }

    if (!isPrivateLanHost(parsed.hostname)) {
        return { ok: false, error: "On-Air webhook host must be localhost or a private LAN IP." };
    }

    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const transport = parsed.protocol === "https:" ? https : http;

    return new Promise(resolve => {
        let settled = false;
        const finish = (res: OnAirWebhookResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(res);
        };

        const req = transport.request(
            {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
                path: `${parsed.pathname}${parsed.search}`,
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Content-Length": body.length
                },
                timeout: WEBHOOK_TIMEOUT_MS
            },
            res => {
                res.resume();
                res.on("aborted", () => finish({ ok: false, error: "Webhook response aborted." }));
                res.on("error", err => finish({ ok: false, error: err?.message || "Webhook stream error." }));
                res.on("end", () => {
                    const code = res.statusCode ?? 500;
                    finish(code >= 200 && code < 300 ? { ok: true } : { ok: false, error: `HTTP ${code}` });
                });
            }
        );

        const deadline = setTimeout(() => {
            req.destroy();
            finish({ ok: false, error: "On-Air webhook timed out." });
        }, WEBHOOK_TIMEOUT_MS + 500);

        req.on("timeout", () => {
            req.destroy();
            finish({ ok: false, error: "On-Air webhook timed out." });
        });

        req.on("error", err => {
            finish({ ok: false, error: err?.message || "Could not reach On-Air webhook." });
        });

        req.write(body);
        req.end();
    });
}
