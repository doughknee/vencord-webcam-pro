/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile } from "child_process";
import { IpcMainInvokeEvent } from "electron";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";

import {
    AmaranConfig,
    amaranGetStatus as runAmaranGetStatus,
    amaranSetBrightness as runAmaranSetBrightness,
    amaranSetPower as runAmaranSetPower,
    amaranSetState as runAmaranSetState,
    AmaranStatusResult
} from "./amaranClient";
import {
    ObsActionResult,
    ObsConfig,
    obsGetLiveStatus as runObsGetLiveStatus,
    obsGetSnapshot as runObsGetSnapshot,
    obsLaunchMinimized as runObsLaunchMinimized,
    ObsLiveStatus,
    obsSaveReplay as runObsSaveReplay,
    obsSetFilter as runObsSetFilter,
    obsSetInputMute as runObsSetInputMute,
    obsSetSceneItemEnabled as runObsSetSceneItemEnabled,
    obsSetVirtualCam as runObsSetVirtualCam,
    ObsSnapshot,
    obsSwitchCollection as runObsSwitchCollection,
    obsSwitchScene as runObsSwitchScene,
    obsTestConnection as runObsTestConnection,
    ObsTestResult,
    obsToggleRecord as runObsToggleRecord,
    obsToggleRecordPause as runObsToggleRecordPause
} from "./obsClient";
import {
    OnAirPayload,
    OnAirWebhookResult,
    sendOnAirWebhook as runSendOnAirWebhook
} from "./onAirClient";

const execFileAsync = promisify(execFile);

const ALLOWED_ORIGIN_RE = /^(?:https:\/\/github\.com\/|git@github\.com:)doughknee\/vencord-webcam-pro(?:\.git)?$/i;
const LOCK_STALE_MS = 5 * 60 * 1000;
const BUILD_MAX_BUFFER = 20 * 1024 * 1024;

export interface UpdateCheckResult {
    status: "up-to-date" | "updated" | "skipped" | "error";
    commit?: string;
    message?: string;
    nativeChanged?: boolean;
    reason?: string;
}

let inFlight: Promise<UpdateCheckResult> | null = null;

function buildSafeEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_ASKPASS: "true"
    };

    const sep = process.platform === "win32" ? ";" : ":";
    const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path") ?? "PATH";
    const current = (env[pathKey] ?? "").split(sep).filter(Boolean);
    const extras: string[] = [];

    if (process.platform === "win32") {
        const pf = process.env.ProgramFiles || "C:\\Program Files";
        for (const p of [path.join(pf, "Git", "cmd"), path.join(pf, "nodejs")]) {
            if (existsSync(p) && !current.some(c => c.toLowerCase() === p.toLowerCase())) {
                extras.push(p);
            }
        }
    } else if (process.platform === "darwin") {
        for (const p of ["/opt/homebrew/bin", "/usr/local/bin"]) {
            if (existsSync(p) && !current.includes(p)) extras.push(p);
        }
    }

    if (extras.length > 0) {
        env[pathKey] = [...current, ...extras].join(sep);
    }
    return env;
}

async function run(cmd: string, args: string[], cwd: string, timeoutMs = 20_000): Promise<string> {
    const { stdout } = await execFileAsync(cmd, args, {
        cwd,
        timeout: timeoutMs,
        maxBuffer: BUILD_MAX_BUFFER,
        windowsHide: true,
        env: buildSafeEnv()
    });
    return stdout.trim();
}

function getStateDir(): string {
    const dir = path.join(os.tmpdir(), "vencord-webcam-pro");
    mkdirSync(dir, { recursive: true });
    return dir;
}

function acquireFileLock(lockPath: string): boolean {
    try {
        if (existsSync(lockPath)) {
            const age = Date.now() - statSync(lockPath).mtimeMs;
            if (age > LOCK_STALE_MS) {
                unlinkSync(lockPath);
            }
        }
        const fd = openSync(lockPath, "wx");
        writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
        closeSync(fd);
        return true;
    } catch {
        return false;
    }
}

function releaseFileLock(lockPath: string) {
    try {
        if (existsSync(lockPath)) unlinkSync(lockPath);
    } catch {
        // Ignore cleanup failure
    }
}

async function runUpdateTransaction(): Promise<UpdateCheckResult> {
    const stateDir = getStateDir();
    const lockPath = path.join(stateDir, "update.lock");
    const builtMarkerPath = path.join(stateDir, "last-built-commit.txt");

    if (!acquireFileLock(lockPath)) {
        return { status: "skipped", reason: "update-in-progress" };
    }

    try {
        // dist/patcher.js runs from <VencordDir>/dist
        const vencordDir = path.resolve(__dirname, "..");
        const pluginDir = path.join(vencordDir, "src", "userplugins", "webcamPro");
        const buildScript = path.join(vencordDir, "scripts", "build", "build.mjs");

        if (!existsSync(path.join(pluginDir, ".git")) || !existsSync(buildScript)) {
            return { status: "skipped", reason: "not-a-git-install" };
        }

        // Fail closed: require expected GitHub origin and main branch
        const originUrl = await run("git", ["remote", "get-url", "origin"], pluginDir, 5_000);
        if (!ALLOWED_ORIGIN_RE.test(originUrl)) {
            return { status: "skipped", reason: "unexpected-origin" };
        }

        const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], pluginDir, 5_000);
        if (branch !== "main") {
            return { status: "skipped", reason: "not-on-main-branch" };
        }

        // Never touch uncommitted local edits
        const dirty = await run("git", ["status", "--porcelain"], pluginDir, 5_000);
        if (dirty.length > 0) {
            return { status: "skipped", reason: "dirty-working-tree" };
        }

        const localHead = await run("git", ["rev-parse", "HEAD"], pluginDir, 5_000);

        // Fetch without interactive credential prompts
        await run("git", ["-c", "credential.helper=", "fetch", "origin", "main"], pluginDir, 20_000);
        const targetSha = await run("git", ["rev-parse", "FETCH_HEAD"], pluginDir, 5_000);

        const lastBuilt = existsSync(builtMarkerPath)
            ? readFileSync(builtMarkerPath, "utf8").trim()
            : localHead;

        if (!targetSha || (localHead === targetSha && lastBuilt === targetSha)) {
            return { status: "up-to-date", commit: localHead.slice(0, 7) };
        }

        // Fail closed on local commits / divergence / force-push: only fast-forward when localHead is an ancestor
        if (localHead !== targetSha) {
            try {
                await run("git", ["merge-base", "--is-ancestor", localHead, targetSha], pluginDir, 5_000);
            } catch {
                return { status: "skipped", reason: "diverged-or-local-commits" };
            }
        }

        let nativeChanged = false;
        if (localHead !== targetSha) {
            const changedFiles = await run("git", ["diff", "--name-only", localHead, targetSha], pluginDir, 5_000)
                .catch(() => "native.ts");
            nativeChanged = changedFiles.split(/\r?\n/).some(f => {
                const name = f.trim();
                return name === "native.ts" || name === "obsClient.ts" || name === "amaranClient.ts" || name === "onAirClient.ts";
            });

            // Fast-forward only to the exact verified SHA
            await run("git", ["merge", "--ff-only", targetSha], pluginDir, 10_000);
        }

        // Build Vencord silently; roll back HEAD on failure so the next launch retries cleanly
        const buildArgs = existsSync(path.join(vencordDir, "scripts", "suppressExperimentalWarnings.js"))
            ? ["--require=./scripts/suppressExperimentalWarnings.js", "scripts/build/build.mjs"]
            : ["scripts/build/build.mjs"];

        try {
            await run("node", buildArgs, vencordDir, 120_000);
        } catch (buildErr) {
            if (localHead !== targetSha) {
                await run("git", ["reset", "--hard", localHead], pluginDir, 10_000).catch(() => {});
            }
            throw buildErr;
        }

        writeFileSync(builtMarkerPath, targetSha, "utf8");
        const subject = await run("git", ["log", "-1", "--pretty=%s"], pluginDir, 5_000).catch(() => "");

        return {
            status: "updated",
            commit: targetSha.slice(0, 7),
            message: subject,
            nativeChanged
        };
    } catch (err) {
        return {
            status: "error",
            reason: err instanceof Error ? err.message : String(err)
        };
    } finally {
        releaseFileLock(lockPath);
    }
}

export async function checkAndUpdate(_event: IpcMainInvokeEvent): Promise<UpdateCheckResult> {
    if (!inFlight) {
        inFlight = runUpdateTransaction().finally(() => {
            inFlight = null;
        });
    }
    return inFlight;
}

export async function obsTestConnection(_event: IpcMainInvokeEvent, cfg: ObsConfig): Promise<ObsTestResult> {
    return runObsTestConnection(cfg);
}

export async function obsGetLiveStatus(_event: IpcMainInvokeEvent, cfg: ObsConfig): Promise<ObsLiveStatus> {
    return runObsGetLiveStatus(cfg);
}

export async function obsSetVirtualCam(_event: IpcMainInvokeEvent, cfg: ObsConfig, active: boolean): Promise<ObsActionResult> {
    return runObsSetVirtualCam(cfg, active);
}

export async function obsGetSnapshot(_event: IpcMainInvokeEvent, cfg: ObsConfig): Promise<ObsSnapshot> {
    return runObsGetSnapshot(cfg);
}

export async function obsSwitchScene(_event: IpcMainInvokeEvent, cfg: ObsConfig, sceneName: string): Promise<ObsActionResult> {
    return runObsSwitchScene(cfg, sceneName);
}

export async function obsSetSceneItemEnabled(
    _event: IpcMainInvokeEvent,
    cfg: ObsConfig,
    sceneName: string,
    sceneItemId: number,
    enabled: boolean
): Promise<ObsActionResult> {
    return runObsSetSceneItemEnabled(cfg, sceneName, sceneItemId, enabled);
}

export async function obsSetFilter(
    _event: IpcMainInvokeEvent,
    cfg: ObsConfig,
    sourceName: string,
    filterName: string,
    enabled: boolean
): Promise<ObsActionResult> {
    return runObsSetFilter(cfg, sourceName, filterName, enabled);
}

export async function obsToggleRecord(_event: IpcMainInvokeEvent, cfg: ObsConfig): Promise<ObsActionResult> {
    return runObsToggleRecord(cfg);
}

export async function obsToggleRecordPause(_event: IpcMainInvokeEvent, cfg: ObsConfig): Promise<ObsActionResult> {
    return runObsToggleRecordPause(cfg);
}

export async function obsSaveReplay(_event: IpcMainInvokeEvent, cfg: ObsConfig, revealInFolder = false): Promise<ObsActionResult> {
    return runObsSaveReplay(cfg, revealInFolder);
}

export async function obsSetInputMute(
    _event: IpcMainInvokeEvent,
    cfg: ObsConfig,
    inputName: string,
    muted: boolean
): Promise<ObsActionResult> {
    return runObsSetInputMute(cfg, inputName, muted);
}

export async function obsSwitchCollection(_event: IpcMainInvokeEvent, cfg: ObsConfig, collectionName: string): Promise<ObsActionResult> {
    return runObsSwitchCollection(cfg, collectionName);
}

export async function obsLaunchMinimized(_event: IpcMainInvokeEvent, collection?: string, scene?: string): Promise<ObsActionResult> {
    return runObsLaunchMinimized(collection, scene);
}

export async function amaranGetStatus(_event: IpcMainInvokeEvent, cfg: AmaranConfig, refresh = false): Promise<AmaranStatusResult> {
    return runAmaranGetStatus(cfg, refresh);
}

export async function amaranSetPower(_event: IpcMainInvokeEvent, cfg: AmaranConfig, on: boolean): Promise<AmaranStatusResult> {
    return runAmaranSetPower(cfg, on);
}

export async function amaranSetBrightness(_event: IpcMainInvokeEvent, cfg: AmaranConfig, percent: number): Promise<AmaranStatusResult> {
    return runAmaranSetBrightness(cfg, percent);
}

export async function amaranSetState(_event: IpcMainInvokeEvent, cfg: AmaranConfig, on: boolean, percent?: number): Promise<AmaranStatusResult> {
    return runAmaranSetState(cfg, on, percent);
}

export async function sendOnAirWebhook(_event: IpcMainInvokeEvent, url: string, payload: OnAirPayload): Promise<OnAirWebhookResult> {
    return runSendOnAirWebhook(url, payload);
}
