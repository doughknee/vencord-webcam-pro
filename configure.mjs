/*
 * Safely pre-enables WebcamPro in Vencord's settings.json (atomic write + backup, BOM-safe)
 * and warns if an old QuickCSS mirror rule is present (never deletes user CSS).
 */

import fs from "fs";
import path from "path";

const settingsPath = process.argv[2];
const quickCssPath = process.argv[3];
const optInAutoUpdate = process.argv.includes("--auto-update");

if (!settingsPath) {
    console.error("Usage: node configure.mjs <settings.json> [quickCss.css]");
    process.exit(1);
}

fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

let data = {};
if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "").trim();
    if (raw.length > 0) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`Expected JSON object in ${settingsPath}`);
        }
        data = parsed;
    }
    fs.copyFileSync(settingsPath, `${settingsPath}.bak`);
}

data.plugins = (data.plugins && typeof data.plugins === "object" && !Array.isArray(data.plugins))
    ? data.plugins
    : {};

const wp = (data.plugins.WebcamPro && typeof data.plugins.WebcamPro === "object")
    ? data.plugins.WebcamPro
    : {};

wp.enabled = true;
if (wp.forceQuality === undefined) wp.forceQuality = true;
if (wp.resolution === undefined) wp.resolution = "1920x1080";
if (wp.fps === undefined) wp.fps = 30;
if (wp.minBitrateKbps === undefined) wp.minBitrateKbps = 2500;
if (wp.maxBitrateKbps === undefined) wp.maxBitrateKbps = 6000;
if (wp.preventDegradation === undefined) wp.preventDegradation = true;
if (wp.flipHorizontal === undefined) wp.flipHorizontal = true;
if (wp.flipVertical === undefined) wp.flipVertical = false;
if (wp.showStatsOverlay === undefined) wp.showStatsOverlay = true;
if (wp.showPanelButton === undefined) wp.showPanelButton = true;
if (wp.showVideoButtonMenu === undefined) wp.showVideoButtonMenu = true;
if (wp.obsAutoStreamerMode === undefined) wp.obsAutoStreamerMode = false;
if (optInAutoUpdate) {
    wp.autoUpdate = true;
} else if (wp.autoUpdate === undefined) {
    wp.autoUpdate = false;
}
if (wp.autoReloadOnUpdate === undefined) wp.autoReloadOnUpdate = true;

data.plugins.WebcamPro = wp;

const tmpPath = `${settingsPath}.tmp-${process.pid}`;
fs.writeFileSync(tmpPath, JSON.stringify(data, null, 4) + "\n", "utf8");
fs.renameSync(tmpPath, settingsPath);
console.log(`[+] Enabled WebcamPro in ${settingsPath}`);

if (quickCssPath && fs.existsSync(quickCssPath)) {
    const css = fs.readFileSync(quickCssPath, "utf8");
    if (/mirror_/i.test(css) && /transform\s*:/i.test(css)) {
        console.log("[!] Note: Your quickCss.css contains a mirror_ transform rule. Remove it in Settings -> Vencord -> Edit QuickCSS so WebcamPro's flip toggles control preview mirroring cleanly.");
    }
}
