import { describe, expect, test } from "bun:test";
import { DOCKER_EVENT_FORMAT, type ContainerEvent } from "../compose/container-exits.js";
import { createDockerEventsWatcher, type WatcherLogger, type WatcherProcess } from "./docker-events-watcher.js";

const encoder = new TextEncoder();

interface FakeProcess extends WatcherProcess {
    emit(chunk: string): void;
    closeStdout(): void;
    exit(code?: number): void;
    kills: Array<number | NodeJS.Signals | undefined>;
}

function createFakeProcess(): FakeProcess {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const stdout = new ReadableStream<Uint8Array>({
        start(c) {
            controller = c;
        },
        cancel() {
            closed = true;
        },
    });
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
        resolveExited = resolve;
    });
    const kills: Array<number | NodeJS.Signals | undefined> = [];
    return {
        stdout,
        exited,
        kills,
        emit(chunk: string) {
            if (!closed) controller.enqueue(encoder.encode(chunk));
        },
        closeStdout() {
            if (!closed) {
                closed = true;
                controller.close();
            }
        },
        exit(code = 1) {
            this.closeStdout();
            resolveExited(code);
        },
        kill(signal?: number | NodeJS.Signals) {
            kills.push(signal);
        },
    };
}

interface ScheduledTimer {
    id: number;
    ms: number;
    fn: () => void;
    cleared: boolean;
    fired: boolean;
}

function createHarness(overrides: {
    reconnectProxyToAllAgentNetworks?: () => Promise<void> | void;
    scheduleNetworkPolicyReload?: () => void;
    resumeAllProjectStartups?: () => Promise<void> | void;
    resumeProjectStartup?: (project: string) => Promise<void> | void;
} = {}) {
    const procs: FakeProcess[] = [];
    const spawnCalls: Array<{ cmd: string[]; options: { stdout: "pipe"; stderr: "ignore" } }> = [];
    const timers: ScheduledTimer[] = [];
    let nextTimerId = 1;
    const callOrder: string[] = [];
    const warnings: Array<{ objOrMsg: unknown; msg?: string }> = [];
    const errors: Array<{ objOrMsg: unknown; msg?: string }> = [];
    const recordedEvents: ContainerEvent[] = [];
    const resumedProjects: string[] = [];

    const fakeLogger: WatcherLogger = {
        info() {},
        warn(objOrMsg, msg) {
            warnings.push({ objOrMsg, msg });
        },
        error(objOrMsg, msg) {
            errors.push({ objOrMsg, msg });
        },
    };

    const watcher = createDockerEventsWatcher({
        spawn(cmd, options) {
            spawnCalls.push({ cmd: [...cmd], options });
            const proc = createFakeProcess();
            procs.push(proc);
            return proc;
        },
        setTimeout(fn, ms) {
            const id = nextTimerId++;
            timers.push({ id, ms, fn, cleared: false, fired: false });
            return id;
        },
        clearTimeout(id) {
            const entry = timers.find((t) => t.id === id);
            if (entry) entry.cleared = true;
        },
        reconnectProxyToAllAgentNetworks: overrides.reconnectProxyToAllAgentNetworks ?? (async () => {
            callOrder.push("reconnectProxyToAllAgentNetworks");
        }),
        scheduleNetworkPolicyReload: overrides.scheduleNetworkPolicyReload ?? (() => {
            callOrder.push("scheduleNetworkPolicyReload");
        }),
        resumeAllProjectStartups: overrides.resumeAllProjectStartups ?? (async () => {
            callOrder.push("resumeAllProjectStartups");
        }),
        resumeProjectStartup: overrides.resumeProjectStartup ?? (async (project: string) => {
            resumedProjects.push(project);
        }),
        recordContainerEvent(event) {
            recordedEvents.push(event);
        },
        logger: fakeLogger,
    });

    const flush = async () => {
        for (let i = 0; i < 6; i++) {
            await Promise.resolve();
        }
    };

    const pendingTimers = () => timers.filter((t) => !t.cleared && !t.fired);

    const fireNextTimer = () => {
        const next = pendingTimers()[0];
        if (!next) throw new Error("No pending timer to fire");
        next.fired = true;
        next.fn();
        return next;
    };

    return {
        watcher,
        procs,
        spawnCalls,
        timers,
        callOrder,
        warnings,
        errors,
        recordedEvents,
        resumedProjects,
        flush,
        pendingTimers,
        fireNextTimer,
    };
}

describe("createDockerEventsWatcher", () => {
    test("(a) first start spawns docker events with expected filters and runs no catch-up", async () => {
        const h = createHarness();
        h.watcher.start();
        await h.flush();

        expect(h.procs).toHaveLength(1);
        expect(h.spawnCalls[0]).toEqual({
            cmd: [
                "docker", "events",
                "--filter", "event=start",
                "--filter", "event=oom",
                "--filter", "event=die",
                "--filter", "type=container",
                "--format", DOCKER_EVENT_FORMAT,
            ],
            options: { stdout: "pipe", stderr: "ignore" },
        });
        expect(h.callOrder).toEqual([]);
        expect(h.pendingTimers()).toHaveLength(0);
    });

    test("(b) stream exits and restarts: runs both catch-ups in order once per restart", async () => {
        const h = createHarness();
        h.watcher.start();
        await h.flush();
        expect(h.callOrder).toEqual([]);

        // First exit schedules a restart; catch-up does not run until the new stream starts.
        h.procs[0]!.exit(1);
        await h.flush();
        expect(h.callOrder).toEqual([]);
        expect(h.pendingTimers().map((t) => t.ms)).toEqual([5_000]);

        // Restart #1: both catch-ups run once (reconnect before policy reload, plus resumeAllProjectStartups).
        h.fireNextTimer();
        await h.flush();
        expect(h.procs).toHaveLength(2);
        expect(h.callOrder).toEqual([
            "reconnectProxyToAllAgentNetworks",
            "scheduleNetworkPolicyReload",
            "resumeAllProjectStartups",
        ]);

        // Receiving a normal container event does not trigger another catch-up.
        h.procs[1]!.emit("die\tc1\tproj-agent-1\tproj\tagent\t137\t1700000000000000000\n");
        await h.flush();
        expect(h.recordedEvents).toHaveLength(1);
        expect(h.callOrder).toEqual([
            "reconnectProxyToAllAgentNetworks",
            "scheduleNetworkPolicyReload",
            "resumeAllProjectStartups",
        ]);

        // Restart #2: catch-up runs once more.
        h.procs[1]!.exit(1);
        await h.flush();
        h.fireNextTimer();
        await h.flush();
        expect(h.procs).toHaveLength(3);
        expect(h.callOrder).toEqual([
            "reconnectProxyToAllAgentNetworks",
            "scheduleNetworkPolicyReload",
            "resumeAllProjectStartups",
            "reconnectProxyToAllAgentNetworks",
            "scheduleNetworkPolicyReload",
            "resumeAllProjectStartups",
        ]);
    });

    test("(c) repeated immediate exits back off 5, 10, 20, 40, 60, 60 s", async () => {
        const h = createHarness();
        h.watcher.start();
        await h.flush();

        const delays: number[] = [];
        for (let i = 0; i < 6; i++) {
            h.procs[i]!.exit(1);
            await h.flush();
            const timer = h.fireNextTimer();
            delays.push(timer.ms);
            await h.flush();
        }

        expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    });

    test("(d) receiving a line after a restart resets the backoff delay to 5 s", async () => {
        const h = createHarness();
        h.watcher.start();
        await h.flush();

        // Exit 1 -> 5s, Exit 2 -> 10s (next delay would be 20s without a line).
        h.procs[0]!.exit(1);
        await h.flush();
        expect(h.fireNextTimer().ms).toBe(5_000);
        await h.flush();

        h.procs[1]!.exit(1);
        await h.flush();
        expect(h.fireNextTimer().ms).toBe(10_000);
        await h.flush();

        // Stream 3 delivers a line, resetting backoff back to 5s.
        h.procs[2]!.emit("start\tc2\tapp-agent-1\tapp\tagent\t\t1700000001000000000\n");
        await h.flush();
        expect(h.resumedProjects).toEqual(["app"]);

        h.procs[2]!.exit(1);
        await h.flush();
        expect(h.pendingTimers().map((t) => t.ms)).toEqual([5_000]);
        expect(h.errors).toEqual([]);
    });

    test("(e) a throwing catch-up logs a warning and leaves the watcher running", async () => {
        let failProxy = true;
        let failResume = false;
        const calls: string[] = [];

        const h = createHarness({
            reconnectProxyToAllAgentNetworks: async () => {
                calls.push("reconnectProxy");
                if (failProxy) throw new Error("docker network connect boom");
            },
            scheduleNetworkPolicyReload: () => {
                calls.push("reloadPolicy");
            },
            resumeAllProjectStartups: async () => {
                calls.push("resumeAll");
                if (failResume) throw new Error("startup resume boom");
            },
        });

        h.watcher.start();
        await h.flush();

        // Restart #1: proxy reconnect throws; warning logged, resumeAll still runs, watcher stays alive.
        h.procs[0]!.exit(1);
        await h.flush();
        h.fireNextTimer();
        await h.flush();

        expect(calls).toEqual(["reconnectProxy", "resumeAll"]);
        expect(h.warnings.some((w) => w.msg?.includes("proxy reconnect"))).toBe(true);

        // Watcher still processes live events on the restarted stream.
        h.procs[1]!.emit("start\tc3\tsandbox-agent-1\tsandbox\tagent\t\t1700000002000000000\n");
        await h.flush();
        expect(h.resumedProjects).toEqual(["sandbox"]);

        // Restart #2: resumeAll throws; warning logged, watcher still restarts on next exit.
        failProxy = false;
        failResume = true;
        calls.length = 0;
        h.warnings.length = 0;

        h.procs[1]!.exit(1);
        await h.flush();
        h.fireNextTimer();
        await h.flush();

        expect(calls).toEqual(["reconnectProxy", "reloadPolicy", "resumeAll"]);
        expect(h.warnings.some((w) => w.msg?.includes("project startup resume"))).toBe(true);

        // Watcher still handles live events and schedules restarts after a resumeAll failure.
        h.procs[2]!.emit("start\tc4\tsandbox2-agent-1\tsandbox2\tagent\t\t1700000003000000000\n");
        await h.flush();
        expect(h.resumedProjects).toEqual(["sandbox", "sandbox2"]);

        h.procs[2]!.exit(1);
        await h.flush();
        expect(h.pendingTimers().map((t) => t.ms)).toEqual([5_000]);
        expect(h.errors).toEqual([]);
    });

    test("(f) a replaced watcher does not restart (whether running or waiting on backoff)", async () => {
        const h = createHarness();
        h.watcher.start();
        await h.flush();
        const firstProc = h.procs[0]!;

        // Replace while first watcher is still running.
        h.watcher.start();
        await h.flush();
        expect(firstProc.kills).toEqual(["SIGTERM"]);
        expect(h.procs).toHaveLength(2);

        // Old watcher exiting must not schedule a restart or trigger catch-up.
        firstProc.exit(143);
        await h.flush();
        expect(h.pendingTimers()).toHaveLength(0);
        expect(h.callOrder).toEqual([]);

        // Second watcher exits and schedules a backoff timer, then is replaced before it fires.
        const secondProc = h.procs[1]!;
        secondProc.exit(1);
        await h.flush();
        expect(h.pendingTimers()).toHaveLength(1);
        const scheduledBeforeReplace = h.pendingTimers()[0]!;

        h.watcher.start();
        await h.flush();
        expect(scheduledBeforeReplace.cleared).toBe(true);
        expect(h.procs).toHaveLength(3);
        expect(h.callOrder).toEqual([]);

        // Even if the stale timer callback were invoked, it must not spawn another watcher.
        scheduledBeforeReplace.fn();
        await h.flush();
        expect(h.procs).toHaveLength(3);
    });
});
