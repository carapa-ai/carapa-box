import { expect, test } from 'bun:test';
import { DOCKER_EVENT_FORMAT, describeContainerExit, lastContainerExit, parseDockerEventLine, recordContainerEvent } from './container-exits.js';

// Lines in DOCKER_EVENT_FORMAT order: action, id, name, project, service, exitCode, timeNano.
const line = (...fields: string[]) => fields.join('\t');
const feed = (...lines: string[]) => lines.forEach(l => recordContainerEvent(parseDockerEventLine(l)!));
const T = 1764055114000; // ms

test('keeps the docker events format and the parser in step', () => {
    expect(DOCKER_EVENT_FORMAT.split('\t')).toHaveLength(7);
    expect(parseDockerEventLine(line('die', 'c1', 'p-agent-1', 'p', 'agent', '137', `${T}123456`))).toEqual({
        action: 'die', id: 'c1', name: 'p-agent-1', project: 'p', service: 'agent', exitCode: '137', timeMs: T,
    });
    expect(parseDockerEventLine('')).toBeUndefined();
});

test('an oom event just before die marks the container as OOM-killed', () => {
    feed(
        line('oom', 'c1', 'oomp-agent-1', 'oomp', 'agent', '', `${T}000000`),
        line('die', 'c1', 'oomp-agent-1', 'oomp', 'agent', '137', `${T + 50}000000`),
    );
    expect(lastContainerExit('oomp', 'agent')).toEqual({ at: new Date(T + 50).toISOString(), exitCode: 137, oomKilled: true });
});

test('a plain stop, a stale oom and containers outside compose are not OOM kills', () => {
    feed(
        line('die', 'c2', 'stopp-agent-1', 'stopp', 'agent', '143', `${T}000000`),
        line('oom', 'c3', 'stalep-agent-1', 'stalep', 'agent', '', `${T}000000`),
        line('die', 'c3', 'stalep-agent-1', 'stalep', 'agent', '0', `${T + 60_000}000000`),
        line('die', 'c4', 'standalone', '', '', '1', `${T}000000`),
    );
    expect(lastContainerExit('stopp', 'agent')).toMatchObject({ exitCode: 143, oomKilled: false });
    expect(lastContainerExit('stalep', 'agent')).toMatchObject({ exitCode: 0, oomKilled: false });
    expect(lastContainerExit('', '')).toBeUndefined();
    expect(lastContainerExit('stopp', 'web')).toBeUndefined();
});

test('describes the cause in plain words', () => {
    const at = '2026-11-25T07:18:34.000Z';
    expect(describeContainerExit({ at, exitCode: 137, oomKilled: true }, 10 * 1024 ** 3))
        .toBe(`after being killed for exceeding its memory limit (10 GB), exit 137 at ${at}`);
    expect(describeContainerExit({ at, exitCode: 137, oomKilled: true }, 64 * 1024 ** 2)).toContain('(64 MB)');
    expect(describeContainerExit({ at, exitCode: 143, oomKilled: false })).toBe(`after exiting with code 143 at ${at}`);
});
