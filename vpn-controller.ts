import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import { app } from "electron";

import * as proton from "./vpn-proton";
import * as windows from "./vpn-windows";
import {
    VPN_OWNER_KIND,
    VPN_SCHEMA_VERSION,
    isSupportedWindowsArchitecture,
    normalizeVpnSettings,
    safeDiagnosticDetail,
    type VpnDiagnostic,
    type VpnOwnerRecord,
    type VpnSettings,
    type VpnState,
    type VpnStatus,
    type VpnOperationResult,
} from "./vpn-types";

export type ControllerLog = windows.WireSockLogger;

export interface PluginVpnControllerOptions {
    dataDir: string;
    guiDataDir: string;
    readSettings: () => unknown;
    isEnabled: () => boolean;
    log: ControllerLog;
}

export interface ProtonLoginPayload {
    username: string;
    password?: string;
    twoFactorCode?: string;
}

export interface ProtonOptimizationOptions {
    country?: string;
    serverId?: string;
    freeOnly?: boolean;
    autoPing?: boolean;
    speedTest?: boolean;
    relaunch?: boolean;
    /** Pausa a VPN antes de gerar a rota, sem mudar o fluxo de restauração. */
    pauseBeforeOptimizeMs?: number;
    requestId?: string;
    onProgress?: (progress: proton.ProtonOptimizationProgress & { requestId: string }) => void;
}

const OWNER_FILE = "owner.lock";
const OWNER_LOCK_GRACE_MS = 5_000;
const MIGRATION_FILE = "migration-v1.json";
const PROFILE_FILE = "wireguard.conf";
const SERVICE_CONFIG_FILE = "wiresock-discord.conf";
const WATCHDOG_MS = 15_000;
const DIAGNOSTICS_MS = 5 * 60_000;
const ROUTE_FAILURE_MESSAGE = "A rota da VPN não passou no teste do Discord; o Discord segue na rede normal e o plugin procura outra rota sozinho.";
// Servidores free vivem entre 75% e 85%: trocar uma rota que funciona só
// compensa quando ela está realmente saturada.
const AUTO_ROUTE_LOAD_LIMIT = 90;
const ROUTE_QUARANTINE_MS = 6 * 60 * 60_000;
const ROUTE_FAILOVER_ATTEMPTS = 3;
// Sem nenhuma rota boa, a abertura do Discord não tenta de novo antes disso.
const ROUTE_RETRY_MS = 30 * 60_000;
// Rota testada recentemente sobe direto, sem a fase de teste isolada.
const ROUTE_VERIFIED_MS = 12 * 60 * 60_000;
// Durante o uso a rota é testada de novo a cada minuto: servidores free caem
// no meio da sessão e o Discord ficaria preso num túnel morto.
const ROUTE_HEALTH_MS = 60_000;
const AUTO_ROUTE_PING_CANDIDATES = 20;

function errorMessage(error: unknown): string {
    return safeDiagnosticDetail(error, 600);
}

function isWindows(): boolean {
    return process.platform === "win32";
}

const processIdentity = new Map<number, { alive: boolean; at: number }>();

function processAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
    } catch (error) {
        if ((error as { code?: unknown })?.code !== "EPERM") return false;
    }
    if (process.platform !== "win32") return true;
    // O Windows reaproveita PIDs: depois de um crash, o PID antigo do dono pode
    // pertencer a outro programa. Só conta como vivo se ainda for o Discord.
    const cached = processIdentity.get(pid);
    if (cached && Date.now() - cached.at < 30_000) return cached.alive;
    let alive = true;
    try {
        const output = execFileSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
            encoding: "utf8", windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
        });
        const image = /^"([^"]+)"/.exec(output.trim())?.[1];
        alive = Boolean(image) && image!.toLowerCase() === path.basename(process.execPath).toLowerCase();
    } catch { /* consulta falhou: mantém a postura conservadora */ }
    processIdentity.set(pid, { alive, at: Date.now() });
    return alive;
}

function isIpAddress(value: string): boolean {
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) || value.includes(":");
}

function normalizeUsername(value: string): string {
    return value.trim().slice(0, 320);
}

// A rota só serve se o próprio Discord responder por ela. IP público obtido
// não basta: o IPv6 sai direto pela rede local, e algumas saídas free têm o
// IPv4 funcionando mas o Discord/Cloudflare bloqueado (mensagens não carregam).
function probeShowsTunnel(result: Record<string, unknown>): boolean {
    return result.discordOk === true;
}

function routeTestFailed(message: string | undefined): boolean {
    return (message || "").includes("não passou no teste do Discord");
}

function needsAdminConsent(message: string | undefined): boolean {
    return /\b(?:UAC_CANCELLED|ELEVATION_DENIED|ELEVATION_TIMEOUT):|access is denied|acesso negado|autoriza.{0,24}administrador/i.test(message || "");
}

export class PluginVpnController {
    private readonly options: PluginVpnControllerOptions;
    private readonly dataDir: string;
    private readonly profilePath: string;
    private readonly serviceConfigPath: string;
    private readonly ownerPath: string;
    private state: VpnState = "inactive";
    private generation = 0;
    private discordPid: number | null = null;
    private probePath: string | undefined;
    private lastDiagnostic: VpnDiagnostic | null = null;
    private externalReason: string | null = null;
    private operationQueue: Promise<unknown> = Promise.resolve();
    private watchdog: ReturnType<typeof setInterval> | null = null;
    private watchdogBusy = false;
    private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
    private recoveryEpoch = 0;
    private diagnosticsBusy = false;
    private lastDiagnosticsAt = 0;
    private restarting = false;
    private initialized = false;
    private initialization: Promise<void> | null = null;
    private optimization: { id: string; controller: AbortController } | null = null;
    private optimizationPending = false;
    private routeRetryAt = 0;
    private lastInspection: windows.WireSockInspection | null = null;
    private lastRouteHealthAt = 0;
    private routeHealthBusy = false;
    private routeId: string | null = null;
    private routeCountry: string | null = null;
    private routeCity: string | null = null;
    private routeLabel: string | null = null;
    private pingMs: number | null = null;

    public constructor(options: PluginVpnControllerOptions) {
        this.options = options;
        this.dataDir = path.resolve(options.dataDir);
        this.profilePath = path.join(this.dataDir, PROFILE_FILE);
        this.serviceConfigPath = path.join(this.dataDir, SERVICE_CONFIG_FILE);
        this.ownerPath = path.join(this.dataDir, OWNER_FILE);
    }

    public get paths() {
        return { dataDir: this.dataDir, profilePath: this.profilePath, serviceConfigPath: this.serviceConfigPath, ownerPath: this.ownerPath };
    }

    public isRelaunching(): boolean {
        return this.restarting;
    }

    // Chamado de dentro de before-quit: precisa ser síncrono e barato.
    public hasCleanupWork(): boolean {
        if (this.state === "blocked_external") return false;
        if (this.state === "inactive") return this.readOwner() !== null;
        return true;
    }

    public initialize(): Promise<void> {
        return this.initialization ??= this.initializeInternal();
    }

    private async initializeInternal(): Promise<void> {
        if (this.initialized || !isWindows()) return;
        this.initialized = true;
        try {
            await this.migrateGuiState();
            this.restoreRouteSnapshot();
            if (this.pingMs === null) {
                try {
                    const markerPath = path.join(this.dataDir, "optimization-marker.json");
                    if (fs.existsSync(markerPath)) {
                        const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Record<string, unknown>;
                        const mping = marker.pingMs ?? marker.ping ?? marker.latencyMs;
                        if (typeof mping === "number" && Number.isFinite(mping) && mping > 0) this.pingMs = mping;
                        const mcountry = marker.country;
                        const mcity = marker.city;
                        const mserver = marker.server ?? marker.serverId ?? marker.routeId;
                        if (typeof mcountry === "string" && mcountry.trim() && !this.routeCountry) this.routeCountry = mcountry.trim().slice(0, 4).toUpperCase();
                        if (typeof mcity === "string" && mcity.trim() && !this.routeCity) this.routeCity = mcity.trim().slice(0, 120);
                        if (typeof mserver === "string" && mserver.trim() && !this.routeId) this.routeId = mserver.trim().slice(0, 160);
                    }
                } catch { /* marker opcional */ }
            }
            const endpoint = this.readEndpointFromProfile();
            if (endpoint && endpoint.country && !this.routeCountry) this.routeCountry = endpoint.country;
            if (endpoint?.hostname && !this.routeId && !isIpAddress(endpoint.hostname)) this.routeId = endpoint.hostname.slice(0, 160);
            if (!this.routeLabel) this.routeLabel = this.buildRouteLabel();
            const owner = this.readOwner();
            const inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
            if (!inspection.active) {
                if (inspection.foreignRegisteredServices.length > 0) {
                    this.blockExternal(inspection.reason || "Um serviço WireSock externo está registrado.");
                    return;
                }
                if (owner) this.releaseOwnership(owner);
                this.state = "inactive";
                return;
            }
            if (!inspection.owned) {
                this.blockExternal(inspection.reason || "WireSock externo já está ativo.");
                return;
            }
            if (owner && owner.pid !== process.pid && processAlive(owner.pid) && !owner.restarting) {
                this.blockExternal("Outra instância do LefferzinBypass já controla esta sessão WireSock.");
                return;
            }
            if (!this.options.isEnabled()) {
                this.options.log("warn", "WireSock próprio encontrado com o plugin desativado; restaurando a rede");
                await this.stopInternal(false);
                return;
            }
            await windows.ensureWireSockRecovery(this.serviceConfigPath, this.options.log);
            this.generation = Math.max(this.generation, owner?.generation ?? 0);
            this.adoptOwnership(owner, inspection);
            this.state = "active";
            this.discordPid = process.pid;
            this.startWatchdog();
            this.startDiagnostics("adoption");
            this.verifyAdoptedRoute("adoption");
            this.options.log("info", "sessão WireSock própria adotada após inicialização", { generation: this.generation });
        } catch (error) {
                this.state = "recovery_required";
                this.setDiagnostic("ownership", false, errorMessage(error));
            this.options.log("error", "falha ao recuperar sessão VPN no boot", { erro: errorMessage(error) });
        }
    }

    public async getStatus(): Promise<VpnStatus> {
        await this.initialize();
        if (!isSupportedWindowsArchitecture(process.platform, process.arch)) {
            return {
                state: "blocked_external",
                platform: "unsupported",
                architecture: process.arch,
                owned: false,
                active: false,
                generation: this.generation,
                discordPid: null,
                profilePath: null,
                configPath: null,
                externalReason: "A VPN do plugin nesta versão está disponível somente no Windows x64.",
                lastDiagnostic: this.lastDiagnostic,
                message: "Windows x64 necessário",
                routeId: null,
                routeCountry: null,
                routeCity: null,
                routeLabel: null,
                pingMs: null,
            };
        }
        const generation = this.generation;
        const previousState = this.state;
        let inspection: windows.WireSockInspection;
        try {
            inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
            this.lastInspection = inspection;
        } catch {
            // Serviço em StartPending/StopPending (troca de rota): o painel e o
            // Presence recebem a última leitura válida em vez de um erro.
            inspection = this.lastInspection ?? {
                active: this.state === "active", owned: this.state === "active", services: [], registeredServices: [],
                foreignRegisteredServices: [], processIds: [], reason: null,
            };
        }
        if (generation !== this.generation || previousState !== this.state) return this.getStatus();
        // Ausência transitória é confirmada pelo watchdog. O polling do painel
        // não pode interromper esse processo na primeira amostra vazia.
        if (this.state === "active" && ((inspection.active && !inspection.owned) || inspection.foreignRegisteredServices.length > 0)) {
            this.state = "blocked_external";
            this.externalReason = inspection.reason;
            this.stopWatchdog();
        }
        const active = this.state === "active" && inspection.active && inspection.owned;
        if (!active && this.state !== "active") {
            this.pingMs = null;
        }
        return {
            state: this.state,
            platform: "windows",
            architecture: process.arch,
            owned: inspection.owned && (active || this.readOwner() !== null),
            active,
            generation: this.generation,
            discordPid: this.discordPid,
            profilePath: fs.existsSync(this.profilePath) ? this.profilePath : null,
            configPath: fs.existsSync(this.serviceConfigPath) ? this.serviceConfigPath : null,
            externalReason: this.externalReason,
            lastDiagnostic: this.lastDiagnostic,
            message: this.statusMessage(),
            routeId: this.routeId,
            routeCountry: this.routeCountry,
            routeCity: this.routeCity,
            routeLabel: this.routeLabel ?? this.buildRouteLabel(),
            pingMs: this.pingMs,
        };
    }

    public enable(relaunch = true, automatic = false): Promise<VpnOperationResult> {
        return this.serial(async () => {
            await this.initialize();
            // Na abertura do Discord, não repita UAC + túnel morto para um perfil
            // que já provou não passar tráfego. Otimizar/trocar rota gera um
            // perfil novo e libera a ativação; o botão Ativar bypass sempre tenta.
            if (automatic && this.state !== "active" && this.routeKnownBroken() && Date.now() < this.routeRetryAt) {
                return { success: false, state: this.state, error: ROUTE_FAILURE_MESSAGE };
            }
            const first = await this.startWithFailover(relaunch);
            if (first.success) return first;
            // Retry automático para racings de primeiro-login / sessão recém criada
            // ou serviço do WireSock que demora para aparecer no SCM/WMI.
            // Só tenta de novo se não for um conflito explícito de coisa externa.
            const retryless = first.state === "blocked_external"
                || needsAdminConsent(first.error)
                || routeTestFailed(first.error)
                || /exter|outro perfil|GUI|plugin/i.test(first.error || "");
            if (retryless) return first;
            this.options.log("warn", "primeira tentativa de enable falhou; aguardando 1s e tentando novamente", { estado: first.state, erro: first.error });
            await new Promise<void>(r => setTimeout(r, 1000));
            const second = await this.startInternal(relaunch);
            if (second.success) return second;
            if (second.state !== "blocked_external" && this.options.isEnabled() && this.settings().protonUsername && !needsAdminConsent(second.error) && !routeTestFailed(second.error)) {
                this.state = "recovery_required";
                this.options.log("warn", "ativação inicial falhou; nova tentativa automática agendada", { erro: second.error });
                this.scheduleRecovery(0);
                return { ...second, state: "recovery_required", error: `${second.error || "A VPN não iniciou."} Nova tentativa automática agendada.` };
            }
            return second;
        });
    }

    public shutdown(relaunch = true, forceNuclear = false): Promise<VpnOperationResult> {
        return this.serial(async () => {
            await this.initialize();
            return this.stopInternal(relaunch, forceNuclear);
        });
    }

    /**
     * Prepara a troca de build sem derrubar uma sessão WireSock ativa.
     * O owner marcado como restarting permite que a instância nova adote o
     * serviço antes que o watchdog da instância antiga considere o Discord morto.
     */
    public prepareForUpdateRelaunch(): Promise<VpnOperationResult> {
        return this.serial(async () => {
            await this.initialize();
            if (this.restarting) return { success: true, state: "restart_pending", message: "Reinício já preparado." };

            const inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
            if (inspection.active && inspection.owned) {
                const previousOwner = this.readOwner();
                if (previousOwner && previousOwner.pid !== process.pid && processAlive(previousOwner.pid) && !previousOwner.restarting) {
                    return {
                        success: false,
                        state: "recovery_required",
                        error: "Outra instância ainda controla a sessão WireSock; atualização automática adiada.",
                    };
                }

                this.generation = Math.max(this.generation, previousOwner?.generation ?? 0);
                this.adoptOwnership(previousOwner, inspection);
                const owner = this.readOwner();
                if (owner) {
                    owner.pid = process.pid;
                    owner.restarting = true;
                    this.writeOwner(owner);
                }
                this.state = "active";
                this.discordPid = process.pid;
                this.externalReason = null;
                this.options.log("info", "preparando atualização sem interromper a sessão WireSock própria", { generation: this.generation });
            } else if (inspection.active) {
                this.options.log("warn", "WireSock externo preservado durante o reinício de atualização");
            } else {
                const owner = this.readOwner();
                if (owner?.pid === process.pid) {
                    owner.restarting = true;
                    this.writeOwner(owner);
                }
                this.options.log("info", "preparando atualização; WireSock próprio já está inativo");
            }

            this.stopWatchdog();
            this.restarting = true;
            return { success: true, state: "restart_pending", message: "Reinício de atualização preparado." };
        });
    }

    /** Desfaz a preparação se a atualização mudar ou o Discord não reiniciar. */
    public cancelPreparedRelaunch(): Promise<void> {
        return this.serial(async () => {
            if (!this.restarting) return;
            this.restarting = false;
            const owner = this.readOwner();
            if (owner?.pid === process.pid && owner.restarting) {
                owner.restarting = false;
                this.writeOwner(owner);
            }
            if (this.state === "active") this.startWatchdog();
            else if (this.state === "recovery_required") this.scheduleRecovery(0);
            this.options.log("warn", "preparação do reinício de atualização cancelada; controle da VPN restaurado");
        });
    }

    /**
     * Limpeza global destrutiva. Só deve ser chamada por uma ação explícita de
     * recuperação; encerramento normal e logout usam shutdown(false, false).
     */
    public wipeEverything(): Promise<{ stopped: boolean; servicesDeletedCount: number }> {
        return this.serial(async () => {
            this.stopWatchdog();
            try {
                this.externalReason = null;
                this.state = "stopping";
                this.options.log("info", "wipeEverything: limpeza forcada total do WireSock acionada");
                const result = await windows.wipeWireSockHard(this.options.log);
                this.discordPid = null;
                this.pingMs = null;
                this.routeId = null;
                this.routeCountry = null;
                this.routeCity = null;
                this.routeLabel = null;
                this.removeProbe();
                const owner = this.readOwner();
                if (owner) this.releaseOwnership(owner);
                this.state = result.stopped ? "inactive" : "recovery_required";
                this.setDiagnostic("wireguard", result.stopped, `wipe: parado=${result.stopped} | servicos_deletados=${result.servicesDeletedCount}/2`);
                return result;
            } catch (error) {
                this.state = "recovery_required";
                this.setDiagnostic("wireguard", false, errorMessage(error));
                this.options.log("error", "wipeEverything: excecao", { erro: errorMessage(error) });
                return { stopped: false, servicesDeletedCount: 0 };
            }
        });
    }

    public restoreNetwork(): Promise<VpnOperationResult> {
        return this.serial(() => this.stopInternal(false, false));
    }

    /**
     * Recuperação manual para instalações em que o WireSock ficou registrado
     * por uma GUI/versão anterior. Preserva o perfil Proton e recria somente o
     * serviço/processo WireSock usado pelo plugin.
     */
    public recoverAndStart(): Promise<VpnOperationResult> {
        return this.serial(async () => {
            if (!isSupportedWindowsArchitecture(process.platform, process.arch)) {
                return { success: false, state: "blocked_external", error: "A VPN do plugin nesta versão exige Windows x64." };
            }
            this.stopWatchdog();
            const inspection = await this.inspect();
            if (!inspection) return { success: false, state: this.state, error: "Estado do WireSock inconclusivo; tente novamente em alguns segundos." };
            if (inspection.active && !inspection.owned) {
                this.blockExternal(inspection.reason || "WireSock externo está ativo.");
                return { success: false, state: this.state, error: this.externalReason || undefined };
            }
            if (inspection.foreignRegisteredServices.length > 0) {
                this.blockExternal(inspection.reason || "Um serviço WireSock externo está registrado.");
                return { success: false, state: this.state, error: this.externalReason || undefined };
            }
            this.options.log("warn", "recuperação manual: parando somente o WireSock pertencente ao plugin");
            const cleanup = await windows.stopOwnedWireSock(this.serviceConfigPath, this.options.log);
            this.removeProbe();
            const owner = this.readOwner();
            if (owner) this.releaseOwnership(owner);
            this.discordPid = null;
            this.state = "inactive";
            this.externalReason = null;
            if (!cleanup.stopped) {
                this.state = "recovery_required";
                return { success: false, state: this.state, error: cleanup.error || "Não foi possível limpar o WireSock." };
            }
            return this.startWithFailover(false);
        });
    }

    public async importCustomConfig(sourcePath: string): Promise<{ success: boolean; error?: string; path?: string }> {
        try {
            if (!isWindows()) throw new Error("A VPN do plugin nesta versão exige Windows x64.");
            const source = path.resolve(sourcePath.trim());
            if (!source || !fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error("Arquivo WireGuard não encontrado.");
            const raw = fs.readFileSync(source, "utf8");
            const validation = windows.validateWireGuardProfile(raw);
            if (!validation.valid) throw new Error(validation.error);
            this.writeProfileAtomically(raw);
            return { success: true, path: this.profilePath };
        } catch (error) {
            return { success: false, error: errorMessage(error) };
        }
    }

    public testConfig(sourcePath?: string): { success: boolean; error?: string; path?: string } {
        try {
            const target = sourcePath?.trim() ? path.resolve(sourcePath.trim()) : this.profilePath;
            if (!fs.existsSync(target)) throw new Error("Nenhuma configuração WireGuard foi encontrada.");
            const validation = windows.validateWireGuardProfile(fs.readFileSync(target, "utf8"));
            if (!validation.valid) throw new Error(validation.error);
            return { success: true, path: target };
        } catch (error) {
            return { success: false, error: errorMessage(error) };
        }
    }

    public loginProton(payload: ProtonLoginPayload, solveCaptcha: (url: string) => Promise<string | null>): Promise<proton.ProtonLoginResult> {
        // O CAPTCHA também fica dentro da fila, impedindo outro login até a
        // tentativa atual terminar ou ser cancelada.
        return this.serial(async () => {
            const username = normalizeUsername(payload.username);
            let result = await proton.loginProton(this.dataDir, username, payload.password, payload.twoFactorCode, undefined, this.options.log);
            for (let attempt = 0; attempt < 3 && (result.code === "CAPTCHA_REQUIRED" || result.code === "CAPTCHA_INVALID"); attempt++) {
                if (!result.captchaUrl) break;
                const token = await solveCaptcha(result.captchaUrl);
                if (!token) return { success: false, code: "CAPTCHA_CANCELLED", message: "A verificação Proton foi cancelada.", retryable: true };
                result = await proton.loginProton(this.dataDir, username, payload.password, payload.twoFactorCode, token, this.options.log);
            }
            return result;
        });
    }

    public checkProtonSession(username: string) {
        return proton.checkProtonSession(this.dataDir, normalizeUsername(username));
    }

    public getProtonPlan(username: string) {
        return proton.getProtonPlan(this.dataDir, normalizeUsername(username), this.options.log);
    }

    public logoutProton(): boolean {
        const removedSession = proton.removeProtonSession(this.dataDir);
        try {
            if (fs.existsSync(this.serviceConfigPath)) fs.rmSync(this.serviceConfigPath, { force: true, maxRetries: 10 });
        } catch { /* a verificação abaixo informa a falha */ }
        try {
            if (fs.existsSync(this.profilePath)) fs.rmSync(this.profilePath, { force: true, maxRetries: 10 });
        } catch { /* ignora */ }
        try {
            const clientConf = path.join(this.dataDir, "wireguard-client.conf");
            if (fs.existsSync(clientConf)) fs.rmSync(clientConf, { force: true, maxRetries: 10 });
        } catch { /* ignora */ }
        try {
            const optimized = path.join(this.dataDir, "optimized-profile.conf");
            if (fs.existsSync(optimized)) fs.rmSync(optimized, { force: true, maxRetries: 10 });
        } catch { /* ignora */ }
        try {
            const marker = path.join(this.dataDir, "optimization-marker.json");
            if (fs.existsSync(marker)) fs.rmSync(marker, { force: true, maxRetries: 10 });
        } catch { /* ignora */ }
        try {
            const activation = path.join(this.dataDir, "activation-state.json");
            if (fs.existsSync(activation)) fs.rmSync(activation, { force: true, maxRetries: 10 });
        } catch { /* ignora */ }
        try {
            const snapshot = this.routeSnapshotPath();
            if (fs.existsSync(snapshot)) fs.rmSync(snapshot, { force: true, maxRetries: 10 });
        } catch { /* ignora */ }
        this.routeId = null;
        this.routeCountry = null;
        this.routeCity = null;
        this.routeLabel = null;
        this.pingMs = null;
        const residualFiles = [
            proton.protonSessionFile(this.dataDir),
            this.profilePath,
            this.serviceConfigPath,
            path.join(this.dataDir, "wireguard-client.conf"),
            path.join(this.dataDir, "optimized-profile.conf"),
            path.join(this.dataDir, "optimization-marker.json"),
            path.join(this.dataDir, "activation-state.json"),
            this.routeSnapshotPath(),
        ].filter(file => fs.existsSync(file));
        if (residualFiles.length > 0)
            this.options.log("warn", "logout Proton deixou arquivos residuais", { arquivos: residualFiles });
        return removedSession && residualFiles.length === 0;
    }

    public async optimizeProton(options: ProtonOptimizationOptions): Promise<proton.ProtonOptimizationResult & { cancelled?: boolean; deferred?: boolean }> {
        // Verificado fora da fila: dentro dela a otimização anterior já terminou
        // e um segundo pedido ficaria minutos esperando em vez de ser recusado.
        if (this.optimizationPending) return { success: false, error: "Já existe uma otimização Proton em andamento." };
        this.optimizationPending = true;
        return this.serial(async () => {
            if (!isWindows() || process.arch !== "x64") return { success: false, error: "A VPN do plugin nesta versão exige Windows x64." };
            const settings = this.settings();
            const username = normalizeUsername(settings.protonUsername);
            if (!username) return { success: false, error: "Faça login com sua conta Proton antes de otimizar a rota." };

            const wasActive = (await this.getStatus()).active;
            if (this.state === "blocked_external") return { success: false, error: this.externalReason || "WireSock externo está ativo." };
            if (wasActive) {
                const stopped = await this.stopInternal(false);
                if (!stopped.success) return { success: false, error: stopped.error || "Não foi possível pausar a VPN para otimizar a rota." };
            }
            const pauseBeforeOptimizeMs = typeof options.pauseBeforeOptimizeMs === "number" && Number.isFinite(options.pauseBeforeOptimizeMs)
                ? Math.max(0, Math.min(options.pauseBeforeOptimizeMs, 2 * 60_000))
                : 0;
            if (pauseBeforeOptimizeMs > 0) {
                this.options.log("info", "VPN pausada antes da otimização", { duracaoMs: pauseBeforeOptimizeMs, estavaAtiva: wasActive });
                await new Promise<void>(resolve => setTimeout(resolve, pauseBeforeOptimizeMs));
            }

            const restorePreviousRoute = async (): Promise<string | null> => {
                if (!wasActive) return null;
                const restored = await this.startInternal(options.relaunch !== false);
                return restored.success ? null : restored.error || "Não foi possível reativar a rota WireGuard anterior.";
            };

            const previousProfile = (() => { try { return fs.readFileSync(this.profilePath, "utf8"); } catch { return null; } })();
            const previousRoute = { routeId: this.routeId, routeCountry: this.routeCountry, routeCity: this.routeCity, routeLabel: this.routeLabel, pingMs: this.pingMs };
            const id = options.requestId || `proton-${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const controller = new AbortController();
            this.optimization = { id, controller };
            try {
                let result: proton.ProtonOptimizationResult;
                try {
                    result = await proton.generateOptimalProtonConfig(this.dataDir, {
                        username,
                        country: options.country ?? settings.protonCountry,
                        serverId: options.serverId,
                        freeOnly: options.freeOnly ?? settings.protonFreeOnly,
                        autoPing: options.autoPing ?? settings.protonAutoPing,
                        speedTest: options.speedTest === true,
                        skip: server => this.routeQuarantined(server),
                        signal: controller.signal,
                        onProgress: progress => options.onProgress?.({ ...progress, requestId: id }),
                        log: this.options.log,
                    });
                    if (!result.success && !options.serverId && !options.speedTest && /quarentena/i.test(result.error || "")) {
                        // O confgen escolheu por ping uma rota em quarentena (ex.: datacenter
                        // caído): troca por um servidor escolhido pelo plugin.
                        const { candidate } = await this.pickRouteCandidate(username, settings, "");
                        if (candidate) {
                            this.options.log("info", "otimização: rota por ping estava em quarentena; usando outra", { rota: candidate.name });
                            result = await proton.generateOptimalProtonConfig(this.dataDir, {
                                username,
                                serverId: candidate.name,
                                freeOnly: options.freeOnly ?? settings.protonFreeOnly,
                                autoPing: false,
                                skip: server => this.routeQuarantined(server),
                                signal: controller.signal,
                                log: this.options.log,
                            });
                        }
                    }
                } catch (error) {
                    const restoreError = await restorePreviousRoute();
                    if (restoreError) this.options.log("error", "otimização falhou e a rota anterior não voltou", { erro: restoreError });
                    throw error;
                }
                if (controller.signal.aborted) {
                    const restoreError = await restorePreviousRoute();
                    return { success: false, cancelled: true, error: restoreError || "Otimização Proton cancelada." };
                }
                // Persistir antes de religar: com relaunch, startInternal chama
                // app.exit() e nada depois dele chega a executar.
                this.applyProtonResult(result);
                if (result.success && wasActive) {
                    const restartError = await restorePreviousRoute();
                    if (restartError && routeTestFailed(restartError) && previousProfile) {
                        // A rota nova não passa tráfego: volta para a que funcionava.
                        this.writeProfileAtomically(previousProfile);
                        Object.assign(this, previousRoute);
                        this.persistRouteSnapshot();
                        const back = await this.startInternal(false);
                        this.options.log("warn", "rota nova reprovada; rota anterior restaurada", { nova: result.server, religada: back.success, erro: back.error });
                        return { ...result, success: false, error: `A rota ${result.server || "nova"} não passa tráfego e ficou em quarentena por 6h; a rota anterior foi restaurada${back.success ? "." : `, mas não religou: ${back.error}`}` };
                    }
                    if (restartError) return { ...result, success: false, error: restartError };
                } else if (!result.success && wasActive) {
                    const restoreError = await restorePreviousRoute();
                    if (restoreError) return { ...result, error: `${result.error || "A otimização falhou."} ${restoreError}` };
                }
                return result;
            } finally {
                this.optimization = null;
            }
        }).finally(() => { this.optimizationPending = false; });
    }

    public cancelOptimization(requestId: string): boolean {
        if (!this.optimization || this.optimization.id !== requestId) return false;
        this.optimization.controller.abort();
        return true;
    }

    public listAvailableRoutes(countries?: string[]): Promise<{ success: boolean; servers?: proton.ProtonServerEntry[]; error?: string }> {
        const settings = this.settings();
        const username = normalizeUsername(settings.protonUsername);
        const countriesArg = Array.isArray(countries) && countries.length > 0
            ? countries.map(c => String(c).trim().toUpperCase()).filter(Boolean).join(",")
            : undefined;
        // Mostra só rotas que generateOptimalProtonConfig aceita aplicar.
        return proton.listAvailableServers(this.dataDir, {
            username,
            countries: countriesArg,
            freeOnly: settings.protonFreeOnly,
            p2pOnly: true,
            log: this.options.log,
        }).then(result => result.success && result.servers
            ? { ...result, servers: result.servers.filter(server => proton.isOptimizationRouteAllowed(server) && !this.routeQuarantined(server)) }
            : result);
    }

    public applySelectedRoute(options: { country?: string; serverId?: string }): Promise<proton.ProtonOptimizationResult & { cancelled?: boolean; deferred?: boolean }> {
        return this.optimizeProton({
            country: options.country,
            serverId: options.serverId,
            autoPing: true,
            speedTest: false,
        });
    }

    public autoOptimizeRoute(): Promise<proton.ProtonOptimizationResult & { checked?: boolean; changed?: boolean; currentLoad?: number; selectedServer?: string; pingCandidates?: number }> {
        return (async () => {
            const status = await this.getStatus();
            if (!status.active) return { success: false, checked: false, changed: false, error: "VPN inativa." };
            const settings = this.settings();
            const currentId = this.routeId?.toLowerCase() || this.readEndpointFromProfile()?.hostname.toLowerCase();
            const listed = await proton.listAvailableServers(this.dataDir, {
                username: normalizeUsername(settings.protonUsername),
                countries: undefined,
                freeOnly: settings.protonFreeOnly,
                p2pOnly: true,
                log: this.options.log,
            });
            if (!listed.success || !listed.servers) return { success: false, checked: false, changed: false, error: listed.error || "Não foi possível consultar as rotas." };
            // Comparação exata: substring confundia US-NY#1 com US-NY#10.
            const current = currentId
                ? listed.servers.find(server => server.id.toLowerCase() === currentId || server.name.toLowerCase() === currentId)
                : undefined;
            const currentLoad = current?.load;
            if (typeof currentLoad !== "number" || currentLoad <= AUTO_ROUTE_LOAD_LIMIT)
                return { success: true, checked: true, changed: false, currentLoad, server: current?.name, load: currentLoad, pingMs: current?.pingMs };
            // Primeiro consultamos a lista inteira. Só as 20 rotas com menor
            // carga passam para a etapa de comparação de latência, evitando
            // testar dezenas de servidores desnecessariamente.
            const pingCandidates = listed.servers
                .filter(proton.isOptimizationRouteAllowed)
                .filter(server => server.id !== current?.id && !this.routeQuarantined(server) && typeof server.load === "number" && server.load < currentLoad)
                .sort((a, b) => (a.load ?? 100) - (b.load ?? 100) || a.country.localeCompare(b.country) || a.name.localeCompare(b.name))
                .slice(0, AUTO_ROUTE_PING_CANDIDATES);
            const selected = pingCandidates
                .sort((a, b) => (a.pingMs ?? Number.POSITIVE_INFINITY) - (b.pingMs ?? Number.POSITIVE_INFINITY) || (a.load ?? 100) - (b.load ?? 100))[0];
            if (!selected) return { success: false, checked: true, changed: false, currentLoad, pingCandidates: 0, error: `Todas as rotas disponíveis estão acima de ${AUTO_ROUTE_LOAD_LIMIT}% ou sem dados suficientes.` };
            const result = await this.optimizeProton({ serverId: selected.id, autoPing: true, speedTest: false, relaunch: false });
            return { ...result, checked: true, changed: result.success === true, currentLoad, selectedServer: selected.name, pingCandidates: pingCandidates.length };
        })();
    }

    private async inspect(): Promise<windows.WireSockInspection | null> {
        try {
            return await windows.inspectWireSockAsync(this.serviceConfigPath);
        } catch (error) {
            this.options.log("warn", "consulta do WireSock inconclusiva", { erro: errorMessage(error) });
            return null;
        }
    }

    private settings(): VpnSettings {
        const raw = this.options.readSettings();
        const settings = normalizeVpnSettings(raw);
        if (!settings.protonUsername) settings.protonUsername = proton.savedSessionUsername(this.dataDir);
        return settings;
    }

    private serial<T>(operation: () => Promise<T>): Promise<T> {
        const current = this.operationQueue.catch(() => {}).then(operation);
        this.operationQueue = current.catch(() => {});
        return current;
    }

    private buildRouteLabel(): string | null {
        const parts: string[] = [];
        if (this.routeCountry) parts.push(this.routeCountry.toUpperCase());
        if (this.routeCity) parts.push(this.routeCity);
        if (parts.length === 0 && this.routeId) parts.push(this.routeId);
        return parts.length === 0 ? null : parts.join(" - ");
    }

    private applyProtonResult(result: { success: boolean; server?: unknown; country?: unknown; city?: unknown; pingMs?: unknown }): void {
        if (!result.success) return;
        if (typeof result.server === "string" && result.server.trim()) this.routeId = result.server.trim().slice(0, 160);
        if (typeof result.country === "string" && result.country.trim()) this.routeCountry = result.country.trim().slice(0, 4).toUpperCase();
        if (typeof result.city === "string" && result.city.trim()) this.routeCity = result.city.trim().slice(0, 120);
        if (typeof result.pingMs === "number" && Number.isFinite(result.pingMs) && result.pingMs > 0) this.pingMs = result.pingMs;
        this.routeLabel = this.buildRouteLabel();
        this.persistRouteSnapshot();
    }

    private async ensurePingFromExistingProfile(): Promise<void> {
        if (this.pingMs !== null && Number.isFinite(this.pingMs) && this.pingMs > 0) return;
        if (!fs.existsSync(this.profilePath)) return;
        try {
            const raw = fs.readFileSync(this.profilePath, "utf8");
            const endpoint = windows.extractEndpointFromWireGuardConfig(raw);
            if (!endpoint?.host) return;
            const sample = await Promise.all([
                windows.pingEndpoint(endpoint.host, endpoint.port, 2000),
                windows.pingEndpoint(endpoint.host, endpoint.port, 2000),
            ]);
            const valids = sample.filter((r): r is { pingMs: number } => typeof r?.pingMs === "number" && Number.isFinite(r.pingMs) && r.pingMs > 0);
            if (valids.length === 0) return;
            const avg = Math.round(valids.reduce((acc, r) => acc + r.pingMs, 0) / valids.length);
            if (!Number.isFinite(avg) || avg <= 0) return;
            this.pingMs = avg;
            this.options.log("info", "ping calculado a partir do endpoint do perfil wireguard", { host: endpoint.host, pingMs: avg });
            this.persistRouteSnapshot();
        } catch (error) {
            this.options.log("warn", "não consegui calcular ping a partir do endpoint do perfil", { erro: errorMessage(error) });
        }
    }

    private routeSnapshotPath(): string {
        return path.join(this.dataDir, "route-snapshot.json");
    }

    private persistRouteSnapshot(): void {
        try {
            fs.mkdirSync(this.dataDir, { recursive: true });
            const temporary = this.routeSnapshotPath() + ".tmp";
            fs.writeFileSync(temporary, JSON.stringify({
                routeId: this.routeId,
                routeCountry: this.routeCountry,
                routeCity: this.routeCity,
                routeLabel: this.routeLabel,
                pingMs: this.pingMs,
                savedAt: Date.now(),
            }), "utf8");
            fs.renameSync(temporary, this.routeSnapshotPath());
        } catch { /* ignora erro de persistencia do snapshot, nao e critico */ }
    }

    private restoreRouteSnapshot(): void {
        try {
            if (fs.existsSync(this.routeSnapshotPath())) {
                const raw = JSON.parse(fs.readFileSync(this.routeSnapshotPath(), "utf8")) as Record<string, unknown>;
                if (typeof raw.routeId === "string") this.routeId = raw.routeId.slice(0, 160);
                if (typeof raw.routeCountry === "string") this.routeCountry = raw.routeCountry.slice(0, 4).toUpperCase();
                if (typeof raw.routeCity === "string") this.routeCity = raw.routeCity.slice(0, 120);
                if (typeof raw.routeLabel === "string") this.routeLabel = raw.routeLabel.slice(0, 200);
                const rping = raw.pingMs;
                if (typeof rping === "number" && Number.isFinite(rping) && rping > 0) this.pingMs = rping;
            }
        } catch { /* sem snapshot, os campos ficam null mesmo */ }
        if (this.pingMs === null) {
            try {
                const markerPath = path.join(this.dataDir, "optimization-marker.json");
                if (fs.existsSync(markerPath)) {
                    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Record<string, unknown>;
                    const mping = marker.pingMs ?? marker.ping ?? marker.latencyMs;
                    if (typeof mping === "number" && Number.isFinite(mping) && mping > 0) this.pingMs = mping;
                }
            } catch { /* marker opcional */ }
        }
    }

    private readEndpointFromProfile(): { hostname: string; country: string | null } | null {
        try {
            if (!fs.existsSync(this.profilePath)) return null;
            const raw = fs.readFileSync(this.profilePath, "utf8");
            for (const line of raw.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#")) continue;
                const match = /^Endpoint\s*=\s*(.+)$/i.exec(trimmed);
                if (!match) continue;
                const endpoint = match[1].trim();
                const host = endpoint.includes(":") ? endpoint.slice(0, endpoint.lastIndexOf(":")) : endpoint;
                const countryMatch = /(^|[.-])([A-Z]{2})([.-]|(?:\d|vp|node|proton))/i.exec(host);
                const country = countryMatch ? countryMatch[2].toUpperCase() : null;
                return { hostname: host, country };
            }
            return null;
        } catch {
            return null;
        }
    }

    private statusMessage(): string {
        switch (this.state) {
            case "active": return "VPN WireGuard ativa para este Discord";
            case "preparing": return "Preparando perfil e WireSock";
            case "starting": return "Iniciando túnel WireGuard";
            case "restart_pending": return "VPN preparada; reiniciando Discord";
            case "stopping": return "Restaurando rede normal";
            case "blocked_external": return this.externalReason || "WireSock externo está ativo";
            case "recovery_required": return this.recoveryTimer ? "VPN interrompida; recuperação automática agendada" : "A rede precisa de recuperação manual";
            default: return "VPN inativa";
        }
    }

    private setDiagnostic(kind: VpnDiagnostic["kind"], ok: boolean, detail: unknown): void {
        this.lastDiagnostic = { at: new Date().toISOString(), kind, ok, detail: safeDiagnosticDetail(detail) };
    }

    private blockExternal(reason: string): void {
        this.state = "blocked_external";
        this.externalReason = safeDiagnosticDetail(reason);
        this.setDiagnostic("ownership", false, this.externalReason);
        this.stopWatchdog();
        this.options.log("warn", "VPN recusada para preservar WireSock externo", { motivo: this.externalReason });
    }

    private async startInternal(relaunch: boolean): Promise<VpnOperationResult> {
        if (!isSupportedWindowsArchitecture(process.platform, process.arch)) {
            this.state = "blocked_external";
            this.externalReason = "A VPN do plugin nesta versão está disponível somente no Windows x64.";
            return { success: false, state: this.state, error: this.externalReason };
        }
        // Estados transitórios (StartPending/StopPending) fazem a consulta
        // falhar; devolve um resultado em vez de rejeitar a operação inteira.
        let existing = await this.inspect();
        for (let attempt = 0; attempt < 3 && (!existing || (existing.active && !existing.owned)); attempt++) {
            await new Promise<void>(r => setTimeout(r, 600));
            existing = await this.inspect();
        }
        if (!existing) return { success: false, state: this.state, error: "Estado do WireSock inconclusivo; tente novamente em alguns segundos." };
        if (existing.active && existing.owned) {
            const owner = this.readOwner();
            if (owner && owner.pid !== process.pid && processAlive(owner.pid) && !owner.restarting) {
                this.blockExternal("Outra instância do LefferzinBypass já controla esta sessão WireSock.");
                return { success: false, state: this.state, error: this.externalReason || undefined };
            }
            if (this.state !== "active") {
                this.generation = Math.max(this.generation, owner?.generation ?? 0);
                this.adoptOwnership(owner, existing);
                this.state = "active";
                this.discordPid = process.pid;
                this.startWatchdog();
                this.startDiagnostics("adoption");
                this.verifyAdoptedRoute("adoption");
                void this.ensurePingFromExistingProfile();
            }
            return { success: true, state: "active", message: this.statusMessage() };
        }
        if (existing.active && !existing.owned) {
            // Nunca encerre uma sessão que o plugin não consegue provar que é
            // sua. A limpeza destrutiva fica reservada ao script global
            // manual; o fluxo normal apenas bloqueia o conflito.
            this.options.log("warn", "WireSock externo ativo antes do start; ativação bloqueada", {
                services: existing.services,
                registeredServices: existing.registeredServices,
                foreignRegisteredServices: existing.foreignRegisteredServices,
                pids: existing.processIds,
                motivo: existing.reason,
            });
            this.blockExternal(existing.reason || "WireSock externo está ativo.");
            return { success: false, state: this.state, error: this.externalReason || undefined };
        }
        this.state = "preparing";
        this.externalReason = null;
        this.generation++;
        let owner: VpnOwnerRecord | null = null;
        let started = false;
        try {
            await this.migrateGuiState();
            // O lock precisa ser adquirido antes de gerar/escrever
            // wireguard.conf. Se duas instâncias chegarem aqui juntas, a
            // segunda não pode sobrescrever o perfil enquanto a primeira
            // ainda está iniciando o serviço.
            owner = await this.acquireOwnership();
            const settings = this.settings();
            if (!settings.protonUsername) throw new Error("Faça login com sua conta Proton antes de ativar.");
            if (!fs.existsSync(this.profilePath)) {
                let generated: proton.ProtonOptimizationResult | null = null;
                for (let attempt = 0; attempt < 2 && (generated === null || !generated.success); attempt++) {
                    if (attempt > 0) {
                        this.options.log("warn", "geração de perfil Proton falhou; tentando novamente após 800ms", { erro: generated?.error });
                        await new Promise<void>(r => setTimeout(r, 800));
                    }
                    generated = await proton.generateOptimalProtonConfig(this.dataDir, {
                        username: settings.protonUsername,
                        country: settings.protonCountry,
                        freeOnly: settings.protonFreeOnly,
                        autoPing: settings.protonAutoPing,
                        skip: server => this.routeQuarantined(server),
                        log: this.options.log,
                    });
                }
                if (!generated || !generated.success) throw new Error(generated?.error || "Não foi possível gerar a configuração Proton.");
                this.applyProtonResult(generated);
            } else {
                const endpoint = this.readEndpointFromProfile();
                if (endpoint?.country && !this.routeCountry) this.routeCountry = endpoint.country;
                if (endpoint?.hostname && !this.routeId && !isIpAddress(endpoint.hostname)) this.routeId = endpoint.hostname.slice(0, 160);
                if (!this.routeLabel) this.routeLabel = this.buildRouteLabel();
                void this.ensurePingFromExistingProfile();
            }
            const raw = fs.readFileSync(this.profilePath, "utf8");
            const validation = windows.validateWireGuardProfile(raw);
            if (!validation.valid) throw new Error(validation.error);

            const apps = this.discordAllowedApps();
            const probe = this.prepareRouteProbe();
            owner.probePath = probe;
            this.writeOwner(owner);
            this.state = "starting";
            // Rota nova ou não confirmada: sobe primeiro só com o probe no túnel.
            // O Discord fica na rede normal e só entra numa rota que já provou
            // alcançar o Discord; assim ele nunca trava durante teste/failover.
            const pretest = Boolean(probe) && !this.routeRecentlyVerified();
            if (pretest) {
                await windows.startWireSockService(this.serviceConfigPath, raw, [probe!], this.options.log);
                started = true;
                if (await this.routeCarriesNoTraffic("pretest")) throw new Error(ROUTE_FAILURE_MESSAGE);
            }
            if (probe) apps.push(probe);
            const startedResult = await windows.startWireSockService(this.serviceConfigPath, raw, apps, this.options.log);
            started = true;
            owner.configPath = startedResult.configPath;
            owner.restarting = relaunch;
            this.writeOwner(owner);
            this.discordPid = process.pid;
            this.state = relaunch ? "restart_pending" : "active";
            this.startWatchdog();
            this.startDiagnostics("activation");
            // Rota já confirmada recentemente: confere com o Discord dentro.
            // Testa antes de qualquer reinício: depois do relaunch não há como
            // devolver a rota anterior.
            if (!pretest && await this.routeCarriesNoTraffic("activation")) throw new Error(ROUTE_FAILURE_MESSAGE);
            this.markRouteVerified();
            if (relaunch) {
                if (!this.requestRelaunch()) {
                    this.state = "active";
                    owner.restarting = false;
                    this.writeOwner(owner);
                    return { success: false, state: this.state, error: "A VPN foi iniciada, mas não consegui reiniciar o Discord para aplicar a rota." };
                }
                return { success: true, state: "restart_pending", message: "VPN preparada; o Discord será reiniciado." };
            }
            return { success: true, state: "active", message: this.statusMessage() };
        } catch (error) {
            this.stopWatchdog();
            if (owner && (started || (await this.inspect())?.active !== false)) {
                // Mesmo depois de uma ativação parcial, nunca use a limpeza
                // global automaticamente. A inspeção do perfil/serviço é a
                // única prova autorizada para parar o que pertence ao plugin;
                // se ela não confirmar ownership, deixe recovery_required.
                const cleanup = await windows.stopOwnedWireSock(this.serviceConfigPath, this.options.log);
                if (!cleanup.stopped) {
                    this.state = "recovery_required";
                    this.setDiagnostic("wireguard", false, cleanup.error || "limpeza incompleta");
                    return { success: false, state: this.state, error: `A ativação falhou e a rede não foi restaurada: ${cleanup.error || "limpeza incompleta"}.` };
                }
            }
            if (owner) {
                this.removeProbe();
                this.releaseOwnership(owner);
            }
            this.state = "inactive";
            const message = errorMessage(error);
            this.setDiagnostic("wireguard", false, message);
            // Rota reprovada e UAC recusado são resultados esperados, não defeitos:
            // ficam no log local sem gerar relatório de erro.
            this.options.log(routeTestFailed(message) || needsAdminConsent(message) ? "warn" : "error", "ativação VPN falhou", { erro: message });
            return { success: false, state: this.state, error: message };
        }
    }

    private async stopInternal(relaunch: boolean, forceNuclear = false): Promise<VpnOperationResult> {
        if (!isSupportedWindowsArchitecture(process.platform, process.arch)) return { success: false, state: "blocked_external", error: "A VPN do plugin nesta versão exige Windows x64." };
        this.stopWatchdog();
        const inspection = await this.inspect();
        if (!inspection) {
            this.state = "recovery_required";
            return { success: false, state: this.state, error: "Estado do WireSock inconclusivo; a rede não foi alterada." };
        }
        const owner = this.readOwner();
        const needsInactiveCleanup = Boolean(owner)
            || this.state === "preparing"
            || this.state === "starting"
            || this.state === "stopping"
            || this.state === "restart_pending"
            || this.state === "recovery_required";
        if (!inspection.active && !needsInactiveCleanup) {
            if (owner) this.releaseOwnership(owner);
            this.removeProbe();
            this.state = "inactive";
            this.discordPid = null;
            return { success: true, state: this.state, message: this.statusMessage() };
        }
        if (!forceNuclear && inspection.active && !inspection.owned) {
            this.blockExternal(inspection.reason || "WireSock externo está ativo; não será interrompido.");
            return { success: false, state: this.state, error: this.externalReason || undefined };
        }
        this.state = "stopping";
        let cleanup: windows.WireSockCleanupResult;
        if (forceNuclear) {
            cleanup = await windows.stopAllWireSockNuclear(this.options.log);
        } else {
            cleanup = await windows.stopOwnedWireSock(this.serviceConfigPath, this.options.log);
        }
        if (!cleanup.stopped) {
            this.state = "recovery_required";
            this.setDiagnostic("wireguard", false, cleanup.error || "limpeza incompleta");
            return { success: false, state: this.state, error: cleanup.error || "Não foi possível restaurar a rede." };
        }
        this.removeProbe();
        if (owner) this.releaseOwnership(owner);
        this.discordPid = null;
        this.state = "inactive";
        this.externalReason = null;
        this.setDiagnostic("wireguard", true, "serviço WireSock próprio parado e rede restaurada");
        if (relaunch && !this.restarting) {
            if (!this.requestRelaunch())
                return { success: false, state: this.state, error: "A rede foi restaurada, mas não consegui reiniciar o Discord." };
            return { success: true, state: "restart_pending", message: "Rede restaurada; o Discord será reiniciado." };
        }
        return { success: true, state: this.state, message: this.statusMessage() };
    }

    // Só o Discord em si. O Update.exe fica fora do túnel: a verificação de
    // atualização da inicialização nunca pode depender da rota VPN.
    private discordAllowedApps(): string[] {
        return [path.resolve(process.execPath)];
    }

    /**
     * Um túnel que não carrega tráfego deixa o Discord inteiro sem rede (tela
     * travada, "checking for updates" infinito). O probe roda pelo túnel; só
     * uma resposta explícita de falha conta como prova. Probe ausente ou com
     * saída ilegível não derruba nada.
     */
    private quarantinePath(): string {
        return path.join(this.dataDir, "route-quarantine.json");
    }

    private readQuarantine(): Array<{ server: string | null; country: string | null; city: string | null; until: number }> {
        try {
            const raw = JSON.parse(fs.readFileSync(this.quarantinePath(), "utf8")) as unknown;
            return Array.isArray(raw) ? raw.filter(entry => entry && typeof entry.until === "number" && entry.until > Date.now()) : [];
        } catch { return []; }
    }

    // Uma rota reprovada fica fora das escolhas automáticas por 6h. A cidade
    // inteira também: as falhas observadas são por datacenter (US-FREE#134 e
    // #142, ambos em 194.180.34.x).
    private routeQuarantined(server: { id?: string; name?: string; country?: string; city?: string }): boolean {
        const name = (server.name || server.id || "").toLowerCase();
        const country = (server.country || "").toUpperCase();
        const city = (server.city || "").toLowerCase();
        const entries = this.readQuarantine();
        if (entries.some(entry => entry.server && entry.server.toLowerCase() === name)) return true;
        // Bloqueios costumam ser por servidor (IP de saída); a cidade inteira só
        // sai quando dois servidores dela falharam (datacenter fora do ar).
        const sameCity = new Set(entries
            .filter(entry => entry.city && city && entry.city.toLowerCase() === city && (entry.country || "").toUpperCase() === country)
            .map(entry => (entry.server || "").toLowerCase()));
        return sameCity.size >= 2;
    }

    private quarantineCurrentRoute(): void {
        if (!this.routeId && !this.routeCity) return;
        const entries = this.readQuarantine();
        entries.push({ server: this.routeId, country: this.routeCountry, city: this.routeCity, until: Date.now() + ROUTE_QUARANTINE_MS });
        try { fs.writeFileSync(this.quarantinePath(), JSON.stringify(entries.slice(-50)), "utf8"); } catch { /* opcional */ }
        this.options.log("warn", "rota colocada em quarentena por 6h", { rota: this.routeId, cidade: this.routeCity });
    }

    private routeVerifiedPath(): string {
        return path.join(this.dataDir, "route-verified.json");
    }

    private routeRecentlyVerified(): boolean {
        try {
            const marker = JSON.parse(fs.readFileSync(this.routeVerifiedPath(), "utf8")) as { profileMtime?: unknown; at?: unknown };
            return marker.profileMtime === this.profileStamp() && typeof marker.at === "number" && Date.now() - marker.at < ROUTE_VERIFIED_MS;
        } catch { return false; }
    }

    private markRouteVerified(): void {
        const stamp = this.profileStamp();
        if (stamp === null) return;
        try { fs.writeFileSync(this.routeVerifiedPath(), JSON.stringify({ profileMtime: stamp, at: Date.now() }), "utf8"); } catch { /* opcional */ }
        try { fs.rmSync(this.routeFailurePath(), { force: true }); } catch { /* opcional */ }
        this.routeRetryAt = 0;
    }

    /**
     * Liga a VPN e, se a rota não alcançar o Discord, troca sozinho por outra
     * (servidor reprovado fica em quarentena). Sem nenhuma rota boa, o Discord
     * segue na rede normal e a abertura seguinte só tenta de novo depois de
     * ROUTE_RETRY_MS. O usuário não precisa otimizar nada à mão.
     */
    private async startWithFailover(relaunch: boolean): Promise<VpnOperationResult> {
        let result: VpnOperationResult = this.routeKnownBroken()
            ? { success: false, state: this.state, error: ROUTE_FAILURE_MESSAGE }
            : await this.startInternal(relaunch);
        // Bloqueios são por servidor: outro servidor do mesmo país costuma
        // funcionar e mantém o ping. Dois servidores reprovados na mesma
        // cidade tiram a cidade inteira (quarentena), e aí outros países entram.
        const preferredCountry = (this.routeCountry || "").toUpperCase();
        for (let attempt = 1; attempt <= ROUTE_FAILOVER_ATTEMPTS && !result.success && (routeTestFailed(result.error) || /quarentena/i.test(result.error || "")); attempt++) {
            const settings = this.settings();
            const username = normalizeUsername(settings.protonUsername);
            if (!username) break;
            const { candidate, error: listError } = await this.pickRouteCandidate(username, settings, preferredCountry);
            if (!candidate) {
                this.options.log("warn", "failover sem rota candidata", { erro: listError });
                break;
            }
            this.options.log("warn", "rota sem acesso ao Discord; trocando de rota automaticamente", { tentativa: attempt, rotaAnterior: this.routeId, novaRota: candidate.name });
            const generated = await proton.generateOptimalProtonConfig(this.dataDir, {
                username,
                serverId: candidate.name,
                freeOnly: settings.protonFreeOnly,
                autoPing: false,
                skip: server => this.routeQuarantined(server),
                log: this.options.log,
            });
            if (!generated.success) {
                this.options.log("warn", "failover não conseguiu gerar a rota", { rota: candidate.name, erro: generated.error });
                continue;
            }
            this.applyProtonResult(generated);
            result = await this.startInternal(relaunch);
        }
        if (result.success) {
            this.routeRetryAt = 0;
        } else if (routeTestFailed(result.error)) {
            this.routeRetryAt = Date.now() + ROUTE_RETRY_MS;
            this.options.log("warn", "nenhuma rota alcançou o Discord; seguindo sem VPN e tentando de novo mais tarde", { minutos: ROUTE_RETRY_MS / 60_000 });
        }
        return result;
    }

    /**
     * O proton-confgen ignora -exclude-servers na seleção automática, então o
     * plugin escolhe o servidor e o pede explicitamente: sem quarentena, dentro
     * dos limites de país/carga, preferindo o país indicado (mantém o ping).
     */
    private async pickRouteCandidate(username: string, settings: VpnSettings, preferredCountry: string): Promise<{ candidate?: proton.ProtonServerEntry; error?: string }> {
        const listed = await proton.listAvailableServers(this.dataDir, {
            username,
            countries: settings.protonCountry || undefined,
            freeOnly: settings.protonFreeOnly,
            p2pOnly: true,
            log: this.options.log,
        });
        const preferred = preferredCountry.toUpperCase();
        const sameCountry = (server: proton.ProtonServerEntry) => (preferred && server.country.toUpperCase() === preferred ? 0 : 1);
        const candidate = (listed.servers ?? [])
            .filter(server => proton.isOptimizationRouteAllowed(server) && !this.routeQuarantined(server))
            .sort((a, b) => sameCountry(a) - sameCountry(b) || (a.score ?? 99) - (b.score ?? 99) || (a.load ?? 100) - (b.load ?? 100))[0];
        return { candidate, error: listed.error };
    }

    private checkRouteHealth(): void {
        if (this.routeHealthBusy || Date.now() - this.lastRouteHealthAt < ROUTE_HEALTH_MS) return;
        const probePath = this.readOwner()?.probePath;
        if (!probePath || !fs.existsSync(probePath)) return;
        this.routeHealthBusy = true;
        this.lastRouteHealthAt = Date.now();
        const generation = this.generation;
        void windows.runRouteProbe(probePath).then(result => {
            // Saída ilegível não é prova; só uma resposta explícita sem Discord é.
            if (!result || probeShowsTunnel(result) || this.state !== "active" || generation !== this.generation) return;
            this.options.log("warn", "rota parou de alcançar o Discord durante o uso; confirmando antes de trocar");
            this.verifyAdoptedRoute("watchdog");
        }).catch(() => { /* o próximo ciclo tenta de novo */ }).finally(() => { this.routeHealthBusy = false; });
    }

    private routeFailurePath(): string {
        return path.join(this.dataDir, "route-failed.json");
    }

    private profileStamp(): number | null {
        try { return fs.statSync(this.profilePath).mtimeMs; } catch { return null; }
    }

    private routeKnownBroken(): boolean {
        try {
            const marker = JSON.parse(fs.readFileSync(this.routeFailurePath(), "utf8")) as { profileMtime?: unknown };
            const stamp = this.profileStamp();
            return stamp !== null && marker.profileMtime === stamp;
        } catch { return false; }
    }

    private rememberRouteFailure(): void {
        const stamp = this.profileStamp();
        if (stamp === null) return;
        try { fs.writeFileSync(this.routeFailurePath(), JSON.stringify({ profileMtime: stamp, at: Date.now() }), "utf8"); } catch { /* opcional */ }
    }

    private async routeCarriesNoTraffic(stage: string): Promise<boolean> {
        const probePath = this.readOwner()?.probePath ?? this.probePath;
        if (!probePath || !fs.existsSync(probePath)) return false;
        let last: Record<string, unknown> | null = null;
        for (let attempt = 1; attempt <= 2; attempt++) {
            await new Promise<void>(resolve => setTimeout(resolve, attempt === 1 ? 4_000 : 6_000));
            last = await windows.runRouteProbe(probePath).catch(() => null);
            if (!last) return false;
            if (probeShowsTunnel(last)) {
                this.options.log("info", "teste de rota do Discord confirmou saída pela VPN", { stage, tentativa: attempt });
                this.markRouteVerified();
                try { fs.rmSync(this.routeFailurePath(), { force: true }); } catch { /* opcional */ }
                return false;
            }
            this.options.log("warn", "teste de rota do Discord não confirmou saída pela VPN", { stage, tentativa: attempt, result: safeDiagnosticDetail(JSON.stringify(last), 500) });
        }
        this.setDiagnostic("route", false, safeDiagnosticDetail(JSON.stringify(last), 500));
        this.rememberRouteFailure();
        this.quarantineCurrentRoute();
        try { fs.rmSync(this.routeVerifiedPath(), { force: true }); } catch { /* opcional */ }
        return true;
    }

    private verifyAdoptedRoute(stage: string): void {
        const generation = this.generation;
        void this.serial(async () => {
            if (this.state !== "active" || generation !== this.generation) return;
            if (!await this.routeCarriesNoTraffic(stage)) return;
            if (this.state !== "active" || generation !== this.generation) return;
            const result = await this.stopInternal(false);
            this.setDiagnostic("route", false, ROUTE_FAILURE_MESSAGE);
            this.options.log("warn", "VPN desligada: a rota adotada não passa tráfego", { stage, sucesso: result.success, erro: result.error });
            if (result.success && this.options.isEnabled()) await this.startWithFailover(false);
        }).catch(error => this.options.log("warn", "verificação da rota adotada falhou", { erro: errorMessage(error) }));
    }

    private prepareRouteProbe(): string | undefined {
        try {
            const source = proton.findProtonConfgenExe();
            // Cópias de sessões anteriores (14 MB cada) ficavam para trás.
            const current = this.readOwner()?.probePath;
            for (const name of fs.readdirSync(this.dataDir)) {
                const file = path.join(this.dataDir, name);
                if (/^.golive-route-probe-.*.exe$/i.test(name) && file !== current) windows.removeRouteProbe(file);
            }
            const target = windows.routeProbeExecutablePath(this.dataDir);
            windows.copyRouteProbe(source, target);
            return target;
        } catch (error) {
            this.options.log("warn", "helper de diagnóstico não foi incluído em AllowedApps", { erro: errorMessage(error) });
            return undefined;
        }
    }

    private removeProbe(): void {
        if (this.probePath) windows.removeRouteProbe(this.probePath);
        const owner = this.readOwner();
        if (owner?.probePath) windows.removeRouteProbe(owner.probePath);
        this.probePath = undefined;
    }

    private startDiagnostics(stage: string): void {
        if (this.diagnosticsBusy || (stage === "watchdog" && Date.now() - this.lastDiagnosticsAt < DIAGNOSTICS_MS)) return;
        this.diagnosticsBusy = true;
        this.lastDiagnosticsAt = Date.now();
        const network = windows.diagnoseWindowsNetwork(this.options.log).then(result => {
            this.setDiagnostic("network", result.ok, `${stage}: ${result.detail}`);
        }).catch(error => this.setDiagnostic("network", false, error));

        const owner = this.readOwner();
        const probePath = owner?.probePath;
        const route = !probePath || !fs.existsSync(probePath) ? Promise.resolve() : windows.runRouteProbe(probePath).then(result => {
            this.setDiagnostic("route", Boolean(result?.success), safeDiagnosticDetail(JSON.stringify(result || { error: "resposta vazia" }), 500));
            this.options.log(result?.success ? "info" : "warn", "probe de rota do Discord concluído", { stage, result: safeDiagnosticDetail(JSON.stringify(result || {}), 2000), mode: "log-only" });
        }).catch(error => {
            this.setDiagnostic("route", false, error);
            this.options.log("warn", "probe de rota do Discord falhou", { stage, erro: errorMessage(error), mode: "log-only" });
        });
        void Promise.allSettled([network, route]).finally(() => { this.diagnosticsBusy = false; });
    }

    private startWatchdog(): void {
        if (this.watchdog || !isWindows()) return;
        this.watchdog = setInterval(async () => {
            if (this.state !== "active" || this.watchdogBusy) return;
            this.watchdogBusy = true;
            const generation = this.generation;
            const watchdog = this.watchdog;
            const isCurrent = () => this.state === "active" && generation === this.generation && watchdog === this.watchdog;
            try {
                const owner = this.readOwner();
                if (owner && owner.pid !== process.pid && !processAlive(owner.pid)) {
                    void this.serial(() => this.stopInternal(false, false)).then(result => {
                        this.options.log(result.success ? "info" : "warn", "watchdog encerrou a sessão WireSock após a morte do Discord dono", { pid: owner.pid, sucesso: result.success, erro: result.error });
                    }).catch(error => {
                        this.options.log("error", "watchdog não conseguiu derrubar WireSock do PID morto", { erro: errorMessage(error) });
                    });
                    return;
                }
                if (this.discordPid !== null && this.discordPid !== process.pid && !processAlive(this.discordPid)) {
                    const discordPid = this.discordPid;
                    void this.serial(() => this.stopInternal(false, false)).then(result => {
                        this.options.log(result.success ? "info" : "warn", "watchdog encerrou a sessão WireSock após a morte do Discord", { pid: discordPid, sucesso: result.success, erro: result.error });
                    }).catch(error => {
                        this.options.log("error", "watchdog não conseguiu derrubar WireSock do Discord PID morto", { erro: errorMessage(error) });
                    });
                    return;
                }
                let inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
                if (!isCurrent()) return;
                // Uma leitura vazia pode ser transitória. Erros de consulta abortam
                // a confirmação e mantêm o estado até o próximo ciclo do watchdog.
                for (let attempt = 0; !inspection.active && attempt < 5; attempt++) {
                    await new Promise<void>(resolve => setTimeout(resolve, 1_000));
                    if (!isCurrent()) return;
                    inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
                    if (!isCurrent()) return;
                }
                if (!inspection.active) {
                    this.state = "recovery_required";
                    this.setDiagnostic("wireguard", false, "serviço WireSock próprio desapareceu");
                    this.options.log("warn", "watchdog detectou que o WireSock próprio parou; agendando recuperação automática");
                    this.stopWatchdog();
                    this.scheduleRecovery(0);
                    return;
                }
                if (!inspection.owned) {
                    this.blockExternal(inspection.reason || "ownership do WireSock mudou");
                    return;
                }
                this.startDiagnostics("watchdog");
                this.checkRouteHealth();
            } catch (error) {
                this.options.log("warn", "falha na consulta assíncrona do watchdog", { erro: errorMessage(error) });
            } finally {
                this.watchdogBusy = false;
            }
        }, WATCHDOG_MS);
        this.watchdog.unref?.();
    }

    private stopWatchdog(): void {
        if (this.watchdog) clearInterval(this.watchdog);
        this.watchdog = null;
        if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
        this.recoveryEpoch++;
    }

    private scheduleRecovery(attempt: number): void {
        if (this.recoveryTimer || !this.options.isEnabled() || this.restarting) return;
        const epoch = this.recoveryEpoch;
        const delay = Math.min(5_000 * 2 ** Math.min(attempt, 6), 5 * 60_000);
        this.state = "recovery_required";
        this.options.log("info", "recuperação automática agendada", { tentativa: attempt + 1, atrasoMs: delay });
        this.recoveryTimer = setTimeout(() => {
            // A fila impede recuperação simultânea com logout, otimização ou ativação.
            void this.serial(async () => {
                if (epoch !== this.recoveryEpoch) return;
                this.recoveryTimer = null;
                if (!this.options.isEnabled() || this.restarting || this.state !== "recovery_required") return;
                try {
                    const owner = this.readOwner();
                    if (owner && owner.pid !== process.pid && processAlive(owner.pid)) {
                        this.blockExternal("Outra instância do LefferzinBypass já controla esta sessão WireSock.");
                        return;
                    }
                    const inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
                    if ((inspection.active && !inspection.owned) || inspection.foreignRegisteredServices.length > 0) {
                        this.blockExternal(inspection.reason || "WireSock externo encontrado durante a recuperação.");
                        return;
                    }
                    if (inspection.active && inspection.owned) {
                        this.generation = Math.max(this.generation, owner?.generation ?? 0);
                        this.adoptOwnership(owner, inspection);
                        this.state = "active";
                        this.discordPid = process.pid;
                        this.externalReason = null;
                        this.startWatchdog();
                        this.startDiagnostics("recovery-adoption");
                        this.verifyAdoptedRoute("recovery-adoption");
                        this.options.log("info", "WireSock reiniciado pelo Windows; sessão recuperada automaticamente");
                        return;
                    }
                    // Limpa apenas a sessão própria, preservando conta e perfil Proton.
                    const stopped = await this.stopInternal(false);
                    const result = stopped.success ? await this.startWithFailover(false) : stopped;
                    this.options.log(result.success ? "info" : "warn", "recuperação automática concluída", {
                        tentativa: attempt + 1, sucesso: result.success, erro: result.error,
                    });
                    if (result.success || result.state === "blocked_external") return;
                    if (routeTestFailed(result.error)) {
                        this.options.log("warn", "recuperação automática encerrada: a rota não passa tráfego");
                        return;
                    }
                    if (needsAdminConsent(result.error)) {
                        this.state = "recovery_required";
                        this.options.log("error", "recuperação automática pausada: o Windows exige autorização de administrador");
                        return;
                    }
                } catch (error) {
                    this.options.log("warn", "recuperação automática falhou", { erro: errorMessage(error) });
                }
                this.scheduleRecovery(attempt + 1);
            }).catch(error => this.options.log("error", "falha na fila de recuperação automática", { erro: errorMessage(error) }));
        }, delay);
        this.recoveryTimer.unref?.();
    }

    private requestRelaunch(): boolean {
        const owner = this.readOwner();
        if (owner) {
            owner.pid = process.pid;
            owner.restarting = true;
            this.writeOwner(owner);
        }
        this.restarting = true;
        try {
            app.relaunch();
            app.exit(0);
            return true;
        } catch (error) {
            this.restarting = false;
            if (owner) {
                owner.restarting = false;
                this.writeOwner(owner);
            }
            this.options.log("error", "não consegui solicitar reinício do Discord", { erro: errorMessage(error) });
            return false;
        }
    }

    private async acquireOwnership(): Promise<VpnOwnerRecord> {
        const inspection = await windows.inspectWireSockAsync(this.serviceConfigPath);
        fs.mkdirSync(this.dataDir, { recursive: true });
        const existing = this.readOwner();
        if (inspection.active && !inspection.owned) throw new Error(inspection.reason || "WireSock externo está ativo.");
        if (existing?.pid === process.pid) {
            this.probePath = existing.probePath;
            return existing;
        }
        if (existing && existing.pid !== process.pid) {
            if (existing.restarting && inspection.active && inspection.owned) {
                this.generation = Math.max(this.generation, existing.generation);
                this.probePath = existing.probePath;
                return { ...existing, pid: process.pid, restarting: false };
            }
            if (processAlive(existing.pid)) throw new Error("Outra instância do GoLiveBypass já controla a VPN.");
            if (inspection.active && inspection.owned) {
                this.generation = Math.max(this.generation, existing.generation);
                this.probePath = existing.probePath;
                return { ...existing, pid: process.pid, restarting: false };
            }
            this.releaseOwnership(existing);
        }
        const owner: VpnOwnerRecord = {
            kind: VPN_OWNER_KIND,
            pid: process.pid,
            generation: this.generation,
            profilePath: this.profilePath,
            configPath: this.serviceConfigPath,
            createdAt: Date.now(),
        };
        try {
            try {
                this.createOwner(owner);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST" || inspection.active || !this.backUpInvalidOwner()) throw error;
                this.createOwner(owner);
            }
        } catch (error) {
            const current = this.readOwner();
            if (current && processAlive(current.pid)) throw new Error("Outra instância do GoLiveBypass já controla a VPN.");
            throw new Error(`Não foi possível reservar ownership da VPN: ${errorMessage(error)}`);
        }
        this.probePath = undefined;
        return owner;
    }

    private createOwner(owner: VpnOwnerRecord): void {
        const temporary = `${this.ownerPath}.${randomUUID()}.tmp`;
        try {
            fs.writeFileSync(temporary, JSON.stringify(owner), { encoding: "utf8", flag: "wx" });
            // Publica o JSON completo sem sobrescrever o lock de outra instância.
            fs.linkSync(temporary, this.ownerPath);
        } finally {
            try { fs.rmSync(temporary, { force: true }); } catch {}
        }
    }

    private backUpInvalidOwner(): boolean {
        let snapshot: fs.Stats;
        let contents: Buffer;
        try {
            snapshot = fs.lstatSync(this.ownerPath);
            if (!snapshot.isFile() || Date.now() - snapshot.mtimeMs < OWNER_LOCK_GRACE_MS) return false;
            contents = fs.readFileSync(this.ownerPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
            throw error;
        }
        const raw = contents.toString("utf8");
        if (this.parseOwner(raw)) return true; // Outra instância publicou um registro completo.
        // Mesmo em um JSON truncado, preserve o lock se houver um PID ativo.
        const pid = Number(/"pid"\s*:\s*(\d+)(?![\d.])/.exec(raw)?.[1]);
        if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
            try {
                process.kill(pid, 0);
                return false;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
            }
        }

        const digest = createHash("sha256").update(contents).digest("hex");
        const identity = createHash("sha256")
            .update(JSON.stringify([snapshot.dev, snapshot.ino, snapshot.birthtimeMs, snapshot.mtimeMs, digest]))
            .digest("hex").slice(0, 24);
        const backup = `${this.ownerPath}.invalid-${identity}.bak`;
        // File.Move sem sobrescrita impede que dois processos recuperando o
        // mesmo arquivo movam também o lock novo publicado pelo vencedor.
        const script = `
            $ErrorActionPreference = 'Stop'
            $source = $env:YANI_OWNER_LOCK_SOURCE
            $backup = $env:YANI_OWNER_LOCK_BACKUP
            try {
                if (![IO.File]::Exists($source) -or [IO.File]::Exists($backup)) { exit 3 }
                $file = [IO.FileInfo]::new($source)
                if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                    ([DateTimeOffset]$file.LastWriteTimeUtc).ToUnixTimeMilliseconds() -ne [long]$env:YANI_OWNER_LOCK_MTIME) { exit 3 }
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $digest = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($source))).Replace('-', '') }
                finally { $sha.Dispose() }
                if ($digest -ne $env:YANI_OWNER_LOCK_DIGEST) { exit 3 }
                [IO.File]::Move($source, $backup)
            } catch {
                if ([IO.File]::Exists($backup) -or ![IO.File]::Exists($source)) { exit 3 }
                throw
            }
        `;
        try {
            execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
                windowsHide: true,
                timeout: 5_000,
                stdio: "ignore",
                env: {
                    ...process.env,
                    YANI_OWNER_LOCK_SOURCE: this.ownerPath,
                    YANI_OWNER_LOCK_BACKUP: backup,
                    YANI_OWNER_LOCK_MTIME: String(Math.floor(snapshot.mtimeMs)),
                    YANI_OWNER_LOCK_DIGEST: digest,
                },
            });
        } catch (error) {
            const { status, code } = error as { status?: number; code?: string };
            if (status === 3) return true;
            throw new Error(`Não foi possível preservar o lock inválido da VPN (${code ?? status ?? "falha do PowerShell"}).`);
        }
        this.options.log("warn", "lock inválido da VPN preservado em backup; tentando ativar novamente");
        return true;
    }

    private adoptOwnership(previous: VpnOwnerRecord | null, inspection: windows.WireSockInspection): void {
        const source: VpnOwnerRecord = previous ?? {
            kind: VPN_OWNER_KIND,
            pid: process.pid,
            generation: this.generation,
            profilePath: this.profilePath,
            configPath: this.serviceConfigPath,
            createdAt: Date.now(),
        } satisfies VpnOwnerRecord;
        this.probePath = source.probePath;
        this.writeOwner({ ...source, pid: process.pid, configPath: this.serviceConfigPath, profilePath: this.profilePath, restarting: false });
        this.options.log("info", "ownership do WireSock confirmado", { services: inspection.services, pids: inspection.processIds });
    }

    private readOwner(): VpnOwnerRecord | null {
        try { return this.parseOwner(fs.readFileSync(this.ownerPath, "utf8")); }
        catch { return null; }
    }

    private parseOwner(raw: string): VpnOwnerRecord | null {
        try {
            const value = JSON.parse(raw) as Partial<VpnOwnerRecord>;
            const pid = value.pid;
            const generation = value.generation;
            const profilePath = value.profilePath;
            const configPath = value.configPath;
            const createdAt = value.createdAt;
            if (value.kind !== VPN_OWNER_KIND || typeof pid !== "number" || !Number.isInteger(pid) || typeof generation !== "number" || !Number.isInteger(generation)) return null;
            if (typeof profilePath !== "string" || typeof configPath !== "string" || typeof createdAt !== "number") return null;
            if (path.resolve(profilePath) !== this.profilePath || path.resolve(configPath) !== this.serviceConfigPath) return null;
            return {
                kind: VPN_OWNER_KIND,
                pid,
                generation,
                profilePath: this.profilePath,
                configPath: this.serviceConfigPath,
                probePath: typeof value.probePath === "string" ? value.probePath : undefined,
                restarting: value.restarting === true,
                createdAt,
            };
        } catch { return null; }
    }

    private writeOwner(owner: VpnOwnerRecord): void {
        fs.mkdirSync(this.dataDir, { recursive: true });
        const temporary = `${this.ownerPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(owner), "utf8");
        fs.renameSync(temporary, this.ownerPath);
    }

    private releaseOwnership(owner: VpnOwnerRecord): void {
        const current = this.readOwner();
        if (!current || current.pid !== owner.pid || current.createdAt !== owner.createdAt || current.generation !== owner.generation) return;
        try { fs.rmSync(this.ownerPath, { force: true }); } catch (error) { this.options.log("warn", "não consegui remover lock da VPN", { erro: errorMessage(error) }); }
    }

    private writeProfileAtomically(raw: string): void {
        fs.mkdirSync(this.dataDir, { recursive: true });
        const temporary = `${this.profilePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temporary, raw, "utf8");
        fs.renameSync(temporary, this.profilePath);
    }

    private async migrateGuiState(): Promise<void> {
        fs.mkdirSync(this.dataDir, { recursive: true });
        const markerPath = path.join(this.dataDir, MIGRATION_FILE);
        if (fs.existsSync(markerPath)) return;
        const copies = [PROFILE_FILE, "proton-session.json"];
        for (const file of copies) {
            const source = path.join(this.options.guiDataDir, file);
            const target = path.join(this.dataDir, file);
            if (fs.existsSync(source) && !fs.existsSync(target)) {
                try { fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL); this.options.log("info", "estado compatível da GUI importado", { arquivo: file }); }
                catch (error) { this.options.log("warn", "não consegui importar estado da GUI", { arquivo: file, erro: errorMessage(error) }); }
            }
        }
        const temporary = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ schema: VPN_SCHEMA_VERSION, completedAt: Date.now(), source: "gui-compatible-profile-only" }), "utf8");
        fs.renameSync(temporary, markerPath);
    }
}

export function defaultPluginVpnDataDir(): string {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || osFallbackHome();
    return path.join(base, "GoLiveBypass", "plugin-vpn");
}

function osFallbackHome(): string {
    return process.env.USERPROFILE || process.env.HOME || ".";
}
