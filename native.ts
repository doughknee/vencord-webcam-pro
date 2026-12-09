/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile } from "child_process";
import { IpcMainInvokeEvent } from "electron";
import { existsSync } from "fs";
import path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface UpdateCheckResult {
    status: "up-to-date" | "updated" | "skipped" | "error";
    commit?: string;
    message?: string;
    reason?: string;
}

async function run(cmd: string, args: string[], cwd: string, timeoutMs = 20_000): Promise<string> {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0"
    };
    if (process.platform === "darwin") {
        env.PATH = `${env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;
    }
    const { stdout } = await execFileAsync(cmd, args, {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        env
    });
    return stdout.trim();
}

export async function checkAndUpdate(_event: IpcMainInvokeEvent): Promise<UpdateCheckResult> {
    try {
        // dist/patcher.js runs from <VencordDir>/dist
        const vencordDir = path.resolve(__dirname, "..");
        const pluginDir = path.join(vencordDir, "src", "userplugins", "webcamPro");
        const buildScript = path.join(vencordDir, "scripts", "build", "build.mjs");

        if (!existsSync(path.join(pluginDir, ".git")) || !existsSync(buildScript)) {
            return { status: "skipped", reason: "not-a-git-install" };
        }

        // Never overwrite uncommitted local edits
        const dirty = await run("git", ["status", "--porcelain"], pluginDir, 5_000);
        if (dirty.length > 0) {
            return { status: "skipped", reason: "dirty-working-tree" };
        }

        // Never overwrite unpushed local commits
        try {
            const ahead = await run("git", ["rev-list", "--count", "@{u}..HEAD"], pluginDir, 5_000);
            if (Number(ahead) > 0) {
                return { status: "skipped", reason: "unpushed-local-commits" };
            }
        } catch {
            // Shallow clones without an upstream tracking ref can safely proceed
        }

        const localHead = await run("git", ["rev-parse", "HEAD"], pluginDir, 5_000);
        await run("git", ["fetch", "--depth", "1", "origin", "main"], pluginDir, 15_000);
        const remoteHead = await run("git", ["rev-parse", "FETCH_HEAD"], pluginDir, 5_000);

        if (!remoteHead || localHead === remoteHead) {
            return { status: "up-to-date", commit: localHead.slice(0, 7) };
        }

        await run("git", ["reset", "--hard", "FETCH_HEAD"], pluginDir, 10_000);

        // Rebuild Vencord silently in the background (no visible console window)
        await run(
            "node",
            ["--require=./scripts/suppressExperimentalWarnings.js", "scripts/build/build.mjs"],
            vencordDir,
            60_000
        );

        const subject = await run("git", ["log", "-1", "--pretty=%s"], pluginDir, 5_000).catch(() => "");
        return {
            status: "updated",
            commit: remoteHead.slice(0, 7),
            message: subject
        };
    } catch (err) {
        return {
            status: "error",
            reason: err instanceof Error ? err.message : String(err)
        };
    }
}
