import { afterAll, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunContext } from '../contracts';
import { runAcpHarness } from '../acp/runner';
import { cursorAcpContract, useCursorRelay } from './cursor-acp';

const root = mkdtempSync(join(tmpdir(), 'cursor-acp-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a Cursor run gets only the placeholder login, the shared settings with HTTP/1.1, and the other shared configs', () => {
  const home = join(root, 'home');
  mkdirSync(join(home, '.config', 'cursor'), { recursive: true });
  mkdirSync(join(home, '.config', 'gh'));
  writeFileSync(join(home, '.config', 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'real-token' }));
  mkdirSync(join(home, '.cursor'));
  writeFileSync(join(home, '.cursor', 'cli-config.json'), JSON.stringify({ version: 1, permissions: { allow: ['Shell(ls)'] } }));
  const env: Record<string, string | undefined> = { HOME: home, CURSOR_API_KEY: 'key', CURSOR_AUTH_TOKEN: 'token' };
  const config = join(root, 'run');
  useCursorRelay(env, config);
  useCursorRelay(env, config); // A reused conversation folder is refreshed in place.

  expect(env).toMatchObject({ XDG_CONFIG_HOME: config, CURSOR_API_ENDPOINT: 'http://api-relay:8080/cursor' });
  expect(env.CURSOR_API_KEY).toBeUndefined();
  expect(env.CURSOR_AUTH_TOKEN).toBeUndefined();
  const auth = readFileSync(join(config, 'cursor', 'auth.json'), 'utf8');
  expect(auth).not.toContain('real-token');
  expect(JSON.parse(Buffer.from(JSON.parse(auth).accessToken.split('.')[1], 'base64url').toString()).exp).toBeGreaterThan(Date.now() / 1000);
  expect(lstatSync(join(config, 'cursor')).isSymbolicLink()).toBe(false);
  expect(readlinkSync(join(config, 'gh'))).toBe(join(home, '.config', 'gh'));
  expect(JSON.parse(readFileSync(join(config, 'cursor', 'cli-config.json'), 'utf8')))
    .toEqual({ version: 1, permissions: { allow: ['Shell(ls)'] }, network: { useHttp1ForAgent: true } });
});

// A peer that asks two questions with `cursor/ask_question` and goes on only once it is answered.
const peer = `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\\n');
let prompt: unknown;
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(process.env.PEER_LOG!, line + '\\n');
  if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === 'session/new') send({ id: request.id, result: { sessionId: 'cursor-session' } });
  else if (request.method === 'session/prompt') {
    prompt = request.id;
    send({ jsonrpc: '2.0', id: 'ask-7', method: 'cursor/ask_question', params: { toolCallId: 'tool-1', title: 'Setup', questions: [
      { id: 'q1', prompt: 'Which layout?', options: [{ id: 'a1', label: 'Rows' }, { id: 'a2', label: 'Columns' }] },
      { id: 'q2', prompt: 'Which extras?', allowMultiple: true, options: [{ id: 'b1', label: 'Tests' }, { id: 'b2', label: 'Docs' }] },
    ] } });
  } else if (request.id === 'ask-7') {
    send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } } } });
    send({ id: prompt, result: { stopReason: 'end_turn' } });
  } else if (request.method === 'session/cancel') send({ id: prompt, result: { stopReason: 'cancelled' } });
  else if (request.method) send({ id: request.id, result: {} });
}
`;

async function questionRun(turnTimeoutSeconds: string) {
  const dir = mkdtempSync(join(root, 'question-'));
  const runDir = join(dir, 'ipc', 'runs', 'turn');
  mkdirSync(join(dir, 'workspace'), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const server = join(dir, 'peer.ts');
  writeFileSync(server, peer);
  const log = join(dir, 'peer.log');
  const context: RunContext = {
    runDir, cwd: join(dir, 'workspace'), prompt: 'go', runTag: 'turn', binDir: dir,
    env: { ...process.env as Record<string, string>, PEER_LOG: log, CARAPA_RUN_MEMORY_LIMIT_MIB: '0', CARAPA_PERSIST_TURN_TIMEOUT: turnTimeoutSeconds },
    args: { agentCmd: 'cursor-acp', sessionId: '', forkSession: '', model: '', fallbackModel: '', reasoningEffort: '', fallbackReasoningEffort: '',
      chatMode: '', agent: '', bare: '', systemPrompt: '', workDir: join(dir, 'workspace'), conversationKey: '', persistent: '', conversationId: '', env: {} },
  };
  const contract = { ...cursorAcpContract, prepare: undefined, process: () => ({ command: [process.execPath, server] }) };
  let settled = false;
  const run = runAcpHarness(context, contract).finally(() => { settled = true; });
  const events = () => existsSync(join(runDir, 'output.v1.jsonl'))
    ? readFileSync(join(runDir, 'output.v1.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const frames = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const until = async (done: () => boolean) => { for (const end = Date.now() + 10_000; Date.now() < end && !done(); ) await Bun.sleep(20); };
  const control = async (name: string, body: Record<string, unknown>) => {
    mkdirSync(join(runDir, 'control-requests'), { recursive: true });
    writeFileSync(join(runDir, 'control-requests', `${name}.tmp`), JSON.stringify(body));
    renameSync(join(runDir, 'control-requests', `${name}.tmp`), join(runDir, 'control-requests', `${name}.json`));
    await until(() => existsSync(join(runDir, 'control-responses', `${name}.json`)));
    return JSON.parse(readFileSync(join(runDir, 'control-responses', `${name}.json`), 'utf8'));
  };
  await until(() => events().some(event => event.type === 'interaction'));
  return { run, events, frames, control, settled: () => settled };
}

test('a Cursor question waits for the Board answer, refuses one that fits no option, and replies with the chosen option ids', async () => {
  const { run, events, frames, control, settled } = await questionRun('9800');
  expect(events().filter(event => event.type === 'interaction')).toEqual([{
    type: 'interaction', id: 'cursor-question-ask-7', status: 'requested',
    questions: [
      { id: 'q1', header: 'Question 1', question: 'Which layout?', allowOther: false, options: [{ label: 'Rows', description: '' }, { label: 'Columns', description: '' }] },
      { id: 'q2', header: 'Question 2', question: 'Which extras?', allowOther: false, multiSelect: true, options: [{ label: 'Tests', description: '' }, { label: 'Docs', description: '' }] },
    ],
  }]);
  // The peer's request is neither answered nor is the run over.
  await Bun.sleep(300);
  expect(settled()).toBe(false);
  expect(frames().some(frame => frame.id === 'ask-7')).toBe(false);
  const answers = (first: string, second: string) => ({ action: 'answerUserInput', requestId: 'cursor-question-ask-7', answers: { q1: { answers: [first] }, q2: { answers: [second] } } });
  // A label that is no offered option, an unknown id and a missing answer all fail and keep the question open.
  expect(await control('wrong-label', answers('Diagonal', 'Docs'))).toMatchObject({ ok: false, error: expect.stringContaining('"Diagonal" is not an option') });
  expect(await control('unknown', { ...answers('Rows', 'Docs'), requestId: 'cursor-question-other' })).toMatchObject({ ok: false });
  expect(await control('partial', { ...answers('Rows', 'Docs'), answers: { q1: { answers: ['Rows'] } } })).toMatchObject({ ok: false });
  expect(frames().some(frame => frame.id === 'ask-7')).toBe(false);
  expect(settled()).toBe(false);

  expect(await control('answer', answers('Columns', 'Docs'))).toEqual({ ok: true, result: {} });
  expect(await run).toBe(0);
  expect(frames().find(frame => frame.id === 'ask-7')).toEqual({ jsonrpc: '2.0', id: 'ask-7', result: { outcome: {
    outcome: 'answered', answers: [{ questionId: 'q1', selectedOptionIds: ['a2'] }, { questionId: 'q2', selectedOptionIds: ['b2'] }] } } });
  expect(events().filter(event => event.type === 'interaction').map(event => event.status)).toEqual(['requested', 'answered']);
  expect(events().at(-1)).toMatchObject({ type: 'run', status: 'completed' });
}, 20_000);

test('a Cursor question open past the turn deadline does not fail the run; an interrupt cancels it', async () => {
  const { run, events, frames, control, settled } = await questionRun('1');
  await Bun.sleep(1_700);
  expect(settled()).toBe(false);
  expect(await control('stop', { action: 'interrupt' })).toMatchObject({ ok: true });
  expect(await run).toBe(0);
  expect(frames().find(frame => frame.id === 'ask-7')).toEqual({ jsonrpc: '2.0', id: 'ask-7', result: { outcome: { outcome: 'cancelled' } } });
  expect(frames().some(frame => frame.method === 'session/cancel')).toBe(true);
  expect(events().filter(event => event.type === 'interaction').map(event => event.status)).toEqual(['requested', 'cancelled']);
  expect(events().at(-1)).not.toMatchObject({ status: 'failed' });
}, 20_000);
