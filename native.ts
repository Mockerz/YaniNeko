/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RendererSettings } from "@main/settings";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { app, BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
    renameSync,
} from "fs";
import { dirname, join } from "path";

import { defaultPluginVpnDataDir, PluginVpnController, type ProtonLoginPayload, type ProtonOptimizationOptions } from "./vpn-controller";
import * as proton from "./vpn-proton";
import { safeDiagnosticDetail } from "./vpn-types";
import { ErrorReporter } from "./error-reporter";
import {
    decryptSessionBackup,
    deviceCredentials,
    devicePost,
    encryptSessionBackup,
    sessionBackupRequest,
} from "./device-client";
import manifest from "./manifest.json";

const PLUGIN_SETTINGS_KEY = "LefferzinBypass";
const LEGACY_SETTINGS_KEY = "Lefferzin Bypass";
const MAX_LOG_LINES = 400;
const MAX_LOG_BYTES = 256 * 1024;
const CAPTCHA_IPC_CHANNEL = "lefferzin-plugin-proton-captcha-response";
const CAPTCHA_TIMEOUT_MS = 120_000;
const QUICK_ROUTE_PAUSE_MS = 5_000;

const VPN_DATA_DIR = defaultPluginVpnDataDir();
const GUI_DATA_DIR = dirname(VPN_DATA_DIR);
const LOG_FILE = join(VPN_DATA_DIR, "plugin-vpn.log");
const ROUTE_INFO_FILE = join(VPN_DATA_DIR, "route-info.json");
type NativeNotification = { id: string; at: number; phase: string; name?: string; description?: string; imageKey?: string };
const restartNotifications: NativeNotification[] = [];
const ONLINE_COUNTER_URL = "https://painel.jettapi.cloud";
const PROTON_SESSION_FILE = proton.protonSessionFile(VPN_DATA_DIR);
const counterDefaultSessionId = randomUUID();
let counterRequest: Promise<number | null> | null = null;
let counterLastAttempt = 0;
let counterValue: number | null = null;
let counterSuccessAt = 0;
let counterContext: [unknown, unknown] | null = null;
let counterGeneration = 0;
let counterRoute: { server: string | null; country: string | null; city: string | null; label: string | null } | null = null;
let counterRouteBusy = false;
let counterRouteAt = 0;
let counterVpnActive: boolean | null = null;
let counterDirectFallbackNoticeAt = 0;
let remoteBusy = false;
let remoteResult: { id: string; success: boolean; message: string; data?: unknown } | null = null;
let sessionBackupRestore: Promise<boolean> | null = null;
let sessionBackupNextAttempt = 0;

function postOnlineCounterDirect(body: string): Promise<unknown> {
    if (process.platform !== "win32") return Promise.reject(new Error("Direct heartbeat is only available on Windows"));
    const script = [
        "$ErrorActionPreference = 'Stop'",
        "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
        "$utf8 = [System.Text.UTF8Encoding]::new($false)",
        "[Console]::InputEncoding = $utf8",
        "[Console]::OutputEncoding = $utf8",
        "$body = [Console]::In.ReadToEnd()",
        `$response = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 15 -Uri '${ONLINE_COUNTER_URL}/heartbeat' -Method Post -ContentType 'application/json; charset=utf-8' -Headers @{ 'ngrok-skip-browser-warning' = '1' } -Body $body`,
        "[Console]::Out.Write($response.Content)",
    ].join("; ");

    return new Promise((resolve, reject) => {
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
                windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (error) {
            reject(error);
            return;
        }

        let stdout = "";
        let settled = false;
        const finish = (error?: Error, value?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (error) reject(error);
            else resolve(value);
        };
        const timeout = setTimeout(() => {
            try { child.kill(); } catch {}
            finish(new Error("Direct heartbeat timed out"));
        }, 20000);
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", chunk => {
            stdout += chunk;
            if (stdout.length > 16384) {
                try { child.kill(); } catch {}
                finish(new Error("Direct heartbeat response was too large"));
            }
        });
        child.once("error", error => finish(error));
        child.once("close", code => {
            if (code !== 0) {
                finish(new Error(`Direct heartbeat failed (PowerShell exit ${code ?? "unknown"})`));
                return;
            }
            try { finish(undefined, JSON.parse(stdout.trim())); }
            catch { finish(new Error("Direct heartbeat returned invalid JSON")); }
        });
        child.stdin?.once("error", error => finish(error));
        child.stdin?.end(body, "utf8");
    });
}

export async function heartbeatOnlineCounter(_: IpcMainInvokeEvent, discordUsername?: unknown, sessionId?: unknown): Promise<number | null> {
    counterContext = [discordUsername, sessionId];
    if (!pluginEnabled()) {
        counterValue = null;
        return null;
    }
    if (counterRequest) return counterRequest;
    if (Date.now() - counterLastAttempt < 25000) return counterValue;
    counterLastAttempt = Date.now();
    const generation = counterGeneration;
    counterRequest = (async () => {
        try {
            const file = join(VPN_DATA_DIR, "online-installation-id.txt");
            let id = "";
            try { id = readFileSync(file, "utf8").trim(); } catch {}
            if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) {
                id = randomUUID();
                mkdirSync(VPN_DATA_DIR, { recursive: true });
                writeFileSync(file, id, { encoding: "utf8", mode: 0o600 });
            }
            const route = Date.now() - counterRouteAt < 60000 ? counterRoute : null;
            if (!counterRouteBusy) {
                counterRouteBusy = true;
                void controller.getStatus().then(status => {
                const text = (value: unknown) => typeof value === "string" && value.trim() ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160) : null;
                counterRoute = status.active ? { server: text(status.routeId), country: text(status.routeCountry), city: text(status.routeCity), label: text(status.routeLabel) } : null;
                counterRouteAt = Date.now();
                counterVpnActive = status.active;
                }).catch(() => { counterRoute = null; counterVpnActive = null; }).finally(() => { counterRouteBusy = false; });
            }
            const currentSession = typeof sessionId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(sessionId) ? sessionId : counterDefaultSessionId;
            const body = JSON.stringify({ installationId: id, sessionId: currentSession, version: manifest.version, route,
                ...(typeof discordUsername === "string" && discordUsername.trim() && discordUsername.length <= 64 && !/[\x00-\x1f\x7f]/.test(discordUsername)
                    ? { username: discordUsername.trim() } : {}) });
            const viaVpn = async () => {
                const response = await fetch(`${ONLINE_COUNTER_URL}/heartbeat`, {
                    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
                    headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "1" }, body,
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.json();
            };
            const direct = async () => {
                const value = await postOnlineCounterDirect(body);
                if (Date.now() - counterDirectFallbackNoticeAt >= 300000) {
                    log("info", "contador: heartbeat confirmado pela rota direta; somente este pedido evita a VPN");
                    counterDirectFallbackNoticeAt = Date.now();
                }
                return value;
            };
            let result: any;
            if (counterVpnActive === true) {
                try {
                    result = await direct();
                } catch (directError) {
                    try { result = await viaVpn(); }
                    catch (vpnError) { throw new Error(`direta: ${safeDiagnosticDetail(directError)}; VPN: ${safeDiagnosticDetail(vpnError)}`); }
                }
            } else {
                try { result = await viaVpn(); }
                catch (vpnError) {
                    try { result = await direct(); }
                    catch (directError) { throw new Error(`VPN: ${safeDiagnosticDetail(vpnError)}; direta: ${safeDiagnosticDetail(directError)}`); }
                }
            }
            if (!Number.isSafeInteger(result?.online) || result.online < 0 || result.online > 100000) throw new Error("Invalid counter");
            if (generation !== counterGeneration || !pluginEnabled()) return null;
            counterValue = result.online;
            counterSuccessAt = Date.now();
        } catch (error) {
            // Optional presence data must not affect the VPN or trigger support reports.
            if (generation === counterGeneration && Date.now() - counterSuccessAt >= 180000) counterValue = null;
            log("warn", "contador: falha no heartbeat; nova tentativa em 30s", { erro: safeDiagnosticDetail(error) });
        }
        return counterValue;
    })();
    try { return await counterRequest; } finally { counterRequest = null; }
}

/** Stop heartbeats immediately when the Discord account/plugin session ends. */
export function stopOnlineCounter(_: IpcMainInvokeEvent): void {
    counterGeneration++;
    counterContext = null;
    counterValue = null;
    counterSuccessAt = 0;
    counterLastAttempt = 0;
}

export function getAutoUpdateNotifications(_: IpcMainInvokeEvent, since: unknown) {
    const events: NativeNotification[] = [];
    if (typeof since !== "number" || !Number.isFinite(since)) return events;
    events.push(...restartNotifications.filter(event => event.at >= since));
    // Works for both dist/ and the versioned .yanineko-updates/releases/<id>/.
    let directory = __dirname;
    for (let depth = 0; depth < 6; depth++) {
        const base = join(directory, ".yanineko-updates");
        if (existsSync(join(base, "active.json"))) {
            try {
                const config = join(base, "config.json");
                if (existsSync(config) && JSON.parse(readFileSync(config, "utf8"))?.localOnly === true) return events;
                const file = join(base, "notifications.json");
                if (statSync(file).size > 32 * 1024) return events;
                const value: unknown = JSON.parse(readFileSync(file, "utf8"));
                if (!Array.isArray(value)) return events;
                for (const event of value.slice(-20)) {
                    if (event && typeof event.id === "string" && event.id.length <= 64
                        && typeof event.at === "number" && Number.isFinite(event.at) && event.at >= since
                        && ["checking", "available", "ready", "current", "error"].includes(event.phase)) {
                        events.push({ id: event.id, at: event.at, phase: event.phase });
                    }
                }
            } catch { /* Missing/partially unavailable notifications are optional. */ }
            return events;
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return events;
}
function saveRouteInfo(routeId: string | null, pingMs: number | null): void {
    try {
        mkdirSync(dirname(ROUTE_INFO_FILE), { recursive: true });
        writeFileSync(ROUTE_INFO_FILE, JSON.stringify({ routeId, pingMs, updatedAt: Date.now() }));
    } catch {
        // Nao faz nada se nao conseguir salvar.
    }
}

function readRouteInfo(): { routeId: string | null; pingMs: number | null } {
    try {
        if (!existsSync(ROUTE_INFO_FILE)) return { routeId: null, pingMs: null };
        const raw = readFileSync(ROUTE_INFO_FILE, "utf8");
        const data = JSON.parse(raw) as { routeId?: unknown; pingMs?: unknown };
        const routeId = typeof data.routeId === "string" && data.routeId.trim() ? data.routeId.trim() : null;
        const pingMs = typeof data.pingMs === "number" && Number.isFinite(data.pingMs) && data.pingMs >= 0 ? data.pingMs : null;
        return { routeId, pingMs };
    } catch {
        return { routeId: null, pingMs: null };
    }
}

function extractRouteIdFromEndpoint(endpoint: unknown): string | null {
    if (typeof endpoint !== "string" || !endpoint || endpoint.startsWith("[")) return null;
    const withoutPort = endpoint.includes(":") ? endpoint.slice(0, endpoint.indexOf(":")) : endpoint;
    // Endpoints Proton são IPs; o primeiro octeto ("194") não identifica rota.
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(withoutPort)) return null;
    const parts = withoutPort.split(".").filter(Boolean);
    if (!parts.length) return null;
    return parts[0].trim().toLowerCase() || null;
}

const history: string[] = [];
const errorReporter = new ErrorReporter({
    relay: (text, filename) => devicePost(ONLINE_COUNTER_URL, VPN_DATA_DIR, "/reports", { text, filename }),
    enabled: () => true,
    version: manifest.version,
    diagnostic: () => {
        let detail = history.join("\n");
        let directory = __dirname;
        for (let depth = 0; depth < 6; depth++) {
            const file = join(directory, ".yanineko-updates", "updater.log");
            try {
                if (statSync(file).size <= 1024 * 1024) {
                    detail += `\n\nUpdater:\n${readFileSync(file, "utf8").slice(-10000)}`;
                    break;
                }
            } catch { /* Optional updater log. */ }
            const parent = dirname(directory);
            if (parent === directory) break;
            directory = parent;
        }
        const username = pluginSettings().protonUsername;
        if (typeof username === "string" && username) detail = detail.split(username).join("<conta Proton removida>");
        return detail;
    },
    status: message => log("info", message),
});
let quitting = false;

type PluginSettingsRecord = Record<string, unknown>;

function pluginSettings(): PluginSettingsRecord {
    const root = RendererSettings.plain as { plugins?: unknown };
    const plugins = root.plugins;
    if (plugins === null || typeof plugins !== "object") return {};
    const current = (plugins as Record<string, unknown>)[PLUGIN_SETTINGS_KEY];
    if (current !== null && typeof current === "object" && Object.keys(current as object).length > 0) {
        return current as PluginSettingsRecord;
    }
    const legacy = (plugins as Record<string, unknown>)[LEGACY_SETTINGS_KEY];
    if (legacy !== null && typeof legacy === "object") {
        try {
            if (!RendererSettings.store.plugins) RendererSettings.store.plugins = {};
            (RendererSettings.store.plugins as Record<string, PluginSettingsRecord>)[PLUGIN_SETTINGS_KEY] = { ...(legacy as PluginSettingsRecord) };
            log("info", "configuracoes migradas da chave antiga para a nova");
        } catch { /* ignora se nao conseguir migrar agora */ }
        return legacy as PluginSettingsRecord;
    }
    return {};
}

function updaterInstallation(): { root: string; configPath: string; config: Record<string, unknown> } | null {
    let directory = __dirname;
    for (let depth = 0; depth < 8; depth++) {
        const base = join(directory, ".yanineko-updates");
        const activePath = join(base, "active.json");
        if (existsSync(activePath)) {
            try {
                const configPath = join(base, "config.json");
                const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
                return { root: directory, configPath, config: config && typeof config === "object" ? config : {} };
            } catch { return null; }
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return null;
}

function syncUpdateFrequency(): void {
    const install = updaterInstallation();
    if (!install) return;
    const frequency = pluginSettings().updateFrequency;
    const updateIntervalMs = frequency === "daily" ? 24 * 60 * 60 * 1000 : 3 * 60 * 60 * 1000;
    const updateOnStartupOnly = frequency === "startup";
    if (install.config.updateIntervalMs === updateIntervalMs && (install.config.updateOnStartupOnly === true) === updateOnStartupOnly) return;
    try {
        const temporary = `${install.configPath}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify({ ...install.config, updateIntervalMs, updateOnStartupOnly }, null, 2));
        renameSync(temporary, install.configPath);
    } catch (error) { log("warn", "nao foi possivel salvar a frequencia de atualizacao", { erro: safeDiagnosticDetail(error, 300) }); }
}

function requestForcedUpdate(): Promise<{ success: boolean; message: string }> {
    const install = updaterInstallation();
    if (!install) return Promise.resolve({ success: false, message: "Atualizador nao encontrado nesta instalacao." });
    if (install.config.localOnly === true) return Promise.resolve({ success: false, message: "Esta instalacao local esta protegida contra atualizacoes remotas." });
    try {
        const active = JSON.parse(readFileSync(join(install.root, ".yanineko-updates", "active.json"), "utf8"));
        if (typeof active.active !== "string" || !/^(?:[a-f0-9]{40}|local-[a-f0-9]{32})$/.test(active.active)) throw new Error("Revisao ativa invalida.");
        const worker = join(install.root, ".yanineko-updates", "releases", active.active, "auto-update.cjs");
        const node = typeof install.config.node === "string" && existsSync(install.config.node) ? install.config.node : null;
        if (!node || !existsSync(worker)) throw new Error("Executavel Node ou arquivo do atualizador nao encontrado.");
        const child = spawn(node, [worker, "--force-check", install.root], { detached: true, windowsHide: true, stdio: "ignore" });
        child.once("error", error => log("error", "falha ao iniciar verificacao forcada de atualizacao", { erro: safeDiagnosticDetail(error, 300) }));
        child.unref();
        return Promise.resolve({ success: true, message: "Verificacao forcada iniciada; a atualizacao sera aplicada pelo fluxo automatico." });
    } catch (error) {
        return Promise.resolve({ success: false, message: safeDiagnosticDetail(error, 300) });
    }
}

function pluginEnabled(): boolean {
    const current = pluginSettings();
    if (current.enabled === true) return true;
    const root = RendererSettings.plain as { plugins?: unknown };
    const plugins = root.plugins;
    if (plugins === null || typeof plugins !== "object") return false;
    const legacy = (plugins as Record<string, unknown>)[LEGACY_SETTINGS_KEY];
    return legacy !== null && typeof legacy === "object" && (legacy as PluginSettingsRecord).enabled === true;
}

function controllerSettings(): PluginSettingsRecord {
    const stored = pluginSettings();
    return {
        mode: "proton",
        protonUsername: typeof stored.protonUsername === "string" ? stored.protonUsername : "",
        protonCountry: typeof stored.protonCountry === "string" ? stored.protonCountry : "",
        protonFreeOnly: stored.protonFreeOnly !== false,
        protonAutoPing: stored.protonAutoPing !== false,
    };
}

function describeData(data: Record<string, unknown> | undefined): string {
    if (!data) return "";
    return Object.entries(data)
        .map(([key, value]) => {
            let printed: string;
            try { printed = typeof value === "string" ? value : JSON.stringify(value) ?? String(value); } catch { printed = String(value); }
            return `${key}=${safeDiagnosticDetail(printed, 2000)}`;
        })
        .join(" ");
}

function log(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void {
    const detail = describeData(data);
    const line = `${new Date().toISOString().slice(11, 23)} [${level}] ${safeDiagnosticDetail(message, 1500)}${detail ? ` | ${detail}` : ""}`;
    history.push(line);
    while (history.length > MAX_LOG_LINES) history.shift();
    if (level === "error") {
        const username = pluginSettings().protonUsername;
        errorReporter.capture(typeof username === "string" && username ? line.split(username).join("<conta Proton removida>") : line);
    }

    try {
        mkdirSync(VPN_DATA_DIR, { recursive: true });
        if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > MAX_LOG_BYTES)
            writeFileSync(LOG_FILE, readFileSync(LOG_FILE, "utf8").slice(-Math.floor(MAX_LOG_BYTES / 2)), "utf8");
        appendFileSync(LOG_FILE, `${line}\n`, "utf8");
    } catch (error) {
        // Diagnóstico nunca pode impedir o Discord de continuar abrindo.
        if (history.length < MAX_LOG_LINES)
            history.push(`${new Date().toISOString().slice(11, 23)} [warn] não consegui gravar o log: ${safeDiagnosticDetail(error)}`);
    }
}

const controller = new PluginVpnController({
    dataDir: VPN_DATA_DIR,
    guiDataDir: GUI_DATA_DIR,
    readSettings: controllerSettings,
    isEnabled: pluginEnabled,
    log,
});

export function logFromRenderer(_: IpcMainInvokeEvent, message: unknown): void {
    if (typeof message === "string" && message.trim()) log("info", message.slice(0, 2000));
}

export function setReportUsername(_: IpcMainInvokeEvent, username: unknown): void {
    errorReporter.setUsername(username);
}

export function reportRendererError(_: IpcMainInvokeEvent, message: unknown): void {
    if (typeof message === "string" && message.trim()) log("error", message.slice(0, 2000));
}

function setStoredUsername(username: string): boolean {
    try {
        if (!RendererSettings.store.plugins) RendererSettings.store.plugins = {};
        const plugins = RendererSettings.store.plugins as Record<string, PluginSettingsRecord>;
        const stored = plugins[PLUGIN_SETTINGS_KEY] ??= {};
        stored.protonUsername = username;
        if (!username && plugins[LEGACY_SETTINGS_KEY]) plugins[LEGACY_SETTINGS_KEY].protonUsername = "";
        return true;
    } catch (error) {
        log("warn", "não consegui atualizar o usuário Proton nas configurações", { erro: error });
        return false;
    }
}

function readUsableProtonSession(): string | null {
    try {
        const raw = readFileSync(PROTON_SESSION_FILE, "utf8");
        return readSessionUsername(raw) ? raw : null;
    } catch { return null; }
}

function hasLocalProtonSession(): boolean {
    try {
        const raw = readFileSync(PROTON_SESSION_FILE, "utf8");
        return proton.isProtectedProtonSession(raw) || Boolean(readSessionUsername(raw));
    } catch (error) {
        // Uma falha de leitura não prova que o arquivo de sessão está ausente.
        return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
}

async function backupProtonSession(): Promise<boolean> {
    const raw = readUsableProtonSession();
    if (!raw) return false;
    const { secret } = deviceCredentials(VPN_DATA_DIR);
    const response = await sessionBackupRequest(ONLINE_COUNTER_URL, VPN_DATA_DIR, "put", encryptSessionBackup(secret, raw));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    sessionBackupNextAttempt = 0;
    log("info", "backup criptografado da sessão Proton salvo no servidor");
    return true;
}

function restoreProtonSession(): Promise<boolean> {
    if (hasLocalProtonSession()) return Promise.resolve(false);
    if (Date.now() < sessionBackupNextAttempt) return Promise.resolve(false);
    if (sessionBackupRestore) return sessionBackupRestore;
    sessionBackupNextAttempt = Date.now() + 60_000;
    const task = (async () => {
        const { secret } = deviceCredentials(VPN_DATA_DIR);
        const response = await sessionBackupRequest(ONLINE_COUNTER_URL, VPN_DATA_DIR, "get");
        if (response.status === 404) return false;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json() as { backup?: unknown };
        if (body.backup === null || body.backup === undefined) return false;
        const raw = decryptSessionBackup(secret, body.backup);
        if (!raw) throw new Error("backup de sessão inválido ou não pertence a uma conta Proton");
        const username = readSessionUsername(raw);
        if (!username) throw new Error("backup de sessão inválido ou não pertence a uma conta Proton");
        const configuredUsername = controllerSettings().protonUsername.trim();
        if (configuredUsername && configuredUsername.toLowerCase() !== username.toLowerCase())
            throw new Error("o backup remoto pertence a outra conta Proton");
        if (hasLocalProtonSession()) return false;
        const temporary = `${PROTON_SESSION_FILE}.${process.pid}.restore.tmp`;
        mkdirSync(VPN_DATA_DIR, { recursive: true });
        writeFileSync(temporary, raw, { encoding: "utf8", mode: 0o600 });
        renameSync(temporary, PROTON_SESSION_FILE);
        if (!setStoredUsername(username)) throw new Error("não consegui restaurar o usuário Proton nas configurações");
        sessionBackupNextAttempt = 0;
        log("info", "sessão Proton restaurada do backup criptografado");
        return true;
    })();
    sessionBackupRestore = task.finally(() => { sessionBackupRestore = null; });
    return sessionBackupRestore;
}

function readSessionUsername(raw: string): string | null {
    try {
        const value = JSON.parse(raw) as { username?: unknown };
        return typeof value.username === "string" && value.username.trim() ? value.username.trim() : null;
    } catch { return null; }
}

async function deleteProtonSessionBackup(): Promise<boolean> {
    const response = await sessionBackupRequest(ONLINE_COUNTER_URL, VPN_DATA_DIR, "delete");
    if (response.status === 404) return true;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    log("info", "backup remoto da sessão Proton apagado");
    return true;
}

function cleanLoginPayload(value: unknown): ProtonLoginPayload {
    if (value === null || typeof value !== "object") throw new Error("Informe os dados de login Proton.");
    const raw = value as Record<string, unknown>;
    const username = typeof raw.username === "string" ? raw.username.trim().slice(0, 320) : "";
    const password = typeof raw.password === "string" ? raw.password.slice(0, 2048) : undefined;
    const twoFactorCode = typeof raw.twoFactorCode === "string" ? raw.twoFactorCode.trim().slice(0, 64) : undefined;
    if (!username) throw new Error("Informe o usuário Proton.");
    if (!password) throw new Error("Informe a senha Proton.");
    return { username, password, twoFactorCode };
}

function cleanPresenceText(value: unknown, max: number): string | null {
    if (typeof value !== "string" || value.length > max || /[\x00-\x1f\x7f]/.test(value)) return null;
    const text = value.trim();
    return text ? text : null;
}

function cleanPresenceAssetKey(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const key = value.trim().toLowerCase();
    return /^[a-z0-9_-]{1,128}$/.test(key) ? key : null;
}

function cleanOptimizationOptions(value: unknown): ProtonOptimizationOptions {
    const raw = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
    const country = typeof raw.country === "string" ? raw.country.trim().slice(0, 128) : undefined;
    const serverId = typeof raw.serverId === "string" ? raw.serverId.trim().slice(0, 160) : undefined;
    const requestId = typeof raw.requestId === "string" ? raw.requestId.trim().slice(0, 120) : undefined;
    return {
        country,
        serverId,
        freeOnly: typeof raw.freeOnly === "boolean" ? raw.freeOnly : undefined,
        autoPing: raw.autoPing !== false,
        speedTest: raw.speedTest === true,
        requestId,
    };
}

function writeCaptchaPreload(): string {
    const target = join(VPN_DATA_DIR, "captcha-preload.cjs");
    const source = `"use strict";\nconst { ipcRenderer } = require("electron");\nconst accepted = new Set(["pm_captcha", "proton_captcha"]);\nwindow.addEventListener("message", event => {\n  const data = event.data;\n  if (!data || !accepted.has(data.type) || typeof data.token !== "string" || data.token.length > 16384) return;\n  ipcRenderer.send(${JSON.stringify(CAPTCHA_IPC_CHANNEL)}, { type: data.type, token: data.token });\n});\n`;
    mkdirSync(VPN_DATA_DIR, { recursive: true });
    try {
        if (readFileSync(target, "utf8") !== source) writeFileSync(target, source, { encoding: "utf8", mode: 0o600 });
    } catch {
        writeFileSync(target, source, { encoding: "utf8", mode: 0o600 });
    }
    return target;
}

function allowedCaptchaNavigation(rawUrl: string, challenge: { origin: string }): boolean {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === "https:"
            && parsed.origin === challenge.origin
            && parsed.pathname === "/core/v4/captcha";
    } catch {
        return false;
    }
}

type CaptchaResult =
    | { ok: true; token: string }
    | { ok: false; code: "CAPTCHA_CANCELLED" | "CAPTCHA_INVALID"; message: string };

function solveCaptcha(rawUrl: string, parent: BrowserWindow | null): Promise<CaptchaResult> {
    const challenge = proton.parseCaptchaUrl(rawUrl);
    if (!challenge) return Promise.resolve({ ok: false, code: "CAPTCHA_INVALID", message: "O Proton forneceu um endereço de CAPTCHA inválido." });

    let preload: string;
    try { preload = writeCaptchaPreload(); }
    catch { return Promise.resolve({ ok: false, code: "CAPTCHA_INVALID", message: "Não foi possível preparar a captura do CAPTCHA." }); }

    return new Promise(resolve => {
        let settled = false;
        let invalidMessages = 0;
        const captchaWindow = new BrowserWindow({
            width: 520,
            height: 700,
            minWidth: 420,
            minHeight: 560,
            parent: parent && !parent.isDestroyed() ? parent : undefined,
            modal: Boolean(parent && !parent.isDestroyed()),
            show: false,
            autoHideMenuBar: true,
            title: "Verificação de segurança Proton",
            backgroundColor: "#17171c",
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                devTools: false,
                safeDialogs: true,
                spellcheck: false,
                preload,
                partition: `golive-plugin-captcha-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            },
        });
        const captchaSession = captchaWindow.webContents.session;
        const preventDownload = (event: Electron.Event) => event.preventDefault();
        const onCaptchaResponse = (event: IpcMainEvent, message: { type?: unknown; token?: unknown }) => {
            if (settled || event.sender !== captchaWindow.webContents) return;
            if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return;
            if (!allowedCaptchaNavigation(event.senderFrame.url, challenge)) return;
            if (message?.type !== "pm_captcha" && message?.type !== "proton_captcha") return;
            if (proton.validateCaptchaResponse(message.token, challenge.challenge)) {
                finish({ ok: true, token: message.token });
                return;
            }
            invalidMessages++;
            if (invalidMessages >= 10)
                finish({ ok: false, code: "CAPTCHA_INVALID", message: "O CAPTCHA retornou uma resposta inválida. Tente novamente." });
        };
        const finish = (result: CaptchaResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            ipcMain.removeListener(CAPTCHA_IPC_CHANNEL, onCaptchaResponse);
            captchaSession.removeListener("will-download", preventDownload);
            resolve(result);
            if (!captchaWindow.isDestroyed()) captchaWindow.destroy();
        };
        const timeout = setTimeout(() => finish({ ok: false, code: "CAPTCHA_INVALID", message: "A verificação expirou. Inicie o login novamente." }), CAPTCHA_TIMEOUT_MS);
        timeout.unref?.();

        captchaSession.on("will-download", preventDownload);
        captchaSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
        captchaWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        captchaWindow.webContents.on("will-attach-webview", event => event.preventDefault());
        const guardNavigation = (event: Electron.Event, targetUrl: string) => {
            if (!allowedCaptchaNavigation(targetUrl, challenge)) event.preventDefault();
        };
        captchaWindow.webContents.on("will-navigate", guardNavigation);
        captchaWindow.webContents.on("will-redirect", guardNavigation);
        captchaWindow.webContents.on("did-fail-load", (_event, errorCode, _description, _validatedUrl, isMainFrame) => {
            if (isMainFrame && errorCode !== -3)
                finish({ ok: false, code: "CAPTCHA_INVALID", message: "Não foi possível carregar o CAPTCHA oficial da Proton." });
        });
        captchaWindow.webContents.on("preload-error", (_event, preloadPath) => {
            if (preloadPath === preload)
                finish({ ok: false, code: "CAPTCHA_INVALID", message: "Não foi possível preparar a captura do CAPTCHA." });
        });
        captchaWindow.once("ready-to-show", () => { if (!settled) captchaWindow.show(); });
        captchaWindow.once("close", () => {
            if (!settled) finish({ ok: false, code: "CAPTCHA_CANCELLED", message: "Verificação cancelada. Nenhuma credencial foi alterada." });
        });
        captchaWindow.once("closed", () => {
            if (!settled) finish({ ok: false, code: "CAPTCHA_CANCELLED", message: "Verificação cancelada. Nenhuma credencial foi alterada." });
        });
        ipcMain.on(CAPTCHA_IPC_CHANNEL, onCaptchaResponse);
        void captchaWindow.loadURL(challenge.url).catch(() => {
            finish({ ok: false, code: "CAPTCHA_INVALID", message: "Não foi possível abrir o CAPTCHA oficial da Proton." });
        });
    });
}

export function enable(_: IpcMainInvokeEvent, relaunch: unknown = false, automatic: unknown = false) {
    const shouldRelaunch = relaunch === true || relaunch === "true";
    return controller.enable(shouldRelaunch, automatic === true);
}

export function recoverAndStart(_: IpcMainInvokeEvent) {
    return controller.recoverAndStart();
}

export function shutdown(_: IpcMainInvokeEvent, relaunch: unknown = false) {
    const shouldRelaunch = relaunch === true || relaunch === "true";
    return controller.shutdown(shouldRelaunch);
}

export function wipeWireSock(_: IpcMainInvokeEvent) {
    return controller.wipeEverything();
}

export async function fullLogout(_: IpcMainInvokeEvent): Promise<{
    success: boolean;
    wipedStopped?: boolean;
    servicesDeleted?: number;
    protonSessionRemoved?: boolean;
    backupDeleted?: boolean;
    shutdownSuccess?: boolean;
    error?: string;
}> {
    quitting = true;
    log("info", "fullLogout: inicio do logout completo atomico");

    let wipedStopped = false;
    let servicesDeleted = 0;
    let shutdownSuccess = false;
    let protonSessionRemoved = false;
    let backupDeleted = false;

    try {
        try {
            // Logout normal só encerra a sessão pertencente ao plugin. Nunca
            // use a limpeza nuclear aqui: outro plugin/GUI pode estar usando
            // WireSock ao mesmo tempo.
            const shutdownResult = await controller.shutdown(false, false);
            wipedStopped = shutdownResult.success === true;
            shutdownSuccess = shutdownResult.success === true;
            log("info", "fullLogout: shutdown próprio concluido", { sucesso: shutdownSuccess, estado: shutdownResult.state, erro: shutdownResult.error });
        } catch (error) {
            log("error", "fullLogout: shutdown lancou excecao, continuando mesmo assim", { erro: safeDiagnosticDetail(error) });
        }

        if (!shutdownSuccess) {
            quitting = false;
            return {
                success: false,
                wipedStopped,
                servicesDeleted,
                shutdownSuccess,
                protonSessionRemoved: false,
                backupDeleted: false,
                error: "A VPN não foi encerrada porque o WireSock não pôde ser confirmado como pertencente ao plugin. O perfil e a sessão Proton foram preservados.",
            };
        }

        try {
            backupDeleted = await deleteProtonSessionBackup();
        } catch (error) {
            quitting = false;
            log("error", "fullLogout: não consegui apagar o backup remoto; sessão local preservada", { erro: safeDiagnosticDetail(error) });
            return {
                success: false,
                wipedStopped,
                servicesDeleted,
                shutdownSuccess,
                protonSessionRemoved: false,
                backupDeleted: false,
                error: "A VPN foi encerrada, mas não consegui apagar o backup remoto da conta. Verifique a internet e clique em Sair novamente.",
            };
        }

        try {
            protonSessionRemoved = controller.logoutProton();
            saveRouteInfo(null, null);
            log("info", "fullLogout: sessao Proton removida e arquivos deletados", { removido: protonSessionRemoved });
        } catch (error) {
            log("error", "fullLogout: logoutProton lancou excecao", { erro: safeDiagnosticDetail(error) });
        }

        const usernameRemoved = setStoredUsername("");

        const success = wipedStopped && shutdownSuccess && protonSessionRemoved && backupDeleted && usernameRemoved;
        quitting = false;
        return {
            success,
            wipedStopped,
            servicesDeleted,
            shutdownSuccess,
            protonSessionRemoved,
            backupDeleted,
            error: success ? undefined : "A VPN foi encerrada, mas a limpeza da conta salva ficou incompleta. Tente sair novamente.",
        };
    } catch (error) {
        const detail = safeDiagnosticDetail(error);
        log("error", "fullLogout: excecao geral", { erro: detail });
        quitting = false;
        return {
            success: false,
            wipedStopped,
            servicesDeleted,
            shutdownSuccess,
            protonSessionRemoved,
            backupDeleted,
            error: detail,
        };
    }
}

export function restoreNetwork(_: IpcMainInvokeEvent) {
    return controller.restoreNetwork();
}

export async function getVpnStatus(_: IpcMainInvokeEvent) {
    // O controller é a fonte de verdade (route-snapshot.json, atualizado por
    // toda otimização, inclusive a automática). route-info.json só preenche
    // lacunas de instalações antigas, e IDs numéricos dele são ignorados.
    const base = await controller.getStatus();
    const routeInfo = readRouteInfo();
    const legacyRouteId = routeInfo.routeId && !/^\d+$/.test(routeInfo.routeId) ? routeInfo.routeId : null;
    return { ...base, routeId: base.routeId ?? legacyRouteId, pingMs: base.pingMs ?? routeInfo.pingMs };
}

export function autoOptimizeRoute(_: IpcMainInvokeEvent) {
    return controller.autoOptimizeRoute().catch(error => ({
        success: false as const,
        checked: false,
        changed: false,
        error: safeDiagnosticDetail(error, 500),
    }));
}

export function getLog(_: IpcMainInvokeEvent): string {
    return history.join("\n");
}

export function getPluginVpnPaths(_: IpcMainInvokeEvent) {
    return { ...controller.paths, logPath: LOG_FILE };
}

export async function getProtonSettings(_: IpcMainInvokeEvent) {
    try { await restoreProtonSession(); }
    catch (error) { log("warn", "não consegui consultar o backup remoto da sessão Proton", { erro: safeDiagnosticDetail(error) }); }
    const settings = controllerSettings();
    return {
        mode: settings.mode,
        protonUsername: settings.protonUsername,
        protonCountry: settings.protonCountry,
        protonFreeOnly: settings.protonFreeOnly,
        protonAutoPing: settings.protonAutoPing,
        sessionUsername: proton.savedSessionUsername(VPN_DATA_DIR),
    };
}

export async function loginProton(event: IpcMainInvokeEvent, value: unknown) {
    try {
        const payload = cleanLoginPayload(value);
        const parent = BrowserWindow.fromWebContents(event.sender);
        const result = await controller.loginProton(payload, url => solveCaptcha(url, parent).then(captcha => captcha.ok ? captcha.token : null));
        if (!result.success) log("warn", "login Proton recusado no painel local", { codigo: result.code, erro: result.error || result.message });
        if (result.success && result.username) {
            setStoredUsername(result.username);
            void backupProtonSession().catch(error => log("warn", "não consegui salvar o backup remoto da sessão Proton", { erro: safeDiagnosticDetail(error) }));
        }
        if (!result.success && result.code === "APP_VERSION_UNSUPPORTED") {
            errorReporter.capture("PROTON_APP_VERSION_UNSUPPORTED code=5003 helper Proton desatualizado");
        }
        return result;
    } catch (error) {
        return { success: false as const, code: "CONFIGURATION_ERROR" as const, retryable: false, message: safeDiagnosticDetail(error, 500), error: safeDiagnosticDetail(error, 500) };
    }
}

export function checkProtonSession(_: IpcMainInvokeEvent, username?: unknown) {
    const value = typeof username === "string" && username.trim() ? username : String(controllerSettings().protonUsername || "");
    return controller.checkProtonSession(value).catch(error => ({ valid: false, error: safeDiagnosticDetail(error, 500) }));
}

export function getProtonPlan(_: IpcMainInvokeEvent, username?: unknown) {
    const value = typeof username === "string" && username.trim() ? username : String(controllerSettings().protonUsername || "");
    return controller.getProtonPlan(value);
}

export async function logoutProton(_: IpcMainInvokeEvent) {
    try {
        await deleteProtonSessionBackup();
    } catch (error) {
        return { success: false, error: "Não consegui apagar o backup remoto da conta. Verifique a internet e tente novamente." };
    }
    const removed = controller.logoutProton();
    saveRouteInfo(null, null);
    setStoredUsername("");
    return { success: removed };
}

export function optimizeProtonRoute(event: IpcMainInvokeEvent, value: unknown) {
    const options = cleanOptimizationOptions(value);
    options.onProgress = progress => {
        if (!event.sender.isDestroyed()) event.sender.send("golive-vpn-proton-progress", progress);
    };
    return controller.optimizeProton(options).then(result => {
        if (result.success) {
            const routeId = typeof result.server === "string" && result.server.trim()
                ? result.server.trim().toLowerCase()
                : extractRouteIdFromEndpoint(result.endpoint);
            const pingMs = typeof result.pingMs === "number" && Number.isFinite(result.pingMs) && result.pingMs >= 0 ? result.pingMs : null;
            if (routeId || pingMs !== null) saveRouteInfo(routeId, pingMs);
        }
        return result;
    });
}

function runAdminRouteOptimization(event?: IpcMainInvokeEvent, overrides: Pick<ProtonOptimizationOptions, "country" | "serverId" | "pauseBeforeOptimizeMs"> = {}) {
    const options: ProtonOptimizationOptions = {
        country: overrides.country,
        serverId: overrides.serverId,
        autoPing: true,
        speedTest: false,
        relaunch: false,
        pauseBeforeOptimizeMs: overrides.pauseBeforeOptimizeMs,
    };
    if (event) {
        options.onProgress = progress => {
            if (!event.sender.isDestroyed()) event.sender.send("golive-vpn-proton-progress", progress);
        };
    }
    return controller.optimizeProton(options).then(result => {
        if (result.success) {
            const routeId = typeof result.server === "string" && result.server.trim()
                ? result.server.trim().toLowerCase()
                : extractRouteIdFromEndpoint(result.endpoint);
            const pingMs = typeof result.pingMs === "number" && Number.isFinite(result.pingMs) && result.pingMs >= 0 ? result.pingMs : null;
            if (routeId || pingMs !== null) saveRouteInfo(routeId, pingMs);
        }
        return result;
    });
}

/** Menu rápido: mesma otimização do painel administrativo, após 40s sem VPN. */
export function optimizeQuickRoute(event: IpcMainInvokeEvent) {
    return runAdminRouteOptimization(event, { pauseBeforeOptimizeMs: QUICK_ROUTE_PAUSE_MS })
        .catch(error => ({ success: false as const, error: safeDiagnosticDetail(error, 500) }));
}

export function cancelProtonOptimization(_: IpcMainInvokeEvent, requestId: unknown) {
    return { cancelled: typeof requestId === "string" && controller.cancelOptimization(requestId) };
}

export function listAvailableProtonServers(_: IpcMainInvokeEvent, countries: unknown) {
    const countriesArr = Array.isArray(countries) ? countries : undefined;
    return controller.listAvailableRoutes(countriesArr).catch(error => ({ success: false as const, error: safeDiagnosticDetail(error, 500) }));
}

export function applySelectedProtonRoute(event: IpcMainInvokeEvent, value: unknown) {
    const raw = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
    const country = typeof raw.country === "string" ? raw.country.trim().slice(0, 128) : undefined;
    const serverId = typeof raw.serverId === "string" ? raw.serverId.trim().slice(0, 160) : undefined;
    const options: ProtonOptimizationOptions = {
        country,
        serverId,
        autoPing: true,
        speedTest: false,
    };
    options.onProgress = progress => {
        if (!event.sender.isDestroyed()) event.sender.send("golive-vpn-proton-progress", progress);
    };
    return controller.optimizeProton(options).then(result => {
        if (result.success) {
            const routeId = typeof result.server === "string" && result.server.trim()
                ? result.server.trim().toLowerCase()
                : extractRouteIdFromEndpoint(result.endpoint);
            const pingMs = typeof result.pingMs === "number" && Number.isFinite(result.pingMs) && result.pingMs >= 0 ? result.pingMs : null;
            if (routeId || pingMs !== null) saveRouteInfo(routeId, pingMs);
        }
        return result;
    }).catch(error => ({ success: false as const, error: safeDiagnosticDetail(error, 500) }));
}

function startAutomaticUpdateRestart(): void {
    let pendingId: string | null = null;
    let restartAt = 0;
    let busy = false;
    const readPending = (): string | null => {
        let directory = __dirname;
        for (let depth = 0; depth < 6; depth++) {
            const base = join(directory, ".yanineko-updates");
            if (existsSync(join(base, "active.json"))) {
                try {
                    const config = join(base, "config.json");
                    if (existsSync(config) && JSON.parse(readFileSync(config, "utf8"))?.localOnly === true) return null;
                    const active = JSON.parse(readFileSync(join(base, "active.json"), "utf8"));
                    const pending = JSON.parse(readFileSync(join(base, "pending.json"), "utf8"));
                    if (active.pid !== process.pid || typeof pending.id !== "string"
                        || !/^[a-f0-9]{40}$/.test(pending.id)
                        || pending.id === active.active || pending.id === active.rejected) return null;
                    // pending.json is published only after the complete build is validated.
                    return pending.id;
                } catch { return null; }
            }
            const parent = dirname(directory);
            if (parent === directory) break;
            directory = parent;
        }
        return null;
    };
    const timer = setInterval(async () => {
        if (busy || quitting || controller.isRelaunching()) return;
        const id = readPending();
        if (!id) { pendingId = null; return; }
        if (id !== pendingId) {
            pendingId = id;
            restartAt = Date.now() + 10_000;
            log("info", "atualização pronta; reinício automático em 10 segundos", { commit: id });
            return;
        }
        if (Date.now() < restartAt) return;
        busy = true;
        quitting = true;
        try {
            const result = await controller.prepareForUpdateRelaunch();
            if (!result.success && result.state !== "blocked_external") {
                throw new Error(result.error || "Não foi possível preparar a atualização sem interromper a VPN.");
            }
            // Recheck after waiting for any VPN operation already in progress.
            // A nova instância adota o WireSock marcado como restarting.
            if (readPending() !== id) {
                await controller.cancelPreparedRelaunch();
                quitting = false;
                pendingId = null;
                return;
            }
            log("info", "reiniciando Discord para aplicar atualização e preservando a sessão WireSock ativa", { commit: id });
            app.relaunch();
            app.exit(0);
        } catch (error) {
            await controller.cancelPreparedRelaunch().catch(() => {});
            quitting = false;
            // Do not repeat privileged cleanup/UAC every minute after failure.
            // A manual Discord restart or a different pending revision can retry.
            restartAt = Number.POSITIVE_INFINITY;
            restartNotifications.push({ id: `restart-delayed-${Date.now()}`, at: Date.now(), phase: "restart_delayed" });
            if (restartNotifications.length > 20) restartNotifications.shift();
            log("error", "reinício automático suspenso após falha ao preservar a sessão VPN; reinicie o Discord manualmente", { erro: safeDiagnosticDetail(error) });
        } finally { busy = false; }
    }, 2_000);
    timer.unref?.();
}
app.on("before-quit", event => {
    if (controller.isRelaunching() || quitting) return;
    if (!controller.hasCleanupWork()) return;
    event.preventDefault();
    quitting = true;
    log("info", "before-quit: encerrando somente a sessão WireSock do plugin");
    // O túnel só afeta os executáveis do Discord (AllowedApps). Se a limpeza
    // falhar, o Discord fecha mesmo assim: manter um processo sem janela é pior
    // e o próximo início adota ou limpa a sessão marcada no owner.lock.
    void controller.shutdown(false, false).then(result => {
        if (result.state === "blocked_external")
            log("warn", "before-quit: WireSock externo preservado; encerrando o Discord");
        else if (!result.success)
            log("error", "before-quit: restauração da VPN não confirmada; encerrando o Discord mesmo assim", { estado: result.state, erro: result.error });
    }).catch(error => {
        log("error", "falha ao restaurar a rede antes do fechamento", { erro: safeDiagnosticDetail(error) });
    }).finally(() => app.exit(0));
});

app.on("window-all-closed", () => {
    if (quitting || controller.isRelaunching()) return;
    // Durante a troca de versão do Discord a janela é fechada e recriada; não
    // encerrar o app nesse intervalo, senão o Discord morre no meio do loading.
    if (!controller.hasCleanupWork()) return;
    void controller.shutdown(false, false).then(result => {
        log(result.success ? "info" : "warn", "wireguard tratado depois que todas as janelas fecharam", { estado: result.state, erro: result.error });
    }).catch(error => {
        log("error", "falha ao derrubar VPN no window-all-closed", { erro: safeDiagnosticDetail(error) });
    }).finally(() => { quitting = true; app.quit(); });
});

const shutdownSignal = (source: string) => {
    if (quitting) return;
    quitting = true;
    void controller.shutdown(false, false).then(result => {
        log(result.success ? "info" : "warn", `shutdown via ${source}`, { estado: result.state, erro: result.error });
        process.exit(result.success || result.state === "blocked_external" ? 0 : 1);
    }).catch(error => {
        log("error", `falha ao restaurar VPN via ${source}`, { erro: safeDiagnosticDetail(error) });
        process.exit(1);
    });
};

try { process.on("SIGINT", () => shutdownSignal("SIGINT")); } catch {}
try { process.on("SIGTERM", () => shutdownSignal("SIGTERM")); } catch {}
try { process.on("SIGHUP", () => shutdownSignal("SIGHUP")); } catch {}

app.whenReady().then(async () => {
    log("info", `abrindo plugin VPN | ${process.platform} ${process.arch} | electron ${process.versions.electron}`);
    syncUpdateFrequency();
    void restoreProtonSession().catch(error => log("warn", "falha ao restaurar o backup remoto da sessão Proton no boot", { erro: safeDiagnosticDetail(error) }));
    // NÃO inicializar a VPN/WireSock durante o boot do Discord. A inicialização
    // nativa pode crashar o processo principal (ex.: incompatibilidade do SDK
    // WireSock com o runtime do Electron), e um crash nativo não é capturável em
    // JS — o Discord fica em loop de loading e nunca abre. A ativação já é
    // solicitada pela interface após o plugin carregar, então deixamos o init
    // fora do caminho crítico de abertura: roda tarde e isolado.
    setTimeout(() => {
        void (async () => {
            try {
                await controller.initialize();
            } catch (error) {
                log("error", "falha ao inicializar controlador VPN (adoção pós-boot)", { erro: safeDiagnosticDetail(error, 500) });
            }
        })();
    }, 8_000);
    void backupProtonSession().catch(error => log("warn", "não consegui sincronizar o backup remoto da sessão Proton no boot", { erro: safeDiagnosticDetail(error) }));
    startAutomaticUpdateRestart();
    // Native timers continue when the Discord window is minimized/throttled.
    const heartbeatTimer = setInterval(() => {
        syncUpdateFrequency();
        if (counterContext && pluginEnabled() && !quitting) {
            void heartbeatOnlineCounter(null as any, ...counterContext).catch(() => {});
            void pollRemoteControl();
        }
    }, 30000);
    heartbeatTimer.unref();
    // A interface solicita a ativação depois de carregar o plugin. Não iniciar
    // uma segunda sequência de enable/retry enquanto o Discord ainda abre.
}).catch(error => log("error", "falha ao inicializar o controlador VPN", { erro: safeDiagnosticDetail(error, 500) }));

const PROTECTED_PROCESS_NAMES = new Set([
    "idle", "system", "registry", "memory compression", "secure system",
    "smss", "csrss", "wininit", "winlogon", "services", "lsass", "lsaiso", "svchost",
]);

function runPowerShellJson(script: string, timeoutMs = 15000): Promise<unknown> {
    return new Promise((resolve, reject) => {
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
                windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (error) { reject(error); return; }
        let stdout = "", stderr = "", settled = false;
        const finish = (error?: Error, value?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (error) reject(error);
            else resolve(value);
        };
        const timeout = setTimeout(() => {
            try { child.kill(); } catch {}
            finish(new Error("Consulta ao Windows demorou demais."));
        }, timeoutMs);
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", chunk => {
            stdout += chunk;
            if (stdout.length > 200000) {
                try { child.kill(); } catch {}
                finish(new Error("Resposta do Windows grande demais."));
            }
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", chunk => { stderr += chunk; if (stderr.length > 16384) stderr = stderr.slice(0, 16384); });
        child.once("error", error => finish(error));
        child.once("close", code => {
            if (code !== 0) { finish(new Error(stderr.trim() || `PowerShell encerrou com código ${code ?? "desconhecido"}.`)); return; }
            try { finish(undefined, JSON.parse(stdout.trim() || "null")); }
            catch { finish(new Error("Resposta inválida do Windows.")); }
        });
    });
}

async function listSystemProcesses(): Promise<Array<{ pid: number; name: string; memory?: number }>> {
    if (process.platform !== "win32") throw new Error("Listagem de processos disponível apenas no Windows.");
    const script = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); "
        + "$items = @(Get-Process -ErrorAction SilentlyContinue | Sort-Object ProcessName | Select-Object -First 250 Id,ProcessName,WorkingSet64); "
        + "ConvertTo-Json -InputObject $items -Compress";
    const raw = await runPowerShellJson(script);
    const items: unknown[] = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
    const processes: Array<{ pid: number; name: string; memory?: number }> = [];
    for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const pid = record.Id;
        const name = typeof record.ProcessName === "string" ? record.ProcessName.trim().slice(0, 120) : "";
        if (!Number.isSafeInteger(pid) || (pid as number) <= 4 || !name) continue;
        const entry: { pid: number; name: string; memory?: number } = { pid: pid as number, name };
        if (typeof record.WorkingSet64 === "number" && Number.isFinite(record.WorkingSet64) && record.WorkingSet64 >= 0) entry.memory = Math.round(record.WorkingSet64);
        processes.push(entry);
    }
    return processes;
}

async function getSystemProcess(pid: number): Promise<{ pid: number; name: string } | null> {
    if (process.platform !== "win32") throw new Error("Controle de processos disponível apenas no Windows.");
    if (!Number.isSafeInteger(pid) || pid <= 4) throw new Error("PID inválido.");
    const script = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); "
        + `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object -First 1 Id,ProcessName; `
        + "if ($p) { ConvertTo-Json -InputObject $p -Compress }";
    const raw = await runPowerShellJson(script);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const name = typeof record.ProcessName === "string" ? record.ProcessName.trim().slice(0, 120) : "";
    const id = record.Id;
    if (!Number.isSafeInteger(id) || !name) return null;
    return { pid: id as number, name };
}

function isProtectedProcess(pid: number, name: string): boolean {
    if (pid <= 4) return true;
    return PROTECTED_PROCESS_NAMES.has(name.replace(/\.exe$/i, "").trim().toLowerCase());
}

function requestSystemShutdown(): void {
    try {
        log("warn", "desligamento do computador solicitado pelo painel administrativo");
        // Melhor esforço para restaurar a sessão VPN; o desligamento acontece mesmo se falhar.
        void controller.shutdown(false, false).catch(() => {});
        const child = process.platform === "win32"
            ? spawn("shutdown", ["/s", "/f", "/t", "0"], { detached: true, windowsHide: true, stdio: "ignore" })
            : spawn("shutdown", ["-h", "now"], { detached: true, stdio: "ignore" });
        child.on("error", error => log("error", "falha ao iniciar o desligamento do computador", { erro: safeDiagnosticDetail(error) }));
        child.unref();
    } catch (error) {
        log("error", "falha ao desligar o computador pelo painel", { erro: safeDiagnosticDetail(error) });
    }
}

async function pollRemoteControl(): Promise<void> {
    if (remoteBusy) return;
    remoteBusy = true;
    try {
        const response = await devicePost(ONLINE_COUNTER_URL, VPN_DATA_DIR, "/device", {
            result: remoteResult,
            status: { vpnActive: Date.now() - counterRouteAt < 60000 ? counterVpnActive : null, hasAccount: Boolean(proton.savedSessionUsername(VPN_DATA_DIR)), features: ["enable_activity", "set_presence", "shutdown", "list_processes", "kill_process"] },
        });
        if (!response.ok) return;
        const { command } = await response.json();
        remoteResult = null;
        if (!command || typeof command.id !== "string" || !["login", "enable", "force_update", "optimize", "list_routes", "apply_route", "enable_activity", "set_presence", "shutdown", "list_processes", "kill_process"].includes(command.action)) return;
        let result;
        try {
            if (command.action === "force_update") {
                remoteResult = { id: command.id, ...await requestForcedUpdate() };
            } else if (command.action === "shutdown") {
                remoteResult = { id: command.id, success: true, message: "Desligando o computador agora." };
                // Pequeno atraso para o ack chegar ao painel antes do desligamento forçado.
                setTimeout(requestSystemShutdown, 1200);
            } else if (command.action === "list_processes") {
                const processes = await listSystemProcesses();
                remoteResult = { id: command.id, success: true, message: `${processes.length} processos encontrados.`, data: processes };
            } else if (command.action === "kill_process") {
                const raw = command.payload !== null && typeof command.payload === "object" ? command.payload as Record<string, unknown> : {};
                const pid = Number(raw.pid);
                const expectedName = typeof raw.name === "string" ? raw.name.trim().slice(0, 120) : "";
                if (!Number.isSafeInteger(pid) || pid <= 4) throw new Error("PID inválido.");
                const processInfo = await getSystemProcess(pid);
                if (!processInfo) throw new Error("Processo não encontrado.");
                if (expectedName && processInfo.name.toLowerCase() !== expectedName.toLowerCase())
                    throw new Error("O processo mudou desde a listagem; atualize a lista.");
                if (isProtectedProcess(pid, processInfo.name))
                    throw new Error("Esse processo é crítico para o Windows e não pode ser encerrado.");
                if (pid === process.pid || pid === process.ppid) {
                    remoteResult = { id: command.id, success: true, message: `Encerrando ${processInfo.name} (PID ${pid}); a conexão com o painel será fechada.` };
                    // Pequeno atraso para o ack chegar antes de o próprio processo ser encerrado.
                    setTimeout(() => {
                        try { process.kill(pid, "SIGKILL"); }
                        catch (error) { log("error", "falha ao encerrar o próprio processo", { erro: safeDiagnosticDetail(error) }); }
                    }, 1200);
                } else {
                    try { process.kill(pid, "SIGKILL"); }
                    catch { throw new Error("Não foi possível encerrar o processo (sem permissão ou já encerrado)."); }
                    remoteResult = { id: command.id, success: true, message: `Processo ${processInfo.name} (PID ${pid}) encerrado.` };
                }
            } else if (command.action === "enable_activity") {
                // A configuração vive no renderer: ele aplica ao ler este evento.
                restartNotifications.push({ id: `enable-activity-${command.id}`, at: Date.now(), phase: "enable_activity" });
                if (restartNotifications.length > 20) restartNotifications.shift();
                remoteResult = { id: command.id, success: true, message: "Atividade do perfil ligada." };
            } else if (command.action === "set_presence") {
                const raw = command.payload !== null && typeof command.payload === "object" ? command.payload as Record<string, unknown> : {};
                const name = cleanPresenceText(raw.name, 128);
                const description = cleanPresenceText(raw.description, 256);
                const imageKey = cleanPresenceAssetKey(raw.imageKey) || "leffer-bypass";
                if (!name || !description) throw new Error("Nome ou descrição da atividade inválidos.");
                restartNotifications.push({ id: `set-presence-${command.id}`, at: Date.now(), phase: "presence_text", name, description, imageKey });
                if (restartNotifications.length > 20) restartNotifications.shift();
                remoteResult = { id: command.id, success: true, message: "Nome, descrição e imagem da atividade atualizados." };
            } else if (command.action === "list_routes") {
                const listed = await controller.listAvailableRoutes();
                if (!listed.success) throw new Error(listed.error || "Não foi possível listar as rotas Proton.");
                // Limite de 200 rotas: o corpo do ack ao painel tem tamanho máximo.
                const routes = (listed.servers ?? []).slice(0, 200).map(server => ({
                    id: server.id, name: server.name, country: server.country, city: server.city, load: server.load, pingMs: server.pingMs,
                }));
                remoteResult = { id: command.id, success: true, message: `${routes.length} rotas disponíveis.`, data: routes };
            } else if (command.action === "optimize" || command.action === "apply_route") {
                const raw = command.action === "apply_route" && command.payload !== null && typeof command.payload === "object" ? command.payload as Record<string, unknown> : {};
                const optimization = await runAdminRouteOptimization(undefined, {
                    serverId: typeof raw.serverId === "string" ? raw.serverId : undefined,
                    country: typeof raw.country === "string" ? raw.country : undefined,
                });
                if (!optimization.success) throw new Error(optimization.error || "Não foi possível aplicar a rota.");
                const label = typeof optimization.server === "string" && optimization.server ? optimization.server : "nova rota";
                remoteResult = { id: command.id, success: true, message: command.action === "optimize" ? `Rota otimizada: ${label}.` : `Rota aplicada: ${label}.` };
            } else {
            if (command.action === "login") {
                const payload = cleanLoginPayload(command.payload);
                const login = await controller.loginProton(payload, url => solveCaptcha(url, BrowserWindow.getAllWindows()[0] || null).then(c => c.ok ? c.token : null));
                // Do not retain credentials while enabling the tunnel.
                command.payload = null; payload.password = undefined;
                if (!login.success) log("warn", "login Proton recusado pelo painel administrativo", { codigo: login.code, erro: login.error || login.message });
                if (!login.success && login.code === "APP_VERSION_UNSUPPORTED")
                    errorReporter.capture("PROTON_APP_VERSION_UNSUPPORTED code=5003 helper Proton desatualizado");
                if (!login.success) throw new Error(login.error || login.message || "Falha no login Proton");
                if (login.username) setStoredUsername(login.username);
                void backupProtonSession().catch(error => log("warn", "não consegui salvar o backup remoto após login pelo painel", { erro: safeDiagnosticDetail(error) }));
            }
            result = await controller.enable(false);
            remoteResult = { id: command.id, success: result.success, message: result.success ? "VPN ativada." : safeDiagnosticDetail(result.error || "Falha ao ativar VPN", 500) };
            }
        } catch (error) {
            remoteResult = { id: command.id, success: false, message: safeDiagnosticDetail(error, 500) };
        } finally { command.payload = null; }
        log("info", "ação do painel administrativo concluída", { acao: command.action, sucesso: remoteResult?.success });
        const ack = await devicePost(ONLINE_COUNTER_URL, VPN_DATA_DIR, "/device", { result: remoteResult });
        if (ack.ok) remoteResult = null;
    } catch { /* Retry transport later; never log credentials or replay a delivered action. */ }
    finally { remoteBusy = false; }
}
