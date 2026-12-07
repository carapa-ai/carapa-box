import { reconnectProxyToAllAgentNetworks } from "../compose/client.js";
import { DOCKER_EVENT_FORMAT, parseDockerEventLine, recordContainerEvent, type ContainerEvent } from "../compose/container-exits.js";
import { resumeAllProjectStartups, resumeProjectStartup } from "../compose/project-startup.js";
import { logger } from "../logger.js";
import { scheduleNetworkPolicyReload } from "../network-policy.js";

const INITIAL_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;
const PROXY_RECONNECT_DEBOUNCE_MS = 2_000;

// NOTE: These container names assume the Compose project name is "egress-proxy"
const PROXY_NAMES = new Set([
    "egress-proxy-squid-1",
    "egress-proxy-api-relay-1",
    "egress-proxy-llama-proxy-1",
]);

const DOCKER_EVENTS_CMD = [
    "docker", "events", "--filter", "event=start", "--filter", "event=oom", "--filter", "event=die",
    "--filter", "type=container",
    "--format", DOCKER_EVENT_FORMAT,
];

export interface WatcherProcess {
    stdout: ReadableStream<Uint8Array>;
    exited: Promise<number>;
    kill(signal?: number | NodeJS.Signals): void;
}

export interface WatcherLogger {
    info(objOrMsg: unknown, msg?: string): void;
    warn(objOrMsg: unknown, msg?: string): void;
    error(objOrMsg: unknown, msg?: string): void;
}

type WatcherTimer = ReturnType<typeof setTimeout> | number;

export interface DockerEventsWatcherDeps {
    spawn?: (cmd: string[], options: { stdout: "pipe"; stderr: "ignore" }) => WatcherProcess;
    setTimeout?: (fn: () => void, ms: number) => WatcherTimer;
    clearTimeout?: (timer: WatcherTimer) => void;
    reconnectProxyToAllAgentNetworks?: () => Promise<void> | void;
    scheduleNetworkPolicyReload?: () => void;
    resumeAllProjectStartups?: () => Promise<void> | void;
    resumeProjectStartup?: (project: string) => Promise<void> | void;
    recordContainerEvent?: (event: ContainerEvent) => void;
    logger?: WatcherLogger;
}

export interface DockerEventsWatcher {
    start(): void;
}

export function createDockerEventsWatcher(
    deps: DockerEventsWatcherDeps = {},
): DockerEventsWatcher {
    const spawn = deps.spawn ?? ((cmd, options) => Bun.spawn(cmd, options));
    const scheduleTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = deps.clearTimeout ?? ((timer) => clearTimeout(timer));
    const reconnectProxies = deps.reconnectProxyToAllAgentNetworks ?? reconnectProxyToAllAgentNetworks;
    const reloadNetworkPolicy = deps.scheduleNetworkPolicyReload ?? scheduleNetworkPolicyReload;
    const resumeAllStartups = deps.resumeAllProjectStartups ?? resumeAllProjectStartups;
    const resumeStartup = deps.resumeProjectStartup ?? resumeProjectStartup;
    const recordEvent = deps.recordContainerEvent ?? recordContainerEvent;
    const log = deps.logger ?? logger;

    let generation = 0;
    let currentProc: WatcherProcess | null = null;
    let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let restartTimer: WatcherTimer | null = null;
    let debounceTimer: WatcherTimer | null = null;
    let nextDelayMs = INITIAL_BACKOFF_MS;

    async function runCatchUp(): Promise<void> {
        try {
            await reconnectProxies();
            reloadNetworkPolicy();
        } catch (err) {
            log.warn({ err }, "Docker events watcher catch-up proxy reconnect failed");
        }
        try {
            await resumeAllStartups();
        } catch (err) {
            log.warn({ err }, "Docker events watcher catch-up project startup resume failed");
        }
    }

    function scheduleRestart(gen: number, code: number | null, err?: unknown): void {
        if (gen !== generation) return;
        const delayMs = nextDelayMs;
        nextDelayMs = Math.min(delayMs * 2, MAX_BACKOFF_MS);
        const delaySeconds = delayMs / 1000;
        if (err !== undefined) {
            log.warn({ err, delayMs }, `Docker events watcher failed to start, restarting in ${delaySeconds}s`);
        } else {
            log.warn({ code, delayMs }, `Docker events watcher exited, restarting in ${delaySeconds}s`);
        }
        restartTimer = scheduleTimer(() => {
            restartTimer = null;
            if (gen !== generation) return;
            launch(gen, true);
        }, delayMs);
    }

    function launch(gen: number, isRestart: boolean): void {
        if (gen !== generation) return;

        let proc: WatcherProcess;
        try {
            proc = spawn(DOCKER_EVENTS_CMD, {
                stdout: "pipe",
                stderr: "ignore",
            });
        } catch (err) {
            if (gen !== generation) return;
            scheduleRestart(gen, null, err);
            return;
        }

        currentProc = proc;
        let receivedLine = false;

        const reader = proc.stdout.getReader();
        currentReader = reader;
        const decoder = new TextDecoder();
        let pending = "";
        (async () => {
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
                        pending = lines.pop() ?? "";
                        for (const line of lines) {
                            if (gen !== generation || currentProc !== proc) return;
                            if (!receivedLine && line.length > 0) {
                                receivedLine = true;
                                nextDelayMs = INITIAL_BACKOFF_MS;
                            }
                            const event = parseDockerEventLine(line);
                            if (!event) continue;
                            // oom/die say why a container stopped; Docker forgets that once it restarts it.
                            if (event.action !== "start") { recordEvent(event); continue; }
                            const { name, project } = event;
                            // Docker restarted a sandbox by itself (reboot, OOM): rerun its project hook.
                            if (project) void resumeStartup(project);
                            if (PROXY_NAMES.has(name)) {
                                // Debounce — all 3 proxies restart close together, one reconnect covers all
                                if (debounceTimer !== null) clearTimer(debounceTimer);
                                debounceTimer = scheduleTimer(async () => {
                                    debounceTimer = null;
                                    if (gen !== generation) return;
                                    log.info("[HTTP] Proxy restart detected, reconnecting networks...");
                                    try {
                                        await reconnectProxies();
                                        // api-relay may have a new IP: refresh squid relay_src
                                        reloadNetworkPolicy();
                                    } catch (err) {
                                        log.error({ err }, "[HTTP] Proxy reconnect after restart failed");
                                    }
                                }, PROXY_RECONNECT_DEBOUNCE_MS);
                            }
                        }
                    }
                }
            } catch (err) {
                if (gen === generation && currentProc === proc) {
                    log.error({ err }, "[HTTP] Proxy watcher stream error");
                }
            } finally {
                if (currentReader === reader) currentReader = null;
                try { reader.releaseLock(); } catch { /* already released */ }
            }
        })();

        proc.exited.then((code) => {
            // A watcher replaced by a newer call was killed on purpose; the newer one is running.
            if (gen !== generation || currentProc !== proc) return;
            currentProc = null;
            scheduleRestart(gen, code);
        });

        if (isRestart) {
            void runCatchUp();
        }
    }

    return {
        start(): void {
            generation += 1;
            const myGen = generation;

            if (restartTimer !== null) {
                clearTimer(restartTimer);
                restartTimer = null;
            }
            if (debounceTimer !== null) {
                clearTimer(debounceTimer);
                debounceTimer = null;
            }

            // Kill any previous watcher to prevent duplicate docker events processes.
            if (currentReader) {
                try { void currentReader.cancel().catch(() => {}); } catch { /* already closed */ }
                currentReader = null;
            }
            if (currentProc) {
                try { void currentProc.stdout.cancel().catch(() => {}); } catch { /* already closed */ }
                try { currentProc.kill("SIGTERM"); } catch { /* already exited */ }
                currentProc = null;
            }

            nextDelayMs = INITIAL_BACKOFF_MS;
            launch(myGen, false);
        },
    };
}
