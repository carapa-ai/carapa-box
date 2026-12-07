/* Why did a sandbox container stop? Docker reports `oom` and `die` only live and
 * resets State.OOMKilled / ExitCode once the restart policy restarts the container,
 * so the shared `docker events` watcher feeds them in here. The record is kept in
 * memory only: after a Box restart, or for a container Box never saw die, there is
 * no record and none is invented. */

export interface ContainerExit { at: string; exitCode: number; oomKilled: boolean }

export interface ContainerEvent {
    action: string;
    id: string;
    name: string;
    project: string;
    service: string;
    /** Docker's `exitCode` attribute, present on `die`. */
    exitCode: string;
    /** Event time in milliseconds. */
    timeMs: number;
}

/** Fields of the `docker events --format` line the watcher asks for (tab-separated: names and labels never contain tabs). */
export const DOCKER_EVENT_FORMAT = [
    '{{.Action}}', '{{.Actor.ID}}', '{{.Actor.Attributes.name}}',
    '{{index .Actor.Attributes "com.docker.compose.project"}}',
    '{{index .Actor.Attributes "com.docker.compose.service"}}',
    '{{index .Actor.Attributes "exitCode"}}', '{{.TimeNano}}',
].join('\t');

export function parseDockerEventLine(line: string): ContainerEvent | undefined {
    const [action = '', id = '', name = '', project = '', service = '', exitCode = '', timeNano = ''] = line.replace(/\r?\n$/, '').split('\t');
    if (!action) return undefined;
    const timeMs = Number(timeNano.slice(0, -6)); // ns -> ms without float precision loss
    return { action, id, name, project, service, exitCode, timeMs: Number.isFinite(timeMs) && timeNano ? timeMs : Date.now() };
}

/** An `oom` event this close before `die` is what killed the container. */
const OOM_WINDOW_MS = 10_000;

interface StoredExit extends ContainerExit { containerId: string }

const lastExits = new Map<string, StoredExit>();
const recentOoms = new Map<string, number>();
const exitKey = (project: string, service: string) => `${project}\0${service}`;

export function recordContainerEvent(event: ContainerEvent): void {
    if (!event.project || !event.id) return;
    if (event.action === 'oom') {
        recentOoms.set(event.id, event.timeMs);
        return;
    }
    if (event.action !== 'die') return;
    const exitCode = Number.parseInt(event.exitCode, 10);
    if (!Number.isFinite(exitCode)) return;
    const oomAt = recentOoms.get(event.id);
    recentOoms.delete(event.id);
    lastExits.set(exitKey(event.project, event.service), {
        at: new Date(event.timeMs).toISOString(),
        exitCode,
        oomKilled: oomAt !== undefined && event.timeMs - oomAt >= 0 && event.timeMs - oomAt <= OOM_WINDOW_MS,
        containerId: event.id,
    });
}

/** The last death this Box saw for a compose service, if any. */
export function lastContainerExit(project: string, service: string): ContainerExit | undefined {
    const stored = lastExits.get(exitKey(project, service));
    return stored && { at: stored.at, exitCode: stored.exitCode, oomKilled: stored.oomKilled };
}

/** Container that died last for a compose service (its memory limit is read from it). */
export function lastExitContainerId(project: string, service: string): string | undefined {
    return lastExits.get(exitKey(project, service))?.containerId;
}

function formatBytes(bytes: number): string {
    const gb = 1024 ** 3;
    const mb = 1024 ** 2;
    const format = (value: number) => String(Math.round(value * 10) / 10);
    return bytes >= gb ? `${format(bytes / gb)} GB` : `${format(bytes / mb)} MB`;
}

/** Plain-words cause for a restart log, e.g. "after being killed for exceeding its memory limit (10 GB), exit 137 at ...". */
export function describeContainerExit(exit: ContainerExit, memoryLimitBytes?: number): string {
    if (!exit.oomKilled) return `after exiting with code ${exit.exitCode} at ${exit.at}`;
    const limit = memoryLimitBytes && memoryLimitBytes > 0 ? ` (${formatBytes(memoryLimitBytes)})` : '';
    return `after being killed for exceeding its memory limit${limit}, exit ${exit.exitCode} at ${exit.at}`;
}
