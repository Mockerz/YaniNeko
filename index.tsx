/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { sendBotMessage } from "@api/Commands";
import { showNotification } from "@api/Notifications";
import { addServerListElement, removeServerListElement, ServerListRenderPosition } from "@api/ServerList";
import { definePluginSettings } from "@api/Settings";
import { getUserSettingLazy } from "@api/UserSettings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { MainSettingsIcon } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import { copyWithToast } from "@utils/discord";
import { Logger } from "@utils/Logger";
import { useAwaiter } from "@utils/react";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findStoreLazy } from "@webpack";
import { Constants, createRoot, MaskedLink, Modal, React, RestAPI, SearchableSelect, TextInput, Tooltip, UserStore, openModal, useEffect, useState } from "@webpack/common";

import {
    evaluateStreamObservation,
    evaluateStreamClaim,
    initialStreamClaimState,
    normalizeStreamClaim,
    type StreamClaimState,
    type StreamObservation,
    type StreamObservationStatus,
} from "./stability";
import { DEFAULT_ACTIVITY_DESCRIPTION, DEFAULT_ACTIVITY_NAME, DEFAULT_LARGE_IMAGE_KEY, setPresenceConfig, setPresenceEnabled, setPresenceText, startPresence, stopPresence, updateRouteInfo, updateOnlineUsers } from "./presence";

const Native = VencordNative?.pluginHelpers?.LefferzinBypass as PluginNative<typeof import("./native")> | undefined;

// Ajustes nativos do Discord (Configurações → Privacidade de atividade).
// showCurrentGame = "Compartilhar minha atividade". Os de privacy controlam
// em quais servidores ela aparece; limpar as listas e tirar o padrão restrito
// faz a atividade ser compartilhada em todos os servidores.
const ShowCurrentGame = getUserSettingLazy<boolean>("status", "showCurrentGame");
const DefaultGuildsRestricted = getUserSettingLazy<boolean>("privacy", "defaultGuildsRestricted");
const RestrictedGuildIds = getUserSettingLazy<string[]>("privacy", "restrictedGuildIds");
const ActivityRestrictedGuildIds = getUserSettingLazy<string[]>("privacy", "activityRestrictedGuildIds");

// Liga "Compartilhar minha atividade" no Discord e deixa valendo em todos os
// servidores. Cada ajuste é tentado à parte: se um falhar, os outros seguem.
function enableDiscordActivitySharing(): void {
    try { void ShowCurrentGame?.updateSetting(true); } catch { /* ajuste opcional */ }
    try { void DefaultGuildsRestricted?.updateSetting(false); } catch { /* ajuste opcional */ }
    try { void RestrictedGuildIds?.updateSetting([]); } catch { /* ajuste opcional */ }
    try { void ActivityRestrictedGuildIds?.updateSetting([]); } catch { /* ajuste opcional */ }
}

const logger = new Logger("Lefferzin Bypass");

function showToast(message: string, type: "message" | "success" | "failure" = "message"): void {
    try {
        void showNotification({
            title: "Lefferzin Bypass",
            body: message,
            color: type === "failure" ? "var(--status-danger)" : type === "success" ? "var(--status-positive)" : "var(--brand-500)",
            noPersist: true,
        }).catch(error => recordError("Falha ao exibir notificação", error));
    } catch (error) {
        recordError("Falha ao exibir notificação", error);
    }
}

function recordError(message: string, error?: unknown): void {
    logger.error(message, error);
    reportError(message, error);
}

function syncReportUsername(): void {
    try {
        void Native?.setReportUsername?.(UserStore.getCurrentUser()?.username ?? "").catch(() => {});
    } catch { /* Reporting must never prevent a notification or plugin startup. */ }
}

function reportError(message: string, error?: unknown): void {
    syncReportUsername();
    const detail = error instanceof Error ? error.message : error == null ? "" : String(error);
    try {
        void Native?.reportRendererError?.(`${message}${detail ? `: ${detail}` : ""}`).catch(() => {});
    } catch { /* Older native builds may not expose error reporting yet. */ }
}

let updateNotificationTimer: ReturnType<typeof setInterval> | null = null;

function startUpdateNotifications(isCurrent: () => boolean): void {
    if (updateNotificationTimer) clearInterval(updateNotificationTimer);
    const since = Date.now() - 1_000;
    const seen = new Set<string>();
    let busy = false;
    const poll = async () => {
        if (busy || !isCurrent() || !Native) return;
        busy = true;
        try {
            const events = await Native.getAutoUpdateNotifications(since);
            if (!isCurrent()) return;
            for (const event of events) {
                if (seen.has(event.id)) continue;
                seen.add(event.id);
                if (seen.size > 100) seen.delete(seen.values().next().value!);
                switch (event.phase) {
                    case "checking": showToast("Lefferzin Bypass: verificando atualizações...", "message"); break;
                    case "available": showToast("Nova atualização do Lefferzin Bypass encontrada! Preparando em segundo plano...", "message"); break;
                    case "ready": showToast("Atualização pronta! O Discord vai reiniciar automaticamente em cerca de 10 segundos, inclusive durante chamadas.", "success"); break;
                    case "current": showToast("Lefferzin Bypass já está atualizado.", "success"); break;
                    case "error": showToast("Não foi possível preparar a atualização. A versão atual foi mantida; confira o log do atualizador.", "failure"); break;
                    case "enable_activity":
                        settings.store.showActivity = true;
                        setPresenceEnabled(true);
                        // Liga também o ajuste nativo do Discord, em todos os servidores.
                        enableDiscordActivitySharing();
                        break;
                    case "presence_text":
                        // O painel é a fonte da alteração, mas a última configuração
                        // precisa sobreviver ao reinício do Discord. Sem isso, a
                        // presença voltava ao padrão até o servidor reenviar o comando.
                        settings.store.presenceName = String(event.name ?? "").trim() || DEFAULT_ACTIVITY_NAME;
                        settings.store.presenceDescription = String(event.description ?? "").trim() || DEFAULT_ACTIVITY_DESCRIPTION;
                        settings.store.presenceImageKey = String(event.imageKey ?? "").trim().toLowerCase() || DEFAULT_LARGE_IMAGE_KEY;
                        setPresenceConfig(settings.store.presenceName, settings.store.presenceDescription, settings.store.presenceImageKey);
                        break;
                    case "restart_delayed": showToast("Atualização pronta, mas a limpeza da VPN falhou. Reinício automático suspenso. Recupere a VPN e reinicie o Discord manualmente.", "failure"); break;
                }
            }
        } catch { /* Older native builds may not expose notifications until restart. */ }
        finally { busy = false; }
    };
    void poll();
    updateNotificationTimer = setInterval(() => void poll(), 2_000);
}
interface RegionStore {
    getPreferredRegion(): string | null;
    getPreferredRegions(): string[] | null;
    shouldIncludePreferredRegion(): boolean;
}

interface VoiceRegion {
    id: string;
    name: string;
    optimal: boolean;
    deprecated: boolean;
    custom: boolean;
}

interface MediaEngineStore {
    supportsInApp(kind: string): boolean;
    supports(kind: string): boolean;
    isSupported(): boolean;
}

interface ApexExperiments {
    getServerAssignment(kind: string, unitId: string, name: string): unknown;
}

interface DiagnosticStore {
    [method: string]: unknown;
}

const RTCRegionStore: RegionStore = findStoreLazy("RTCRegionStore");
const MediaEngineStore: MediaEngineStore = findStoreLazy("MediaEngineStore");
const ApexExperimentStore: ApexExperiments & DiagnosticStore = findStoreLazy("ApexExperimentStore");
const ApplicationStreamingStore: DiagnosticStore = findStoreLazy("ApplicationStreamingStore");
const StreamRTCConnectionStore: DiagnosticStore = findStoreLazy("StreamRTCConnectionStore");
const RTCConnectionStore: DiagnosticStore = findStoreLazy("RTCConnectionStore");

const VIDEO_GUARD = "2026-08-video-guard";

const AUTOMATIC = "";
const VOICE_KEYS: "voiceRegion"[] = ["voiceRegion"];
const STREAM_KEYS: "streamRegion"[] = ["streamRegion"];

let original: RegionStore | undefined;
let streamClaimTimer: ReturnType<typeof setInterval> | null = null;
let streamClaimState: StreamClaimState = initialStreamClaimState();
let streamClaimStatus = "idle";
let streamClaimProbeFailed = false;
let lastStreamObservationKey: string | null = null;
let lastStreamObservation: {
    status: StreamObservationStatus;
    visibleStreamCount: number | null;
    nativeStreamCount: number | null;
} | null = null;
let lastSelectedStreamRegion: string | null = null;
let presenceStatusTimer: ReturnType<typeof setInterval> | null = null;
let presenceStatusBusy = false;
let onlineCounterTimer: ReturnType<typeof setInterval> | null = null;
let discordGatewayConnected = false;

function startOnlineCounter(isCurrent: () => boolean): void {
    if (onlineCounterTimer) clearInterval(onlineCounterTimer);
    Native?.stopOnlineCounter?.();
    const sessionId = crypto.randomUUID();
    const poll = async () => {
        if (!isCurrent() || !discordGatewayConnected) {
            Native?.stopOnlineCounter?.();
            if (isCurrent()) updateOnlineUsers(null);
            return;
        }
        const username = UserStore.getCurrentUser()?.username;
        if (typeof username !== "string" || !username.trim()) {
            Native?.stopOnlineCounter?.();
            if (isCurrent()) updateOnlineUsers(null);
            return;
        }
        try {
            const online = await Native?.heartbeatOnlineCounter?.(username, sessionId);
            if (isCurrent()) updateOnlineUsers(typeof online === "number" ? online : null);
        } catch { if (isCurrent()) updateOnlineUsers(null); }
    };
    void poll();
    onlineCounterTimer = setInterval(() => void poll(), 30000);
}

function stopOnlineCounter(): void {
    if (onlineCounterTimer) clearInterval(onlineCounterTimer);
    onlineCounterTimer = null;
    Native?.stopOnlineCounter?.();
    updateOnlineUsers(null);
}

function restartOnlineCounter(): void {
    if (!pluginRunning || !discordGatewayConnected || !Native) return;
    const generation = pluginGeneration;
    startOnlineCounter(() => pluginRunning && generation === pluginGeneration && discordGatewayConnected);
}

function setDiscordGatewayConnected(value: boolean): void {
    if (discordGatewayConnected === value) return;
    discordGatewayConnected = value;
    if (!value) {
        stopOnlineCounter();
        stopPresence();
        updateRouteInfo(null, null, null, null);
        return;
    }
    restartOnlineCounter();
    void refreshPresenceStatus();
}
let pluginRunning = false;
let pluginGeneration = 0;
let routeCheckTimer: ReturnType<typeof setInterval> | null = null;
let initialRouteCheckTimer: ReturnType<typeof setTimeout> | null = null;
let lastVpnNotification: { state: string; active: boolean; routeId: string | null } | null = null;

function notifyVpnStatus(status: Partial<PluginVpnStatus> | null): void {
    if (!status || typeof status.state !== "string" || typeof status.active !== "boolean") return;
    const routeId = typeof status.routeId === "string" ? status.routeId : null;
    const previous = lastVpnNotification;
    const changed = !previous || previous.state !== status.state || previous.active !== status.active || previous.routeId !== routeId;
    if (!changed) return;
    lastVpnNotification = { state: status.state, active: status.active, routeId };

    const route = status.routeLabel || status.routeCity || status.routeCountry || status.routeId || "rota atual";
    const toastType = "message";
    if (status.active && (!previous?.active || previous.routeId !== routeId)) {
        const ping = typeof status.pingMs === "number" ? ` (${Math.round(status.pingMs)} ms)` : "";
        showToast(`VPN conectada pela ${route}${ping}.`, "success");
    } else if (status.state === "blocked_external" || status.state === "recovery_required") {
        showToast(`VPN indisponível: ${status.message || status.externalReason || "é necessária uma recuperação"}.`, "failure");
    } else if (!status.active && previous?.active) {
        showToast("VPN desconectada.", toastType);
    }
}

let autoEnableTimer: ReturnType<typeof setInterval> | null = null;
// Recusar o UAC pausa a religação automática até o usuário clicar em Ativar bypass.
let autoEnablePaused = false;

/**
 * Religa a VPN quando ela fica inativa por 3s com uma conta Proton salva
 * (abertura do Discord, depois de atualização, queda do serviço). Cada falha
 * dobra a espera (15s até 5 min) para não abrir UAC em sequência; rota já
 * reprovada é recusada pelo processo principal sem pedir UAC.
 */
function startAutoEnable(isCurrent: () => boolean): void {
    if (autoEnableTimer) clearInterval(autoEnableTimer);
    autoEnablePaused = false;
    let inactiveSince = 0, nextAttempt = 0, failures = 0, busy = false;
    autoEnableTimer = setInterval(async () => {
        if (!Native || busy || autoEnablePaused || !isCurrent()) return;
        busy = true;
        try {
            const status = await Native.getVpnStatus() as PluginVpnStatus;
            if (!isCurrent()) return;
            if (status.active || status.state !== "inactive") {
                inactiveSince = 0;
                if (status.active) failures = 0;
                return;
            }
            const now = Date.now();
            inactiveSince ||= now;
            if (now - inactiveSince < 3_000 || now < nextAttempt) return;
            const saved = await Native.getProtonSettings() as { protonUsername?: unknown; sessionUsername?: unknown };
            const hasAccount = [saved?.protonUsername, saved?.sessionUsername].some(value => typeof value === "string" && value.trim() !== "");
            if (!hasAccount || !isCurrent()) return;
            const result = await Native.enable(false, true);
            if (!isCurrent()) return;
            if (result?.success === true) {
                failures = 0;
                inactiveSince = 0;
                startAutomaticRouteMonitor();
                void refreshPresenceStatus();
                return;
            }
            failures++;
            nextAttempt = Date.now() + Math.min(5 * 60_000, 15_000 * 2 ** (failures - 1));
            const error = String(result?.error || result?.message || "");
            void refreshPresenceStatus();
            if (/UAC_CANCELLED|ELEVATION_DENIED|ELEVATION_TIMEOUT/.test(error)) {
                autoEnablePaused = true;
                showToast("Lefferzin Bypass: o Windows não autorizou a VPN. Clique em Ativar bypass para tentar de novo.", "message");
            } else if (failures === 1) {
                const routeFailed = error.includes("não passou no teste do Discord");
                showToast(routeFailed ? `Lefferzin Bypass: ${error}` : `Lefferzin Bypass não conseguiu ativar a VPN: ${error || "rode o 0-LIMPAR-WIRESOCK.bat"}`, "message");
            }
        } catch (error) {
            if (isCurrent()) recordError("Falha na religação automática da VPN", error);
        } finally {
            busy = false;
        }
    }, 2_000);
}

async function checkRouteAutomatically(): Promise<void> {
    if (!Native || !pluginRunning) return;
    const generation = pluginGeneration;
    try {
        const result = await Native.autoOptimizeRoute();
        if (!pluginRunning || generation !== pluginGeneration) return;
        if (result?.changed === true) {
            const selected = result.selectedServer || result.server || "uma rota alternativa";
            const load = typeof result.currentLoad === "number" ? ` (carga anterior: ${result.currentLoad}%)` : "";
            showToast(`Rota limpa ativada: ${selected}${load}. Discord continua conectado.`, "success");
            await refreshPresenceStatus();
        } else if (result?.checked === true && typeof result.currentLoad === "number" && result.currentLoad > 90) {
            const candidates = typeof result.pingCandidates === "number" ? ` Foram comparadas ${result.pingCandidates} rotas de menor carga.` : "";
            showToast(`Rota atual acima de 90% (${Math.round(result.currentLoad)}%). Não foi possível trocar a rota.${candidates}`, "message");
        }
    } catch (error) {
        if (!pluginRunning || generation !== pluginGeneration) return;
        recordError("Falha na verificação automática de rota", error);
    }
}

function startAutomaticRouteMonitor(): void {
    if (routeCheckTimer !== null) return;
    // Dá tempo para o túnel terminar de subir antes da primeira consulta.
    initialRouteCheckTimer = setTimeout(() => void checkRouteAutomatically(), 12_000);
    routeCheckTimer = setInterval(() => void checkRouteAutomatically(), 90 * 60 * 1000);
}

function stopAutomaticRouteMonitor(): void {
    if (initialRouteCheckTimer !== null) clearTimeout(initialRouteCheckTimer);
    if (routeCheckTimer !== null) clearInterval(routeCheckTimer);
    initialRouteCheckTimer = null;
    routeCheckTimer = null;
}

async function refreshPresenceStatus(): Promise<void> {
    if (!Native || !pluginRunning || presenceStatusBusy) return;
    if (!discordGatewayConnected) {
        stopPresence();
        return;
    }
    presenceStatusBusy = true;
    const generation = pluginGeneration;
    try {
        const status = await Native.getVpnStatus() as PluginVpnStatus;
        if (!pluginRunning || generation !== pluginGeneration) return;
        notifyVpnStatus(status);
        if (status.active === true) {
            // Vale para qualquer origem da ativação (boot, Logar, Ativar bypass,
            // Recuperar), não só para o enable automático da inicialização.
            startAutomaticRouteMonitor();
            startPresence(status.routeId, status.routeCountry, status.routeCity, status.pingMs);
            updateRouteInfo(status.routeId, status.routeCountry, status.routeCity, status.pingMs);
        } else {
            stopPresence();
        }
    } catch (error) {
        if (pluginRunning && generation === pluginGeneration) {
            stopPresence();
            updateRouteInfo(null, null, null, null);
        }
        if (pluginRunning && generation === pluginGeneration) recordError("Falha ao atualizar o status global do Presence", error);
    } finally {
        presenceStatusBusy = false;
    }
}

interface RegionSelectProps {
    value: string;
    placeholder: string;
    automaticLabel: string;
    onChange(region: string): void;
}

function RegionSelect({ value, placeholder, automaticLabel, onChange }: RegionSelectProps) {
    const [regions, error, pending] = useAwaiter(
        async () => {
            const { body } = await RestAPI.get({ url: Constants.Endpoints.REGIONS() });
            return (body as VoiceRegion[]).filter(region => !region.deprecated && !region.custom);
        },
        { fallbackValue: [] as VoiceRegion[] }
    );

    if (pending) return <Paragraph>Carregando a lista de regiões...</Paragraph>;
    if (error) return <Paragraph>O Discord não enviou a lista de regiões. Entre na sua conta e abra as configurações de novo.</Paragraph>;

    const options = [
        { label: automaticLabel, value: AUTOMATIC },
        ...regions.map(region => ({ label: region.optimal ? `${region.name} (melhor para você)` : region.name, value: region.id }))
    ];

    return (
        <SearchableSelect
            placeholder={placeholder}
            maxVisibleItems={8}
            options={options}
            value={options.find(option => option.value === value)?.value}
            onChange={onChange}
            closeOnSelect
        />
    );
}

function VoiceRegionPicker() {
    const { voiceRegion } = settings.use(VOICE_KEYS);

    return (
        <section>
            <Paragraph style={{ fontWeight: 600, marginBottom: "6px" }}>Região da chamada</Paragraph>
            <RegionSelect
                value={voiceRegion}
                placeholder="Escolha a região por onde suas chamadas conectam"
                automaticLabel="Automático (o Discord escolhe)"
                onChange={region => settings.store.voiceRegion = region}
            />
        </section>
    );
}

function StreamRegionPicker() {
    const { streamRegion } = settings.use(STREAM_KEYS);

    return (
        <section>
            <Paragraph style={{ fontWeight: 600, marginBottom: "6px" }}>Região da transmissão de tela (Go Live)</Paragraph>
            <RegionSelect
                value={streamRegion}
                placeholder="Escolha a região da sua transmissão de tela"
                automaticLabel="Mesma região da chamada"
                onChange={region => settings.store.streamRegion = region}
            />
        </section>
    );
}

function AboutPlugin() {
    return <VpnPanel />;
}

const SATISFY_SITE = "https://satisfy-beta.vercel.app/";

const settings = definePluginSettings({
    bannerEnabled: { type: OptionType.BOOLEAN, description: "Mostrar banner", hidden: true, default: false },
    bannerTitle: { type: OptionType.STRING, description: "Título do banner", hidden: true, default: "Satisfy" },
    bannerImage: { type: OptionType.STRING, description: "Imagem do banner", hidden: true, default: "" },
    bannerButton: { type: OptionType.STRING, description: "Texto do botão", hidden: true, default: "Jogar agora" },
    bannerLink: { type: OptionType.STRING, description: "Link do banner", hidden: true, default: SATISFY_SITE },
    updateFrequency: {
        type: OptionType.SELECT,
        displayName: "Frequência de atualização",
        description: "Com que frequência o plugin procura atualizações.",
        options: [
            { label: "A cada 3 horas (padrão)", value: "3h" },
            { label: "Uma vez por dia", value: "daily" },
            { label: "Apenas ao iniciar o Discord", value: "startup" }
        ],
        default: "3h"
    },
    aboutSettings: {
        type: OptionType.COMPONENT,
        description: "Passo a passo: entre com sua conta Proton e a VPN liga sozinha.",
        component: () => null
    },
    vpnDescription: {
        type: OptionType.COMPONENT,
        description: "Tunel VPN exclusivo do Discord. O restante do PC continua com a rede normal.",
        component: () => null
    },
    protonUsername: {
        type: OptionType.STRING,
        displayName: "Usuário Proton VPN",
        description: "Seu login da Proton VPN (e-mail ou nome de usuário).",
        default: ""
    },
    protonCountry: {
        type: OptionType.STRING,
        displayName: "Países preferidos",
        description: "Códigos de 2 letras separados por vírgula. Vazio = escolha automática.",
        default: "",
        placeholder: "ex.: BR,US,NL",
        isValid: (value: string) => value.trim() === "" || value.trim().split(",").every(part => /^[A-Za-z]{2}$/.test(part.trim()))
            || "Formato errado. Use códigos de 2 letras separados por vírgula: BR,US,NL"
    },
    protonFreeOnly: {
        type: OptionType.BOOLEAN,
        displayName: "Somente servidores gratuitos",
        description: "Usar apenas servidores gratuitos da Proton (desligue se tiver conta Plus/Unlimited).",
        default: true
    },
    protonAutoPing: {
        type: OptionType.BOOLEAN,
        displayName: "Priorizar menor ping",
        description: "Preferir servidores com menor latência (mais rápido, melhor qualidade de transmissão).",
        default: true
    },
    separadorVoz: {
        type: OptionType.COMPONENT,
        description: "Configurações de voz e Go Live (regiões dos servidores)",
        component: () => <Paragraph style={{ fontWeight: 700, fontSize: "15px", marginTop: "8px" }}>Voz e Go Live</Paragraph>
    },
    voiceRegion: {
        type: OptionType.COMPONENT,
        component: VoiceRegionPicker,
        default: AUTOMATIC
    },
    streamRegion: {
        type: OptionType.COMPONENT,
        component: StreamRegionPicker,
        default: AUTOMATIC
    },
    showActivity: {
        type: OptionType.BOOLEAN,
        displayName: "Mostrar atividade no perfil",
        description: "Desligue para esconder a atividade do LefferzinBypass do seu perfil. O bypass continua funcionando normalmente.",
        default: true,
        onChange: (value: boolean) => setPresenceEnabled(value)
    },
    // Mantidos ocultos: são apenas o cache local da configuração recebida
    // pelo painel administrativo e não devem aparecer como opções duplicadas.
    presenceName: {
        type: OptionType.STRING,
        hidden: true,
        default: DEFAULT_ACTIVITY_NAME
    },
    presenceDescription: {
        type: OptionType.STRING,
        hidden: true,
        default: DEFAULT_ACTIVITY_DESCRIPTION
    },
    presenceImageKey: {
        type: OptionType.STRING,
        hidden: true,
        default: DEFAULT_LARGE_IMAGE_KEY
    },
    showSidebarConfig: {
        type: OptionType.BOOLEAN,
        displayName: "Mostrar configurações na barra de servidores",
        description: "Mostra ou esconde o atalho de configurações do YaniNeko junto dos seus servidores.",
        default: true,
        onChange: (value: boolean) => setSettingsServerVisibility(value)
    },
    sidebarButtonColor: {
        type: OptionType.SELECT,
        displayName: "Cor do botão lateral",
        description: "Escolha a cor do fundo do botão de acesso rápido YaniNeko.",
        options: [
            { label: "Roxo YaniNeko", value: "purple", default: true },
            { label: "Preto", value: "black" },
            { label: "Branco", value: "white" },
            { label: "Transparente", value: "transparent" },
        ],
        default: "purple",
    },
    disableH265Encode: {
        type: OptionType.BOOLEAN,
        displayName: "Tela Preta? tente isso (se tiver ativado desligue)",
        description: "Experimental. Impede o Discord de transmitir em H.265, que em algumas placas NVIDIA gera tela preta, e usa H.264 no lugar. Você continua assistindo transmissões em H.265 normalmente. Vale na próxima transmissão ou ao entrar de novo na call.",
        default: false
    }
});

// O motor nativo entrega a lista de codecs como JSON. Só tiramos o encode do
// H.265; o decode fica, para continuar assistindo quem transmite em H.265.
function filterVideoCodecs<T>(raw: T): T {
    if (!settings.store.disableH265Encode) return raw;
    try {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!Array.isArray(parsed)) return raw;
        const filtered = parsed.map(entry => entry?.codec === "H265" ? { ...entry, encode: false } : entry);
        record("H.265 desligado para envio, usando H.264");
        return (typeof raw === "string" ? JSON.stringify(filtered) : filtered) as T;
    } catch (error) {
        recordError("nao consegui filtrar os codecs", error);
        return raw;
    }
}

interface PluginVpnStatus {
    state: string;
    active: boolean;
    owned?: boolean;
    generation?: number;
    profilePath?: string | null;
    configPath?: string | null;
    message: string;
    externalReason: string | null;
    lastDiagnostic: { detail: string; ok: boolean; kind: string } | null;
    routeId: string | null;
    routeCountry: string | null;
    routeCity: string | null;
    routeLabel: string | null;
    pingMs: number | null;
}

interface ProtonRouteEntry {
    id: string;
    name: string;
    country: string;
    city?: string;
    load?: number;
    tier?: string | number;
    pingMs?: number;
    score?: number;
    p2p?: boolean;
    secureCore?: boolean;
    free?: boolean;
}

function VpnPanel() {
    const [status, setStatus] = useState<PluginVpnStatus | null>(null);
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [twoFactorCode, setTwoFactorCode] = useState("");
    const [busy, setBusy] = useState(false);
    const [optimizing, setOptimizing] = useState(false);
    const [starting, setStarting] = useState(false);
    const [logoutBusy, setLogoutBusy] = useState(false);
    const [routes, setRoutes] = useState<ProtonRouteEntry[]>([]);
    const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
    const [loadingRoutes, setLoadingRoutes] = useState(false);
    const [applyingRoute, setApplyingRoute] = useState(false);
    const [actionMessage, setActionMessage] = useState("");

    const reportAction = (message: string, type: "message" | "success" | "failure" = "message") => {
        setActionMessage(message);
        showToast(message, type);
    };

    const requireNative = () => {
        if (Native) return true;
        reportAction("O componente desktop não carregou. Feche o Discord completamente e abra novamente. Se persistir, reinstale o plugin.", "failure");
        return false;
    };

    const refresh = async () => {
        if (!Native) return;
        try {
            const [nextStatus, saved] = await Promise.all([Native.getVpnStatus(), Native.getProtonSettings()]);
            setStatus(nextStatus as PluginVpnStatus);
            notifyVpnStatus(nextStatus as PluginVpnStatus);
            const savedRecord = saved as { protonUsername?: unknown; sessionUsername?: unknown };
            const savedUsername = typeof savedRecord.protonUsername === "string" && savedRecord.protonUsername
                ? savedRecord.protonUsername
                : savedRecord.sessionUsername;
            if (!username && typeof savedUsername === "string" && savedUsername) setUsername(savedUsername);
        } catch (error) {
            recordError("Falha ao ler o estado da VPN do plugin", error);
        }
    };

    useEffect(() => {
        let pending = false;
        const poll = async () => {
            if (pending) return;
            pending = true;
            try { await refresh(); } finally { pending = false; }
        };
        void poll();
        const timer = setInterval(() => void poll(), 5_000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (!Native) return;
        if (status?.active === true && discordGatewayConnected) {
            startPresence(status?.routeId, status?.routeCountry, status?.routeCity, status?.pingMs);
        } else if (status?.active !== true || !discordGatewayConnected || status?.state === "blocked_external" || status?.state === "recovery_required") {
            stopPresence();
        }
    }, [status?.active, status?.state, discordGatewayConnected, Native, status?.routeId, status?.routeCountry, status?.routeCity, status?.pingMs]);

    useEffect(() => {
        updateRouteInfo(status?.routeId ?? null, status?.routeCountry ?? null, status?.routeCity ?? null, status?.pingMs ?? null);
    }, [status?.routeId, status?.routeCountry, status?.routeCity, status?.pingMs]);

    const login = async () => {
        autoEnablePaused = false;
        if (!requireNative() || !Native || busy || optimizing || starting || logoutBusy) return;
        setBusy(true);
        try {
            reportAction("Iniciando login na Proton VPN...", "message");
            const result = await Native.loginProton({ username, password, twoFactorCode });
            if (!result.success) throw new Error(result.error || result.message || "Login Proton recusado.");
            setPassword("");
            setTwoFactorCode("");
            reportAction("Logado na Proton. Subindo bypass automaticamente...", "success");
            startPresence();
            await refresh();
            if (Native) {
                const enabled = await Native.enable(false);
                if (enabled.success === false) {
                    reportAction(
                        `Logado, mas o bypass ainda não foi ativado: ${enabled.error || enabled.message || "clique em Ativar bypass"}`,
                        "message"
                    );
                } else {
                    reportAction("Login OK + bypass ativado.", "success");
                }
                await refresh();
            }
        } catch (error) {
            reportAction(`Login Proton: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setBusy(false);
        }
    };

    const optimize = async () => {
        if (!requireNative() || !Native || busy || optimizing || starting || logoutBusy || loadingRoutes || applyingRoute) return;
        setOptimizing(true);
        try {
            reportAction("Iniciando verificação das rotas Proton...", "message");
            const result = await Native.optimizeProtonRoute({
                requestId: `plugin-${Date.now()}`,
                speedTest: true,
                country: settings.store.protonCountry,
                freeOnly: settings.store.protonFreeOnly,
                autoPing: settings.store.protonAutoPing
            });
            if (!result.success) throw new Error(result.error || "Não foi possível otimizar a rota Proton.");
            reportAction("Rota Proton otimizada. O Discord sera reiniciado para aplicar o tunel.", "success");
            await refresh();
        } catch (error) {
            reportAction(`Otimizacao Proton: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setOptimizing(false);
        }
    };

    const loadRoutes = async () => {
        if (!requireNative() || !Native || loadingRoutes || applyingRoute) return;
        setLoadingRoutes(true);
        try {
            reportAction("Consultando todas as rotas Proton...", "message");
            const result = await Native.listAvailableProtonServers() as { success?: boolean; servers?: ProtonRouteEntry[]; error?: string };
            if (!result?.success) throw new Error(result?.error || "Não conseguiu listar as rotas Proton.");
            const list = Array.isArray(result.servers) ? result.servers : [];
            setRoutes(list);
            if (selectedRouteId == null && status?.routeId) {
                const current = list.find(r => r.id.toLowerCase() === String(status.routeId).toLowerCase() || r.name.toLowerCase() === String(status.routeId).toLowerCase());
                if (current) setSelectedRouteId(current.id);
            }
            reportAction(`Encontradas ${list.length} rotas Proton disponiveis.`, "success");
        } catch (error) {
            reportAction(`Lista de rotas: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setLoadingRoutes(false);
        }
    };

    const applyRoute = async () => {
        if (!requireNative() || !Native || busy || optimizing || starting || logoutBusy || applyingRoute || !selectedRouteId) return;
        const chosen = routes.find(r => r.id === selectedRouteId);
        if (!chosen) {
            reportAction("Selecione uma rota da lista primeiro.", "failure");
            return;
        }
        setApplyingRoute(true);
        setBusy(true);
        try {
            reportAction(`Conectando à rota ${chosen.country} - ${chosen.city || chosen.name}...`, "message");
            const result = await Native.applySelectedProtonRoute({ country: chosen.country, serverId: chosen.name }) as { success?: boolean; error?: string; message?: string };
            if (result?.success === false) throw new Error(result.error || result.message || "Não conseguiu aplicar a rota selecionada.");
            reportAction(`Rota ${chosen.country} - ${chosen.city || chosen.name} aplicada. Reiniciando tunel...`, "success");
            await refresh();
        } catch (error) {
            reportAction(`Aplicar rota: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setApplyingRoute(false);
            setBusy(false);
        }
    };

    const startBypass = async () => {
        autoEnablePaused = false;
        if (!requireNative() || !Native || busy || optimizing || starting || logoutBusy || loadingRoutes || applyingRoute) return;
        setStarting(true);
        setBusy(true);
        try {
            reportAction("Iniciando o túnel VPN...", "message");
            startPresence();
            const result = await Native.enable(false) as { success?: boolean; error?: string; message?: string; state?: string };
            if (result.success === false) {
                if (result.state === "blocked_external" || /outro perfil|GUI|plugin|externo/i.test(String(result.error || result.message || ""))) {
                    stopPresence();
                }
                throw new Error(result.error || result.message || "Não foi possível ativar o bypass.");
            }
            reportAction("Bypass ativado - VPN em tunel isolado.", "success");
            await refresh();
        } catch (error) {
            reportAction(`Ativar bypass: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setStarting(false);
            setBusy(false);
        }
    };

    const recoverAndStart = async () => {
        autoEnablePaused = false;
        if (!requireNative() || !Native || busy || optimizing || starting || logoutBusy || loadingRoutes || applyingRoute) return;
        setStarting(true);
        setBusy(true);
        try {
            reportAction("Iniciando recuperação e conexão do túnel...", "message");
            const typed = Native as PluginNative<typeof import("./native")>;
            const result = await typed.recoverAndStart() as { success?: boolean; error?: string; message?: string };
            if (result.success === false) throw new Error(result.error || result.message || "Não foi possível recuperar o WireSock.");
            startPresence();
            reportAction("WireSock recuperado e bypass ativado usando o perfil existente.", "success");
            await refresh();
        } catch (error) {
            stopPresence();
            reportAction(`Recuperar bypass: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setStarting(false);
            setBusy(false);
        }
    };

    const logout = async () => {
        if (!requireNative() || !Native || busy || optimizing || starting || logoutBusy || loadingRoutes || applyingRoute) return;
        setLogoutBusy(true);
        setBusy(true);
        try {
            reportAction("Encerrando a VPN e desconectando da Proton...", "message");
            stopPresence();
            const typed = Native as PluginNative<typeof import("./native")>;
            const result = await typed.fullLogout();
            if (!result.success) {
                const msg = result.error || "Não foi possível concluir a limpeza da conta salva. Tente sair novamente.";
                logger.warn("fullLogout retornou parcial:", result);
                reportAction(`Sair: ${msg}`, "failure");
            } else {
                reportAction("VPN encerrada e conta salva removida.", "success");
                logger.info("fullLogout concluido:", result);
                setUsername("");
                setRoutes([]);
                setSelectedRouteId(null);
            }
            setPassword("");
            setTwoFactorCode("");
            await refresh();
        } catch (error) {
            reportAction(`Sair: ${error instanceof Error ? error.message : String(error)}`, "failure");
        } finally {
            setLogoutBusy(false);
            setBusy(false);
        }
    };

    const disabledAll = busy || optimizing || starting || logoutBusy || loadingRoutes || applyingRoute;

    let statusLabel = "Inativo";
    let statusColor = "var(--text-normal)";
    let statusBg = "var(--background-secondary)";
    if (!Native) {
        statusLabel = "Inativo (componente desktop nao carregado - injete o plugin e reabra o Discord)";
    } else if (status?.active) {
        statusColor = "var(--text-positive)";
        statusBg = "color-mix(in srgb, var(--info-positive-foreground) 14%, var(--background-secondary))";
        const ping = status.pingMs;
        const pingText = typeof ping === "number" && Number.isFinite(ping) ? `${Math.round(ping)} ms` : "-- ms";
        const routeText = status.routeLabel
            || (status.routeCountry ? (status.routeCity ? `${status.routeCountry} - ${status.routeCity}` : status.routeCountry) : status.routeId)
            || "desconhecida";
        statusLabel = `VPN ativa | ${routeText} | ${pingText}`;
    } else if (status?.state === "blocked_external") {
        statusColor = "var(--text-danger)";
        statusBg = "color-mix(in srgb, var(--info-danger-background) 55%, var(--background-secondary))";
        statusLabel = "Bloqueado (WireSock de outro app ativo)";
    } else if (status?.state === "recovery_required") {
        statusColor = "var(--text-warning)";
        statusBg = "color-mix(in srgb, var(--info-warning-foreground) 18%, var(--background-secondary))";
        statusLabel = status.message || "Recuperacao necessaria";
    } else {
        const hasConfig = Boolean(status?.profilePath) || Boolean(status?.configPath);
        const hasUser = (settings.store.protonUsername as unknown as string || "").trim() !== "";
        if (!hasConfig && !hasUser) {
            statusLabel = "Aguardando login Proton";
        } else if (!hasConfig && hasUser) {
            statusLabel = "Logado — a VPN escolhe e liga uma rota sozinha em alguns segundos";
        } else if (status?.message) {
            statusLabel = status.message;
        }
    }

    const routeOptions = routes.length > 0
        ? [
              { label: "Selecione uma rota da lista", value: "__none__" },
              ...routes.map(route => {
                  const hasPing = typeof route.pingMs === "number" && Number.isFinite(route.pingMs);
                  const ping = hasPing ? Math.round(route.pingMs!) : null;
                  const pingText = ping !== null ? `${ping}ms` : "--ms";
                  const parts: string[] = [];
                  parts.push(pingText);
                  parts.push(route.country.toUpperCase());
                  if (route.city) parts.push(route.city);
                  parts.push(route.name);
                  if (typeof route.load === "number" && Number.isFinite(route.load)) parts.push(`carga ${Math.round(route.load)}%`);
                  const label = parts.join(" | ");
                  return { label, value: route.id };
              }),
          ]
        : [{ label: loadingRoutes ? "Carregando rotas..." : "Clique em Atualizar rotas para listar", value: "__none__" }];

    return (
        <section style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <Paragraph style={{ margin: 0, padding: "10px 12px", borderRadius: "8px", background: statusBg, color: statusColor, fontSize: "14px", fontWeight: 600 }}>
                <strong>Status:</strong> {statusLabel}
            </Paragraph>
            <BannerSettings />
            {actionMessage && <Paragraph role="status" aria-live="polite">{actionMessage}</Paragraph>}

            {Native && status?.state === "blocked_external" && (
                <Paragraph style={{ margin: 0, padding: "8px 10px", borderRadius: "6px", background: "color-mix(in srgb, var(--info-danger-background) 40%, transparent)", color: "var(--text-danger)", fontSize: "13px" }}>
                    WireSock de outro app ativo - feche a GUI antiga e rode o arquivo <strong>0-LIMPAR-WIRESOCK.bat</strong> como administrador.
                </Paragraph>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", borderRadius: "10px", border: "1px solid var(--background-modifier-accent)" }}>
                <Paragraph style={{ margin: 0, fontWeight: 700, fontSize: "15px" }}>Conta Proton VPN</Paragraph>
                <Paragraph style={{ margin: 0, color: "var(--text-muted)", fontSize: "13px" }}>
                    Não tem conta? <MaskedLink href="https://account.protonvpn.com/pt-br/signup">Crie uma conta grátis na Proton VPN</MaskedLink> e depois entre com ela aqui.
                </Paragraph>

                <TextInput value={username} onChange={setUsername} placeholder="E-mail ou usuario Proton (ex: voce@proton.me)" disabled={disabledAll} />
                <TextInput value={password} onChange={setPassword} placeholder="Senha" type="password" disabled={disabledAll} />
                <TextInput value={twoFactorCode} onChange={setTwoFactorCode} placeholder="Codigo 2FA (deixa em branco se nao usar)" disabled={disabledAll} />

                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "4px" }}>
                    <Button onClick={() => void login()} disabled={disabledAll || !username.trim()} variant="primary">
                        {busy ? "Entrando..." : "Logar"}
                    </Button>{" "}
                    <Button onClick={() => void logout()} disabled={disabledAll} variant="secondary">
                        {logoutBusy ? "Saindo..." : "Sair"}
                    </Button>
                </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", borderRadius: "10px", border: "1px solid var(--background-modifier-accent)" }}>
                <Paragraph style={{ margin: 0, fontWeight: 700, fontSize: "15px" }}>Bypass</Paragraph>
                <Paragraph style={{ margin: 0, color: "var(--text-muted)", fontSize: "13px" }}>
                    O login Proton ativa o bypass automaticamente. Use Ativar bypass apenas para tentar novamente se a ativação falhar.
                </Paragraph>

                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    <Button onClick={() => void optimize()} disabled={disabledAll || !username.trim()} variant="secondary">
                        {optimizing ? "Otimizando rotas..." : "Otimizar rotas"}
                    </Button>{" "}
                    <Button onClick={() => void startBypass()} disabled={disabledAll || status?.active === true || !Native} variant="primary">
                        {!Native
                            ? "Reabra o Discord"
                            : status?.active === true
                                ? "Bypass já ativo"
                                : starting
                                    ? "Subindo tunel..."
                                    : "Ativar bypass"}
                    </Button>
                    <Button onClick={() => void recoverAndStart()} disabled={disabledAll || !Native || !username.trim()} variant="secondary">
                        {starting ? "Recuperando..." : "Recuperar e ativar"}
                    </Button>
                </div>
            </div>

            {Native && username.trim() && (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", borderRadius: "10px", border: "1px solid var(--background-modifier-accent)" }}>
                    <Paragraph style={{ margin: 0, fontWeight: 700, fontSize: "15px" }}>Rotas disponiveis</Paragraph>
                    <Paragraph style={{ margin: 0, color: "var(--text-muted)", fontSize: "13px" }}>
                        Lista de servidores Proton com ping e carga. Selecione uma rota e clique em Aplicar rota para trocar.
                    </Paragraph>

                    <SearchableSelect
                        placeholder={loadingRoutes ? "Carregando rotas..." : routes.length > 0 ? "Selecione uma rota" : "Clique em Atualizar rotas"}
                        maxVisibleItems={10}
                        options={routeOptions}
                        value={selectedRouteId ?? "__none__"}
                        onChange={(value: string) => setSelectedRouteId(value === "__none__" ? null : value)}
                        closeOnSelect
                    />

                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                        <Button onClick={() => void loadRoutes()} disabled={disabledAll} variant="secondary">
                            {loadingRoutes ? "Atualizando..." : "Atualizar rotas"}
                        </Button>{" "}
                        <Button onClick={() => void applyRoute()} disabled={disabledAll || !selectedRouteId || routes.length === 0} variant="primary">
                            {applyingRoute ? "Aplicando..." : "Aplicar rota"}
                        </Button>
                    </div>
                </div>
            )}

            <Paragraph style={{ color: "var(--text-muted)", fontSize: "12px", margin: 0 }}>
                O bypass sobe automaticamente quando o Discord abre. Se trocar de pais ou servidor, clique em Otimizar rotas.
            </Paragraph>
        </section>
    );
}

function forcedRegion() {
    const region = settings.store.voiceRegion;
    if (typeof region !== "string") return null;

    const trimmed = region.trim();
    return trimmed === AUTOMATIC ? null : trimmed;
}

function forceRegion() {
    if (original !== undefined) return;

    const store = RTCRegionStore;
    if (typeof store.getPreferredRegion !== "function"
        || typeof store.getPreferredRegions !== "function"
        || typeof store.shouldIncludePreferredRegion !== "function") {
        showToast("Lefferzin Bypass: não conseguiu encontrar o selecionador de região do Discord — sua região de chamada não foi alterada.", "failure");
        return;
    }

    const saved: RegionStore = {
        getPreferredRegion: store.getPreferredRegion,
        getPreferredRegions: store.getPreferredRegions,
        shouldIncludePreferredRegion: store.shouldIncludePreferredRegion
    };

    store.getPreferredRegion = function () {
        return forcedRegion() ?? saved.getPreferredRegion.call(this);
    };

    store.getPreferredRegions = function () {
        const forced = forcedRegion();
        const ranked = saved.getPreferredRegions.call(this);
        return forced === null ? ranked : [forced, ...(ranked ?? []).filter(region => region !== forced)];
    };

    store.shouldIncludePreferredRegion = function () {
        return forcedRegion() !== null || saved.shouldIncludePreferredRegion.call(this);
    };

    original = saved;
}

function restoreRegion() {
    if (original === undefined) return;

    RTCRegionStore.getPreferredRegion = original.getPreferredRegion;
    RTCRegionStore.getPreferredRegions = original.getPreferredRegions;
    RTCRegionStore.shouldIncludePreferredRegion = original.shouldIncludePreferredRegion;
    original = undefined;
}

function videoIsBlocked() {
    const user = UserStore.getCurrentUser();
    if (user == null) return false;

    const assignment = ApexExperimentStore.getServerAssignment("user", user.id, VIDEO_GUARD);
    if (assignment === null || typeof assignment !== "object") return false;

    // As duas variacoes do experimento desligam video; o balde de controle nao tem nenhuma
    // delas. Ler supportsInApp aqui seria inutil: o patch do plugin deixa esse valor sempre
    // verdadeiro, e a checagem nunca detectaria bloqueio nenhum.
    const { variantId } = assignment as { variantId?: unknown; };
    return variantId === 1 || variantId === 2;
}

// O Logger do Vencord so aparece no console do DevTools, que ninguem abre para relatar um
// problema. Isto vai para o mesmo arquivo do processo principal, entao o registro conta a
// historia inteira num lugar so.
function record(message: string) {
    logger.info(message);
    Native?.logFromRenderer(message).catch(() => {
        // Sem o registro em arquivo ainda resta o console; nao vale quebrar o fluxo por isso.
    });
}

// O que so o renderer enxerga. Sem isto o arquivo mostraria qual saida subiu, mas nunca se o
// servidor aceitou, que e a pergunta que importa.
function recordSession() {
    const user = UserStore.getCurrentUser();
    const assignment = user == null ? "sem usuario" : ApexExperimentStore.getServerAssignment("user", user.id, VIDEO_GUARD);

    record(`sessao aberta | atribuicao do video guard: ${JSON.stringify(assignment)}`);
    record(`  o cliente aceita video? supports ${ask(MediaEngineStore, "supports", "VIDEO")} | supportsInApp ${ask(MediaEngineStore, "supportsInApp", "VIDEO")} | desktop ${ask(MediaEngineStore, "supportsInApp", "DESKTOP_CAPTURE")}`);
    record(`  regiao preferida ${ask(RTCRegionStore, "getPreferredRegion")} | lista ${JSON.stringify(ask(RTCRegionStore, "getPreferredRegions"))} | override instalado ${original !== undefined}`);
}

function reportSession() {
    recordSession();
    if (!Native) return;

    // A conexão do gateway não muda a rota: o túnel WireGuard já nasceu antes do
    // Discord conectar e continua isolado por aplicativo. Este registro é somente
    // diagnóstico e não tenta recarregar ou trocar a saída no meio da mídia.
    Native.getVpnStatus().then(status => {
        record(`sessao aberta | VPN ${status.state} | ativa ${status.active} | ownership ${status.owned}`);
        if (videoIsBlocked()) record("o servidor ainda reporta o guard de video; nenhuma troca automatica de rede foi feita");
    }).catch(error => recordError("Falha ao consultar a VPN do plugin", error));
}

function ask(store: object, method: string, ...args: unknown[]) {
    const fn = (store as DiagnosticStore)[method];
    if (typeof fn !== "function") return "metodo ausente";

    try {
        return (fn as (...a: unknown[]) => unknown).apply(store, args) ?? null;
    } catch (error) {
        return `erro: ${error instanceof Error ? error.message : String(error)}`;
    }
}

function readStore(store: object, method: string) {
    const fn = (store as DiagnosticStore)[method];
    if (typeof fn !== "function") return { known: false as const, value: null };

    try {
        return { known: true as const, value: (fn as () => unknown).call(store) };
    } catch {
        return { known: false as const, value: null };
    }
}

function collectionCount(value: unknown): number | null {
    if (Array.isArray(value)) return value.length;
    if (value instanceof Set || value instanceof Map) return value.size;
    if (value !== null && typeof value === "object") {
        try {
            return Object.keys(value).length;
        } catch {
            return null;
        }
    }
    return null;
}

function observationText(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const clean = value.trim().replace(/[|\r\n]+/g, "_").slice(0, 200);
    return clean || null;
}

function observationHostname(value: unknown): string | null {
    const raw = observationText(value);
    if (!raw) return null;
    try {
        return new URL(raw.includes("://") ? raw : `https://${raw}`).hostname || null;
    } catch {
        return raw;
    }
}

function readObservationText(store: object, method: string): string | null {
    const result = readStore(store, method);
    return result.known ? observationText(result.value) : null;
}

function readObservationHostname(store: object, method: string): string | null {
    const result = readStore(store, method);
    return result.known ? observationHostname(result.value) : null;
}

function configuredStreamRegion(): string | null {
    const configured = settings.store.streamRegion;
    return typeof configured === "string" && configured.trim() !== AUTOMATIC
        ? observationText(configured)
        : null;
}

// Guarda especifica para o falso "transmitindo"/erro 2001 visto no fogo da
// beta 13. Nao tenta inferir fps nem fechar sockets: as stores do renderer so
// provam que a UI afirma uma Live e se a conexao nativa de stream chegou a
// existir. Dado ausente falha fechado; a unica acao e um aviso manual.
function pollStreamClaimOnce() {
    const claimed = readStore(ApplicationStreamingStore, "getCurrentUserActiveStream");
    const visibleStreams = readStore(ApplicationStreamingStore, "getAllActiveStreams");
    const nativeKeys = readStore(StreamRTCConnectionStore, "getAllActiveStreamKeys");

    const senderClaimed = claimed.known ? normalizeStreamClaim(claimed.value) : null;
    if (senderClaimed === false) lastSelectedStreamRegion = null;
    const now = Date.now();
    const observation: StreamObservation = {
        now,
        senderClaimed,
        visibleStreamCount: visibleStreams.known ? collectionCount(visibleStreams.value) : null,
        nativeStreamCount: nativeKeys.known ? collectionCount(nativeKeys.value) : null,
        voiceState: readObservationText(RTCConnectionStore, "getState"),
        voiceHostname: readObservationHostname(RTCConnectionStore, "getHostname"),
        selectedRegion: lastSelectedStreamRegion ?? configuredStreamRegion(),
    };
    const observationDecision = evaluateStreamObservation(observation);
    lastStreamObservation = {
        status: observationDecision.status,
        visibleStreamCount: observation.visibleStreamCount,
        nativeStreamCount: observation.nativeStreamCount,
    };
    if (observationDecision.key !== lastStreamObservationKey) {
        lastStreamObservationKey = observationDecision.key;
        record(
            `stream.observation | status=${observationDecision.status}` +
            ` claimed=${observation.senderClaimed ?? "unknown"}` +
            ` visible=${observation.visibleStreamCount ?? "unknown"}` +
            ` native=${observation.nativeStreamCount ?? "unknown"}` +
            ` voice_state=${observation.voiceState ?? "unknown"}` +
            ` voice_host=${observation.voiceHostname ?? "unknown"}` +
            ` selected_region=${observation.selectedRegion ?? "automatic"}`
        );
    }

    const nativeStreamCount = nativeKeys.known ? collectionCount(nativeKeys.value) : null;
    const decision = evaluateStreamClaim({
        now, senderClaimed, nativeStreamCount
    }, streamClaimState);

    streamClaimState = decision.state;
    const previousStatus = streamClaimStatus;
    streamClaimStatus = decision.status;

    if (decision.warn) {
        record("stream.guard | UI afirma transmissao, mas nenhuma conexao nativa apareceu em 32s; possivel erro 2001, sem acao automatica");
        showToast(
            "Lefferzin Bypass: Discord diz que você está transmitindo, mas nenhuma conexão Live apareceu em 32s (possível erro 2001). Pare a transmissão falsa, recarregue com Ctrl+R e tente de novo.",
            "failure"
        );
    } else if (previousStatus.startsWith("failed") && decision.status === "healthy") {
        record("stream.guard | conexao nativa apareceu depois do aviso; estado recuperado");
    }
}

function pollStreamClaim() {
    try {
        pollStreamClaimOnce();
        streamClaimProbeFailed = false;
    } catch (error) {
        // Watchdog e diagnostico: uma mudanca de store nunca pode derrubar o
        // renderer. Registra uma vez e continua tentando nos proximos ciclos.
        if (!streamClaimProbeFailed)
            recordError("Failed to inspect the native stream state", error);
        streamClaimProbeFailed = true;
    }
}

function startStreamClaimWatch() {
    if (streamClaimTimer !== null) return;
    streamClaimState = initialStreamClaimState();
    streamClaimStatus = "idle";
    streamClaimProbeFailed = false;
    lastStreamObservationKey = null;
    lastStreamObservation = null;
    lastSelectedStreamRegion = null;
    pollStreamClaim();
    streamClaimTimer = setInterval(pollStreamClaim, 5_000);
}

function stopStreamClaimWatch() {
    if (streamClaimTimer !== null) clearInterval(streamClaimTimer);
    streamClaimTimer = null;
    streamClaimState = initialStreamClaimState();
    streamClaimStatus = "idle";
    streamClaimProbeFailed = false;
    lastStreamObservationKey = null;
    lastStreamObservation = null;
    lastSelectedStreamRegion = null;
}

async function buildReport() {
    const user = UserStore.getCurrentUser();
    const lines: string[] = ["Lefferzin Bypass, diagnostico"];

    lines.push("", "== o servidor te bloqueia? ==");
    lines.push(`atribuicao do video guard: ${JSON.stringify(user == null ? "sem usuario" : ask(ApexExperimentStore, "getServerAssignment", "user", user.id, VIDEO_GUARD))}`);

    lines.push("", "== o cliente consegue fazer video? ==");
    lines.push(`supports(VIDEO)          ${ask(MediaEngineStore, "supports", "VIDEO")}`);
    lines.push(`supportsInApp(VIDEO)     ${ask(MediaEngineStore, "supportsInApp", "VIDEO")}`);
    lines.push(`supportsInApp(DESKTOP)   ${ask(MediaEngineStore, "supportsInApp", "DESKTOP_CAPTURE")}`);
    lines.push(`motor de midia pronto    ${ask(MediaEngineStore, "isSupported")}`);

    lines.push("", "== transmissao ==");
    const observation = lastStreamObservation;
    lines.push(`observacao stream        ${observation
        ? `${observation.status} | visiveis ${observation.visibleStreamCount ?? "desconhecido"} | nativas ${observation.nativeStreamCount ?? "desconhecido"}`
        : "sem amostra"}`);
    lines.push(`estado da call           ${ask(RTCConnectionStore, "getState")} em ${ask(RTCConnectionStore, "getHostname")}`);
    lines.push(`guarda UI/conexao nativa ${streamClaimStatus}`);

    lines.push("", "== regiao ==");
    lines.push(`preferida  ${ask(RTCRegionStore, "getPreferredRegion")}`);
    lines.push(`lista      ${JSON.stringify(ask(RTCRegionStore, "getPreferredRegions"))}`);
    lines.push(`override instalado ${original !== undefined}`);

    lines.push("", "== configuracao ==");
    const { protonUsername, protonCountry, protonFreeOnly, protonAutoPing, voiceRegion, streamRegion, disableH265Encode } = settings.store;
    lines.push(`VPN Proton | usuário Proton "${protonUsername ? "definido" : "vazio"}" | países "${protonCountry}" | somente grátis ${protonFreeOnly} | auto-ping ${protonAutoPing} | região de call "${voiceRegion}" | região de stream "${streamRegion}" | sem H.265 ${disableH265Encode}`);

    lines.push("", "== processo principal ==");
    if (!Native) {
        lines.push("indisponivel, o plugin esta rodando sem a parte desktop");
    } else {
        try {
            const status = await Native.getVpnStatus();
            lines.push(`VPN agora: ${status.state} | ativa ${status.active} | ownership ${status.owned} | geração ${status.generation}`);
            if (status.externalReason) lines.push(`motivo externo: ${status.externalReason}`);
            if (status.lastDiagnostic) lines.push(`último diagnóstico: ${status.lastDiagnostic.kind} | ok ${status.lastDiagnostic.ok} | ${status.lastDiagnostic.detail}`);
            lines.push(await Native.getLog() || "sem registros");
        } catch (error) {
            lines.push(`nao consegui falar com o processo principal: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return lines.join("\n");
}

// Referência preenchida depois que o plugin é criado. O componente da barra de
// servidores é renderizado pelo ServerListAPI, fora do objeto do plugin.
let settingsPlugin: any;
let settingsServerRegistered = false;

function setSettingsServerVisibility(_visible: boolean): void {
    if (!settingsServerRegistered) {
        addServerListElement(ServerListRenderPosition.In, SettingsServer);
        settingsServerRegistered = true;
    }
}

const SettingsServer = ErrorBoundary.wrap(() => {
    const { showSidebarConfig, sidebarButtonColor } = settings.use(["showSidebarConfig", "sidebarButtonColor"]);
    if (!showSidebarConfig) return null;

    const colorClass = ["purple", "black", "white", "transparent"].includes(sidebarButtonColor)
        ? sidebarButtonColor
        : "purple";

    return (
        <Tooltip text="Acesso rápido YaniNeko" position="right">
            {tooltipProps => (
                <button
                    {...tooltipProps}
                    type="button"
                    className={`lefferzin-settings-server lefferzin-settings-server-${colorClass}`}
                    aria-label="Abrir acesso rápido YaniNeko"
                    onClick={() => {
                        if (settingsPlugin) openSettingsWorkspace();
                    }}
                >
                    <MainSettingsIcon width={24} height={24} />
                </button>
            )}
        </Tooltip>
    );
}, { noop: true });

interface SettingsToggleProps {
    label: string;
    description?: string;
    value: boolean;
    onClick(): void;
}

function SettingsToggle({ label, description, value, onClick }: SettingsToggleProps) {
    return (
        <button
            type="button"
            className={value ? "lefferzin-settings-toggle lefferzin-settings-toggle-on" : "lefferzin-settings-toggle lefferzin-settings-toggle-off"}
            onClick={onClick}
        >
            <span className="lefferzin-settings-toggle-copy">
                <strong>{label}</strong>
                {description && <small>{description}</small>}
            </span>
            <span className="lefferzin-settings-toggle-state">{value ? "ON" : "OFF"}</span>
        </button>
    );
}

function RegionPreferencesSettings() {
    return (
        <div className="lefferzin-settings-card">
            <div>
                <h3>Regiões preferidas</h3>
                <p>Escolha por onde as suas chamadas e transmissões do Go Live devem conectar.</p>
            </div>
            <VoiceRegionPicker />
            <StreamRegionPicker />
        </div>
    );
}

function AdvancedSettings() {
    const { protonCountry, protonFreeOnly, protonAutoPing, updateFrequency, disableH265Encode } = settings.use([
        "protonCountry",
        "protonFreeOnly",
        "protonAutoPing",
        "updateFrequency",
        "disableH265Encode",
    ]);

    const updateOptions = [
        { label: "A cada 3 horas (padrão)", value: "3h" },
        { label: "Uma vez por dia", value: "daily" },
        { label: "Apenas ao iniciar o Discord", value: "startup" },
    ];

    return (
        <div className="lefferzin-settings-card">
            <div>
                <h3>Preferências avançadas</h3>
                <p>Essas opções controlam a escolha das rotas, atualizações e o codec usado no envio de vídeo.</p>
            </div>

            <div>
                <Paragraph style={{ fontWeight: 600, marginBottom: "6px" }}>Países preferidos</Paragraph>
                <TextInput
                    value={protonCountry}
                    onChange={value => { settings.store.protonCountry = value; }}
                    placeholder="ex.: BR,US,NL"
                />
                <Paragraph style={{ color: "var(--text-muted)", fontSize: "12px", margin: "6px 0 0" }}>
                    Use códigos de 2 letras separados por vírgula. Vazio = escolha automática.
                </Paragraph>
            </div>

            <SettingsToggle
                label="Somente servidores gratuitos"
                description="Ignora rotas pagas da Proton VPN."
                value={protonFreeOnly}
                onClick={() => { settings.store.protonFreeOnly = !protonFreeOnly; }}
            />
            <SettingsToggle
                label="Priorizar menor ping"
                description="Escolhe a rota com menor latência ao otimizar."
                value={protonAutoPing}
                onClick={() => { settings.store.protonAutoPing = !protonAutoPing; }}
            />
            <SettingsToggle
                label="Desativar H.265 para evitar tela preta"
                description="Ative se a transmissão aparecer preta em algumas placas NVIDIA."
                value={disableH265Encode}
                onClick={() => { settings.store.disableH265Encode = !disableH265Encode; }}
            />

            <div>
                <Paragraph style={{ fontWeight: 600, marginBottom: "6px" }}>Frequência de atualização</Paragraph>
                <SearchableSelect
                    options={updateOptions}
                    value={updateFrequency}
                    onChange={(value: string) => { settings.store.updateFrequency = value; }}
                    closeOnSelect
                />
            </div>
        </div>
    );
}

function BypassSettings() {
    return (
        <div className="lefferzin-settings-page">
            <div className="lefferzin-settings-page-heading">
                <div>
                    <h2>Bypass</h2>
                    <p>Conta Proton, conexão do túnel, rotas disponíveis e preferências.</p>
                </div>
                <span className="lefferzin-settings-page-badge">VPN</span>
            </div>

            <VpnPanel />
            <RegionPreferencesSettings />
            <AdvancedSettings />
        </div>
    );
}


const bannerKeys = ["bannerEnabled", "bannerTitle", "bannerImage", "bannerButton", "bannerLink"] as const;

function bannerUrl(value: string) {
    try {
        const url = new URL(value);
        if (url.protocol === "https:" && !url.username && !url.password) return url.href;
    } catch { /* Campo vazio ou ainda em edição. */ }
    return "";
}

function BannerOptions({ onClose }: { onClose: () => void; }) {
    const [open, setOpen] = useState(false);
    const trigger = React.useRef<HTMLButtonElement>(null);
    return <div className="yn-banner-options"
        onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
        }}
        onKeyDown={event => {
            if (event.key === "Escape" && open) {
                event.stopPropagation();
                setOpen(false);
                trigger.current?.focus();
            }
        }}>
        <button type="button" ref={trigger} aria-label="Opções do banner" aria-expanded={open}
            onClick={() => setOpen(value => !value)}>•••</button>
        {open && <button type="button" className="yn-banner-close" onClick={onClose}>Fechar</button>}
    </div>;
}

function MissionBanner({ preview = false }: { preview?: boolean; }) {
    const config = settings.use([...bannerKeys]);
    const [dismissed, setDismissed] = useState(false);
    const [failed, setFailed] = useState("");
    const image = bannerUrl(config.bannerImage);
    const link = bannerUrl(config.bannerLink);
    const title = config.bannerTitle.trim() || "YaniNeko";
    const button = config.bannerButton.trim() || "Saiba mais";
    if (!preview && (dismissed || !config.bannerEnabled || !link)) return null;
    const options = !preview && <BannerOptions onClose={() => setDismissed(true)} />;
    if (!image && title.toLowerCase() === "satisfy") {
        const content = <><span className="yn-satisfy-art" aria-hidden="true"><span className="yn-beta">BETA</span></span><span className="yn-satisfy-cta">{button}</span></>;
        return <><div className="yn-mission yn-satisfy">
            {link === SATISFY_SITE && VencordNative?.native?.openExternal
                ? <button type="button" title={link} aria-label={`${button} Satisfy Beta`}
                    onClick={async () => {
                        try {
                            await VencordNative.native.openExternal(SATISFY_SITE);
                        } catch {
                            showToast("Não foi possível abrir o site do Satisfy.", "failure");
                        }
                    }}>{content}</button>
                : link
                    ? <MaskedLink href={link} aria-label={`${button} Satisfy Beta`} title={link}>{content}</MaskedLink>
                    : <div>{content}</div>}
        </div>{options}</>;
    }
    return <><div className="yn-mission">
        {image && image !== failed
            ? <img src={image} alt="" referrerPolicy="no-referrer" onError={() => setFailed(image)} />
            : <span aria-hidden="true">YN</span>}
        <strong title={title}>{title}</strong>
        {link ? <MaskedLink href={link} title={link}>{button}</MaskedLink> : <span>{button}</span>}
    </div>{options}</>;
}

function BannerSettings() {
    const config = settings.use([...bannerKeys]);
    return <details className="yn-banner-editor">
        <summary>Banner do YaniNeko</summary>
        <MissionBanner preview />
        {([
            ["bannerTitle", "Título"],
            ["bannerImage", "Imagem HTTPS (deixe em branco para usar a capa do Satisfy)"],
            ["bannerButton", "Texto do botão"],
            ["bannerLink", "Destino do botão (HTTPS)"]
        ] as const).map(([key, label]) => <div key={key}>
            <Paragraph>{label}</Paragraph>
            <TextInput value={config[key]} onChange={value => { settings.store[key] = value; }} />
        </div>)}
        {!bannerUrl(config.bannerLink) && <Paragraph>Informe um link HTTPS válido para exibir o banner.</Paragraph>}
        <SettingsToggle label="Mostrar banner neste Discord"
            description="Substitui o aviso de missão acima dos controles de voz."
            value={config.bannerEnabled} onClick={() => { settings.store.bannerEnabled = !config.bannerEnabled; }} />
    </details>;
}

let stopBanner: (() => void) | undefined;

function mountBanner() {
    const host = document.createElement("div");
    host.className = "yn-banner-host";
    const root = createRoot(host);
    root.render(<ErrorBoundary noop><MissionBanner /></ErrorBoundary>);
    const attach = () => {
        if (host.isConnected && host.parentElement?.firstElementChild === host) return;
        const panel = document.querySelector('section[class^="panels_"], section[class*=" panels_"], [class^="sidebar_"] [class^="panels_"]');
        if (panel && panel.firstElementChild !== host) panel.prepend(host);
    };
    const observer = new MutationObserver(attach);
    observer.observe(document.body, { childList: true, subtree: true });
    attach();
    return () => {
        observer.disconnect();
        root.unmount();
        host.remove();
    };
}

function QuickMenuSettings() {
    const { showActivity, showSidebarConfig, sidebarButtonColor, updateFrequency } = settings.use([
        "showActivity",
        "showSidebarConfig",
        "sidebarButtonColor",
        "updateFrequency",
    ]);
    const [status, setStatus] = useState<PluginVpnStatus | null>(null);
    const [busyAction, setBusyAction] = useState<"optimize" | "refresh" | "vpn" | null>(null);
    const [routePauseSeconds, setRoutePauseSeconds] = useState(0);
    const [actionMessage, setActionMessage] = useState("");
    const [routes, setRoutes] = useState<ProtonRouteEntry[]>([]);
    const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
    const [loadingRoutes, setLoadingRoutes] = useState(false);
    const [applyingRoute, setApplyingRoute] = useState(false);

    const refreshStatus = async () => {
        if (!Native) return;
        try {
            setStatus(await Native.getVpnStatus() as PluginVpnStatus);
        } catch (error) {
            recordError("Falha ao atualizar o status rápido da VPN", error);
        }
    };

    const loadRoutes = async () => {
        if (!Native || loadingRoutes || busyAction) return;
        setLoadingRoutes(true);
        setActionMessage("");
        try {
            const result = await Native.listAvailableProtonServers() as { success?: boolean; servers?: ProtonRouteEntry[]; error?: string };
            if (!result.success) throw new Error(result.error || "Não foi possível carregar as rotas disponíveis.");
            const list = Array.isArray(result.servers) ? result.servers : [];
            setRoutes(list);
            setSelectedRouteId(current => {
                if (current && list.some(route => route.id === current)) return current;
                return list[0]?.id ?? null;
            });
            setActionMessage(`${list.length} rotas disponíveis.`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setActionMessage(`Rotas: ${message}`);
            showToast(`Não foi possível carregar as rotas: ${message}`, "failure");
        } finally {
            setLoadingRoutes(false);
        }
    };

    useEffect(() => {
        void refreshStatus();
        const timer = setInterval(() => void refreshStatus(), 5_000);
        return () => clearInterval(timer);
    }, []);

    const runOptimize = async () => {
        if (!Native || busyAction) return;
        setBusyAction("optimize");
        setRoutePauseSeconds(5);
        setActionMessage("");
        autoEnablePaused = true;
        const pauseTimer = setInterval(() => setRoutePauseSeconds(seconds => Math.max(0, seconds - 1)), 1_000);
        try {
            setActionMessage("VPN desligada por 5 segundos. O Discord continua aberto; depois a rota será otimizada.");
            const result = await Native.optimizeQuickRoute() as { success?: boolean; selectedServer?: string; server?: string; error?: string; message?: string };
            if (result.success === false) throw new Error(result.error || result.message || "Não foi possível otimizar a rota.");
            const route = result.selectedServer || result.server || "uma rota alternativa";
            setActionMessage(`Rota otimizada: ${route}. Discord continua aberto.`);
            showToast(`Rota otimizada: ${route}. Discord continua aberto.`, "success");
            await refreshPresenceStatus();
            await refreshStatus();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setActionMessage(`Otimização: ${message}`);
            showToast(`Não foi possível otimizar a rota: ${message}`, "failure");
        } finally {
            clearInterval(pauseTimer);
            autoEnablePaused = false;
            setRoutePauseSeconds(0);
            setBusyAction(null);
            await refreshStatus();
        }
    };

    const runRefresh = async () => {
        if (!Native || busyAction || loadingRoutes || applyingRoute) return;
        if (!selectedRouteId) {
            setActionMessage("Carregue as rotas e escolha uma delas para atualizar.");
            if (routes.length === 0) void loadRoutes();
            return;
        }

        const selectedRoute = routes.find(route => route.id === selectedRouteId);
        if (!selectedRoute) {
            setActionMessage("Escolha uma rota disponível antes de atualizar.");
            return;
        }

        setBusyAction("refresh");
        setApplyingRoute(true);
        setActionMessage("");
        try {
            const result = await Native.applySelectedProtonRoute({ country: selectedRoute.country, serverId: selectedRoute.name }) as { success?: boolean; error?: string; message?: string };
            if (result.success === false) throw new Error(result.error || result.message || "Não foi possível aplicar a rota.");
            setActionMessage(`Rota atualizada: ${selectedRoute.country} · ${selectedRoute.city || selectedRoute.name}.`);
            showToast(`Rota atualizada: ${selectedRoute.country} · ${selectedRoute.city || selectedRoute.name}.`, "success");
            await refreshStatus();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setActionMessage(`Atualização: ${message}`);
            showToast(`Não foi possível atualizar a rota: ${message}`, "failure");
        } finally {
            setApplyingRoute(false);
            setBusyAction(null);
        }
    };

    const toggleVpn = async () => {
        if (!Native || busyAction) return;
        setBusyAction("vpn");
        try {
            const current = status ?? await Native.getVpnStatus() as PluginVpnStatus;
            if (current.active) {
                autoEnablePaused = true;
                setActionMessage("Desligando toda a VPN...");
                const stopped = await Native.shutdown(false) as { success?: boolean; error?: string; message?: string };
                if (stopped.success === false) throw new Error(stopped.error || stopped.message || "Não foi possível desligar a VPN.");
                stopPresence();
                updateRouteInfo(null, null, null, null);
                setActionMessage("VPN desligada. Clique novamente para ligar.");
                showToast("VPN desligada.", "message");
            } else {
                autoEnablePaused = false;
                setActionMessage("Ligando a VPN...");
                const enabled = await Native.enable(false) as { success?: boolean; error?: string; message?: string };
                if (enabled.success === false) throw new Error(enabled.error || enabled.message || "Não foi possível ligar a VPN.");
                await refreshPresenceStatus();
                setActionMessage("VPN ligada.");
                showToast("VPN ligada.", "success");
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setActionMessage(`VPN: ${message}`);
            showToast(`Não foi possível alterar a VPN: ${message}`, "failure");
        } finally {
            setBusyAction(null);
            await refreshStatus();
        }
    };

    const statusLabel = status?.active
        ? `VPN ativa${status.routeLabel ? ` · ${status.routeLabel}` : ""}`
        : "Conexão normal do Discord";

    const updateOptions = [
        { label: "A cada 3 horas (padrão)", value: "3h" },
        { label: "Uma vez por dia", value: "daily" },
        { label: "Apenas ao iniciar o Discord", value: "startup" },
    ];
    const buttonColorOptions = [
        { label: "Roxo YaniNeko", value: "purple" },
        { label: "Preto", value: "black" },
        { label: "Branco", value: "white" },
        { label: "Transparente", value: "transparent" },
    ];
    const routeOptions = routes.length > 0
        ? routes.map(route => {
            const ping = typeof route.pingMs === "number" && Number.isFinite(route.pingMs) ? `${Math.round(route.pingMs)}ms` : "--ms";
            const load = typeof route.load === "number" && Number.isFinite(route.load) ? ` · carga ${Math.round(route.load)}%` : "";
            return {
                label: `${ping} · ${route.country.toUpperCase()} · ${route.city || route.name}${load}`,
                value: route.id,
            };
        })
        : [{ label: loadingRoutes ? "Carregando rotas..." : "Clique em Carregar rotas", value: "__none__" }];
    const quickBusy = busyAction !== null || loadingRoutes || applyingRoute;

    return (
        <div className="lefferzin-settings-page">
            <div className="lefferzin-settings-page-heading">
                <div>
                    <h2>Menu rápido</h2>
                    <p>Ações rápidas para rota, atividade e travamentos de tela.</p>
                </div>
                <span className="lefferzin-settings-page-badge">{statusLabel}</span>
            </div>

            <div className="lefferzin-settings-hint">
                <strong>Conta ainda não conectada?</strong>
                <span>Vá em Configurações → Plugins → Lefferzin Bypass para conectar sua conta Proton.</span>
            </div>

            <div className="lefferzin-quick-actions-grid">
                <button
                    type="button"
                    className="lefferzin-quick-action"
                    onClick={() => void runOptimize()}
                    disabled={!Native || quickBusy}
                >
                    <strong>{busyAction === "optimize"
                        ? routePauseSeconds > 0 ? `VPN desligada · ${routePauseSeconds}s` : "Otimizando rota..."
                        : "Otimizar rota"}</strong>
                    <span>Otimiza a rota da VPN sem reiniciar o Discord.</span>
                </button>
                <button
                    type="button"
                    className="lefferzin-quick-action lefferzin-quick-action-screen"
                    onClick={() => void runOptimize()}
                    disabled={!Native || quickBusy}
                >
                    <strong>Tela travando?</strong>
                    <span>Se você estiver assistindo algo e começar a travar, tente clicar aqui. Caso não funcione, clique em Desligar VPN.</span>
                </button>
                <button
                    type="button"
                    className={`lefferzin-quick-action lefferzin-quick-action-vpn${status && !status.active ? " lefferzin-quick-action-vpn-off" : ""}`}
                    onClick={() => void toggleVpn()}
                    disabled={!Native || quickBusy}
                >
                    <strong>{busyAction === "vpn" ? "Alterando VPN..." : status?.active ? "Desligar VPN" : "Ligar VPN"}</strong>
                    <span>{status?.active ? "Finaliza e desliga toda a VPN. Clique novamente para ligar." : "A VPN está desligada. Clique para ligar novamente."}</span>
                </button>
            </div>

            <div className="lefferzin-quick-route-card">
                <div>
                    <strong>Atualizar rota</strong>
                    <span>Escolha uma rota disponível e aplique sem fechar o Discord.</span>
                </div>
                <SearchableSelect
                    options={routeOptions}
                    value={selectedRouteId ?? "__none__"}
                    onChange={(value: string) => setSelectedRouteId(value === "__none__" ? null : value)}
                    closeOnSelect
                />
                <div className="lefferzin-quick-route-actions">
                    <button
                        type="button"
                        className="lefferzin-quick-route-button"
                        onClick={() => void loadRoutes()}
                        disabled={!Native || quickBusy}
                    >
                        {loadingRoutes ? "Carregando..." : "Carregar rotas"}
                    </button>
                    <button
                        type="button"
                        className="lefferzin-quick-route-button lefferzin-quick-route-button-primary"
                        onClick={() => void runRefresh()}
                        disabled={!Native || quickBusy || selectedRouteId == null}
                    >
                        {busyAction === "refresh" ? "Aplicando..." : "Atualizar rota"}
                    </button>
                </div>
            </div>

            <div className="lefferzin-settings-card">
                <h3>Atalhos</h3>
                <SettingsToggle
                    label="Mostrar atividade no perfil"
                    description="Liga ou desliga a atividade do Lefferzin Bypass no seu perfil."
                    value={showActivity}
                    onClick={() => { settings.store.showActivity = !showActivity; }}
                />
                <div>
                    <Paragraph style={{ fontWeight: 600, marginBottom: "6px" }}>Frequência de atualização</Paragraph>
                    <SearchableSelect
                        options={updateOptions}
                        value={updateFrequency}
                        onChange={(value: string) => { settings.store.updateFrequency = value; }}
                        closeOnSelect
                    />
                </div>
                <SettingsToggle
                    label="Acesso rápido na lateral"
                    description="Mostra ou esconde o ícone do YaniNeko junto dos servidores."
                    value={showSidebarConfig}
                    onClick={() => { settings.store.showSidebarConfig = !showSidebarConfig; }}
                />
                <div>
                    <Paragraph style={{ fontWeight: 600, marginBottom: "6px" }}>Cor do botão lateral</Paragraph>
                    <SearchableSelect
                        options={buttonColorOptions}
                        value={sidebarButtonColor}
                        onChange={(value: string) => { settings.store.sidebarButtonColor = value; }}
                        closeOnSelect
                    />
                </div>
            </div>

            <BannerSettings />
            {actionMessage && <Paragraph role="status" aria-live="polite">{actionMessage}</Paragraph>}
        </div>
    );
}

function SettingsWorkspace({ modalProps }: { modalProps: any; }) {
    return (
        <Modal {...modalProps} size="lg" title="Acesso rápido YaniNeko">
            <div className="lefferzin-settings-workspace">
                <header className="lefferzin-quick-window-header">
                    <div className="lefferzin-quick-window-title">
                        <div className="lefferzin-quick-window-logo">
                            <MainSettingsIcon width={22} height={22} />
                        </div>
                        <div>
                            <strong>Acesso rápido YaniNeko</strong>
                            <p>Controles rápidos do bypass</p>
                        </div>
                    </div>
                    <span className="lefferzin-settings-version">LOCAL</span>
                </header>

                <div className="lefferzin-quick-window-body">
                    <QuickMenuSettings />
                </div>
            </div>
        </Modal>
    );
}

function openSettingsWorkspace(): void {
    openModal(modalProps => <SettingsWorkspace modalProps={modalProps} />);
}

const plugin = definePlugin({
    name: "LefferzinBypass",
    enabledByDefault: true,
    description: "Libera a transmissão de tela e a câmera em contas bloqueadas usando uma VPN da Proton só para o Discord, sem mexer na internet do resto do PC.",
    authors: [{ name: "L3ffer_", id: 406595579603451914n }],
    tags: ["Voz", "Privacidade"],
    dependencies: ["ServerListAPI"],
    settings,
    settingsAboutComponent: AboutPlugin,

    patches: [
        {
            find: "\"2026-08-video-guard\"",
            replacement: {
                match: /(?<=name:"2026-08-video-guard".{0,100}?)variations:\{.{0,120}?\}\}(?=\}\))/,
                replace: "variations:{}"
            }
        },
        {
            find: ".STREAM_CREATE,{type:",
            replacement: {
                match: /(?<=\.STREAM_CREATE,\{.{0,80}?preferred_region:)\i/,
                replace: "$self.pickStreamRegion($&)"
            }
        },
        {
            find: "Experimental codecs:",
            replacement: {
                match: /(?<=\.getCodecCapabilities\()(\i)=>\{/,
                replace: "$1=>{$1=$self.filterVideoCodecs($1);"
            }
        }
    ],

    filterVideoCodecs,

    pickStreamRegion(fallback: string | null) {
        const region = settings.store.streamRegion;
        const selected = typeof region === "string" && region !== AUTOMATIC ? region : fallback;
        lastSelectedStreamRegion = observationText(selected);
        return selected;
    },

    commands: [
        {
            name: "golivebypass",
            description: "Copia um diagnostico do plugin para voce colar no suporte.",
            async execute(_args, ctx) {
                const report = await buildReport();
                copyWithToast(report, "Diagnostico copiado. Cole no canal de suporte.");
                sendBotMessage(ctx.channel.id, { content: `\`\`\`\n${report.slice(0, 1800)}\n\`\`\`` });
            }
        }
    ],

    flux: {
        CONNECTION_OPEN() {
            setDiscordGatewayConnected(true);
            syncReportUsername();
            reportSession();
        },

        CONNECTION_RESUMED() {
            setDiscordGatewayConnected(true);
        },

        CONNECTION_CLOSED() {
            setDiscordGatewayConnected(false);
        },

        CONNECTION_INTERRUPTED() {
            setDiscordGatewayConnected(false);
        },

        LOGOUT() {
            setDiscordGatewayConnected(false);
            try { void Native?.setReportUsername?.("").catch(() => {}); } catch { /* Optional on older builds. */ }
            record("voce saiu da conta; a VPN do plugin permanece isolada e nao troca a rota automaticamente");
        }
    },

    start() {
        stopBanner = mountBanner();
        settingsPlugin = plugin;
        setSettingsServerVisibility(settings.store.showSidebarConfig !== false);
        lastVpnNotification = null;
        syncReportUsername();
        // Reaplica a última configuração recebida do painel antes de iniciar
        // a atividade, inclusive depois de reiniciar o Discord.
        setPresenceConfig(settings.store.presenceName, settings.store.presenceDescription, settings.store.presenceImageKey);
        setPresenceEnabled(settings.store.showActivity !== false);
        pluginRunning = true;
        const generation = ++pluginGeneration;
        const isCurrent = () => pluginRunning && generation === pluginGeneration;
        discordGatewayConnected = Boolean(UserStore.getCurrentUser());
        forceRegion();
        startStreamClaimWatch();
        if (!Native) return;
        startUpdateNotifications(isCurrent);
        if (discordGatewayConnected) startOnlineCounter(isCurrent);
        void refreshPresenceStatus();
        presenceStatusTimer = setInterval(() => void refreshPresenceStatus(), 15_000);
        startAutoEnable(isCurrent);
    },

    stop() {
        stopBanner?.();
        stopBanner = undefined;
        if (settingsServerRegistered) {
            removeServerListElement(ServerListRenderPosition.In, SettingsServer);
            settingsServerRegistered = false;
        }
        settingsPlugin = undefined;
        pluginRunning = false;
        pluginGeneration++;
        discordGatewayConnected = false;
        stopOnlineCounter();
        if (updateNotificationTimer) clearInterval(updateNotificationTimer);
        updateNotificationTimer = null;
        if (presenceStatusTimer) {
            clearInterval(presenceStatusTimer);
            presenceStatusTimer = null;
        }
        stopAutomaticRouteMonitor();
        if (autoEnableTimer) clearInterval(autoEnableTimer);
        autoEnableTimer = null;
        stopPresence();
        stopStreamClaimWatch();
        restoreRegion();
        // Desativar o plugin só pode parar a sessão que ele consegue provar
        // que é sua. O wipe global é destrutivo e fica reservado ao botão de
        // recuperação/logout explícito.
        Native?.shutdown(false).catch(error => recordError("shutdown do WireSock falhou", error));
    }
});

export default plugin;
