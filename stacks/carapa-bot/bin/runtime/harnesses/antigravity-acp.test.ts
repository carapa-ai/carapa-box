import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRunContext } from '../contracts';
import { executeRun } from '../runner';
import { isAlive, terminateProcessTree } from '../processes';
import type { RunV1Writer, CarapaRunEventV1 } from '../run-v1';
import { antigravityAcpContract, antigravityReply } from './antigravity-acp';

const roots: string[] = [];
const pids = new Set<number>();
const binDir = resolve(import.meta.dir, '../..');
afterEach(async () => {
  for (const pid of pids) if (isAlive(pid)) await terminateProcessTree(pid);
  pids.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'carapa-agy-acp-'));
  roots.push(root);
  const binary = join(root, 'antigravity');
  const log = join(root, 'protocol.jsonl');
  writeFileSync(binary, '#!/bin/sh\nexec "$TEST_BUN" "$TEST_PEER" "$@"\n');
  chmodSync(binary, 0o755);
  const home = join(root, 'home');
  const group = join(root, 'group');
  mkdirSync(home);
  function context(name: string, persistent = true, prompt = 'complete') {
    const runDir = join(root, 'ipc', 'runs', name);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'prompt.txt'), prompt);
    writeFileSync(join(runDir, 'args.json'), JSON.stringify({
      agentCmd: 'antigravity-acp', persistent: persistent ? '1' : '',
      groupFolder: 'test-group', conversationId: 'test-conversation',
      conversationKey: persistent ? 'agy-test' : '', workDir: root, model: 'gemini-test',
      env: { HOME: home, CARAPA_GROUP_ROOT: group, PATH: process.env.PATH, GEMINI_API_KEY: 'test-only-key',
        GOOGLE_API_KEY: 'must-not-inherit', GOOGLE_CLOUD_PROJECT: 'wrong-account',
        GOOGLE_GEMINI_BASE_URL: '',
        ANTIGRAVITY_ACP_BIN: binary,
        ANTIGRAVITY_ACP_API_KEY_FILE: join(root, 'absent-secret'),
        TEST_BUN: process.execPath, TEST_PEER: resolve(import.meta.dir, '../protocol/fixtures/antigravity-peer.ts'),
        TEST_PROTOCOL_TRANSCRIPT: log, CARAPA_RUN_MEMORY_LIMIT_MIB: '0', CARAPA_PERSIST_TURN_TIMEOUT: '3' },
    }));
    return createRunContext(runDir, binDir);
  }
  const frames = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const daemon = (runDir: string) => { const pid = Number(readFileSync(join(runDir, 'pid'), 'utf8')); pids.add(pid); return pid; };
  return { root, home, group, context, frames, daemon };
}

test('ACP is independently selectable, authenticates, reuses warm sessions and resumes after shutdown', async () => {
  const f = fixture();
  const first = f.context('first');
  expect(await executeRun(first)).toBe(0);
  const pid = f.daemon(first.runDir);
  // Session servers are loaded eagerly and the CLI drops tools past a total size; profile servers load lazily.
  expect(f.frames().find(frame => frame.method === 'session/new').params.mcpServers).toEqual([]);
  const board = JSON.parse(readFileSync(join(first.env.GEMINI_HOME!, 'config', 'mcp_config.json'), 'utf8')).mcpServers['carapa-board'];
  expect(board.url).toBe('http://api-relay:8080/mcp-relay/mcp/carapa-board');
  expect(board.tools.memorize).toEqual({ eager: true });
  // The first prompt waits until the CLI has connected them in the background.
  expect(f.frames().find(frame => frame.promptMcpConnected).promptMcpConnected).toEqual(['carapa-board']);
  const session = readFileSync(join(first.runDir, 'session_dir'), 'utf8');
  const sessionId = readFileSync(join(session, 'session_id'), 'utf8');
  const second = f.context('second');
  expect(await executeRun(second)).toBe(0);
  expect(f.daemon(second.runDir)).toBe(pid);
  expect(f.frames().filter(frame => frame.method === 'initialize')).toHaveLength(1);
  await terminateProcessTree(pid);
  rmSync(session, { recursive: true });
  const third = f.context('third');
  third.args.sessionId = sessionId; // Same native ID supplied by Board after runtime cleanup.
  expect(await executeRun(third)).toBe(0);
  expect(f.daemon(third.runDir)).not.toBe(pid);
  const frames = f.frames();
  expect(frames.find(frame => frame.method === 'authenticate').params).toEqual({ methodId: 'gemini-api-key' });
  expect(frames.find(frame => frame.method === 'session/resume').params.sessionId).toBe(sessionId);
  expect(frames.find(frame => frame.startup)).toMatchObject({
    googleKeyPresent: false, googleProjectPresent: false, hasGeminiKey: true,
    argv: ['acp', '--gemini-dir', third.env.GEMINI_HOME, '--disable-telemetry', '--dangerously-skip-permissions'],
    dummyGeminiKey: true, endpoint: 'http://api-relay:8080/google',
  });
  // Without modelProvider the CLI bypasses the relay and calls Google directly.
  expect(JSON.parse(readFileSync(join(third.env.GEMINI_HOME!, 'antigravity-cli', 'settings.json'), 'utf8'))).toEqual({ modelProvider: 'gemini' });
  expect(frames.find(frame => frame.id === 'permission-1' && frame.result).result.outcome.optionId).toBe('native-once-opaque');
  expect(frames.some(frame => frame.method === 'session/set_config_option' && frame.params.configId === 'model' && frame.params.value === 'gemini-test')).toBe(true);
  const events = readFileSync(join(third.runDir, 'output.v1.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(events).toContainEqual({ type: 'session', id: sessionId, status: 'resumed' });
  expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call', status: 'completed', output: 'ok' }));
  expect(events).toContainEqual(expect.objectContaining({ type: 'usage', inputTokens: 10, outputTokens: 2 }));
  expect(events.at(-1)).toMatchObject({ type: 'run', status: 'completed' });
  const changed = f.context('changed');
  changed.env.GOOGLE_GEMINI_BASE_URL = 'http://different-relay:8080/google';
  expect(await executeRun(changed)).toBe(1);
  expect(readFileSync(join(changed.runDir, 'agent-stderr.log'), 'utf8')).toContain('configuration changed');
}, 15_000);

test('switching a persistent conversation back to auto restores the model the session started on', async () => {
  const f = fixture();
  const chosen = f.context('chosen');
  expect(await executeRun(chosen)).toBe(0);
  f.daemon(chosen.runDir);
  const auto = f.context('auto');
  auto.args.model = 'auto';
  expect(await executeRun(auto)).toBe(0);
  const again = f.context('again');
  again.args.model = 'auto';
  expect(await executeRun(again)).toBe(0);
  const values = f.frames().filter(frame => frame.method === 'session/set_config_option').map(frame => frame.params.value);
  // One explicit choice, one reset to the session's starting model; a second auto turn changes nothing.
  expect(values).toEqual(['gemini-test', 'gemini-default']);
}, 15_000);

test('fresh ACP turns retire their daemon; failed native resume never starts a replacement conversation', async () => {
  const f = fixture();
  const fresh = f.context('fresh', false);
  expect(await executeRun(fresh)).toBe(0);
  expect(isAlive(f.daemon(fresh.runDir))).toBe(false);
  const resume = f.context('resume');
  resume.args.sessionId = 'missing-session';
  expect(await executeRun(resume)).toBe(1);
  expect(f.frames().filter(frame => frame.method === 'session/new')).toHaveLength(1);
  expect(readFileSync(join(resume.runDir, 'persistent_resume_failed'), 'utf8')).toBe('missing-session');
}, 10_000);

test('fresh and persistent Antigravity turns share native storage across runtime eviction', async () => {
  const f = fixture();
  const fresh = f.context('fresh', false);
  expect(await executeRun(fresh)).toBe(0);
  const sessionId = JSON.parse(readFileSync(join(fresh.runDir, 'metrics.json'), 'utf8')).sessionId;
  const resume = f.context('resume');
  resume.args.sessionId = sessionId;
  expect(await executeRun(resume)).toBe(0);
  f.daemon(resume.runDir);
  expect(resume.env.GEMINI_HOME).toBe(fresh.env.GEMINI_HOME);
  expect(f.frames().filter(frame => frame.method === 'session/new')).toHaveLength(1);
}, 10_000);

test('provider errors streamed as text fail the turn despite a successful ACP response', async () => {
  const f = fixture();
  const context = f.context('provider-error', false, 'provider-error');
  expect(await executeRun(context)).toBe(1);
  expect(isAlive(f.daemon(context.runDir))).toBe(false);
  const events = readFileSync(join(context.runDir, 'output.v1.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(events.at(-1)).toMatchObject({ type: 'run', status: 'failed' });
  expect(readFileSync(join(context.runDir, 'exit_code'), 'utf8')).toBe('1');
  expect(existsSync(join(context.runDir, 'metrics_complete'))).toBe(true);
}, 10_000);

test('questions fail explicitly instead of selecting an answer; OAuth never starts an implicit login', async () => {
  const f = fixture();
  const question = f.context('question', false, 'question');
  expect(await executeRun(question)).toBe(1);
  expect(readFileSync(join(question.runDir, 'agent-stderr.log'), 'utf8')).toContain('user choice is required');
  expect(f.frames().some(frame => frame.id === 'permission-1' && frame.result)).toBe(false);
  const oauth = f.context('oauth');
  oauth.env.ANTIGRAVITY_ACP_AUTH_METHOD = 'oauth-personal';
  expect(() => antigravityAcpContract.prepare!(oauth)).toThrow('pre-authenticated');
  expect(oauth.env.GEMINI_API_KEY).toBeUndefined();
  expect(() => antigravityReply({ method: 'session/request_permission', id: 'x', params: {
    toolCall: { toolCallId: 'tool' }, options: [{ kind: 'allow_always', optionId: 'forever' }],
  } })).toThrow('no allow-once');
}, 10_000);

// The incident: three questions published as a tool call, the CLI prints them as text and ends the turn.
const questions = [
  { question: 'How should the Commit button be positioned?', options: ['(Recommended) Top row', 'Second row'], is_multi_select: true },
  { question: 'When nothing is ready to commit, how should it behave?', options: ['Disabled', 'Hidden', 'Other'], is_multi_select: false },
];
const askQuestion = { sessionUpdate: 'tool_call', toolCallId: 'tool-call_1', title: 'Run ask_question', status: 'in_progress', rawInput: { questions } };
const cliList = '\n' + questions.map(({ question, options }) => `${question}\n${options.map((option, index) => `- [${index + 1}] ${option}`).join('\n')}\n`).join('\n');

function agyRun(updates: Array<Record<string, unknown>>, resumed = false): CarapaRunEventV1[] {
  const events: CarapaRunEventV1[] = [];
  const writer = { append: (event: CarapaRunEventV1) => { events.push(event); }, finish: () => { } } as unknown as RunV1Writer;
  const adapter = antigravityAcpContract.createV1!(fixture().context('v1'), writer, resumed);
  adapter.start('s');
  for (const update of updates) adapter.consume({ method: 'session/update', params: { update } });
  adapter.finish(0);
  return events;
}
const text = (sessionUpdate: string, value: string) => ({ sessionUpdate, content: { type: 'text', text: value } });

test('an ask_question call is published once as a question form, without its tool call or the CLI text list', () => {
  const events = agyRun([askQuestion, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-call_1', title: 'Run ask_question', status: 'in_progress' },
    text('agent_message_chunk', cliList.slice(0, 40)), text('agent_message_chunk', cliList.slice(40))]);
  expect(events.filter(event => event.type === 'interaction')).toEqual([{
    type: 'interaction', id: 'tool-call_1', status: 'requested',
    questions: questions.map(({ question, options, is_multi_select }, index) => ({ id: `question-${index + 1}`, header: `Question ${index + 1}`, question, allowOther: true,
      options: options.map(label => ({ label, description: '' })), ...(is_multi_select ? { multiSelect: true } : {}) })),
  }]);
  expect(events.filter(event => event.type === 'tool_call' || event.type === 'message' || event.type === 'message_delta')).toEqual([]);
  expect(events.at(-1)).not.toMatchObject({ status: 'failed' });
  // Text that is more than the CLI's list of the questions is kept unchanged.
  const extra = `Waiting for your answer.${cliList}`;
  const kept = agyRun([askQuestion, text('agent_message_chunk', extra)]);
  expect(kept.filter(event => event.type === 'message')).toEqual([expect.objectContaining({ role: 'assistant', content: extra, status: 'completed' })]);
});

test('a resumed run replaying an unopened ask_question call publishes no tool call; other open tools still fail at the end', () => {
  const events = agyRun([
    { sessionUpdate: 'tool_call_update', toolCallId: 'tool-call_1', title: 'Run ask_question', status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'tool-call_1', title: 'Run ask_question', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'tool-2', title: 'bash', status: 'in_progress', rawInput: { command: 'ls' } },
  ], true);
  expect(events.filter(event => event.type === 'tool_call' && event.id === 'tool-call_1')).toEqual([]);
  expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call', id: 'tool-2', status: 'failed', error: { message: 'ACP run ended before the tool completed' } }));
  // A call without a usable questions array stays an ordinary tool call.
  const plain = agyRun([{ ...askQuestion, rawInput: { questions: [{ options: ['a'] }] } }]);
  expect(plain.some(event => event.type === 'interaction')).toBe(false);
  expect(plain).toContainEqual(expect.objectContaining({ type: 'tool_call', id: 'tool-call_1', status: 'started' }));
});

// The CLI's form request (elicitation/create) keeps the turn open; the fixture peer asks a single-select question
// that takes a written answer and a multi-select one that does not.
async function elicitationRun(prompt: string) {
  const f = fixture();
  const context = f.context('elicit', true, prompt);
  context.env.CARAPA_PERSIST_TURN_TIMEOUT = '9800';
  let settled = false;
  const run = executeRun(context).finally(() => { settled = true; });
  const events = () => existsSync(join(context.runDir, 'output.v1.jsonl'))
    ? readFileSync(join(context.runDir, 'output.v1.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const interactions = () => events().filter(event => event.type === 'interaction');
  const frames = () => existsSync(join(f.root, 'protocol.jsonl')) ? f.frames() : [];
  const until = async (done: () => boolean) => { for (const end = Date.now() + 10_000; Date.now() < end && !done(); ) await Bun.sleep(20); };
  const control = async (name: string, body: Record<string, unknown>) => {
    mkdirSync(join(context.runDir, 'control-requests'), { recursive: true });
    writeFileSync(join(context.runDir, 'control-requests', `${name}.tmp`), JSON.stringify(body));
    renameSync(join(context.runDir, 'control-requests', `${name}.tmp`), join(context.runDir, 'control-requests', `${name}.json`));
    await until(() => existsSync(join(context.runDir, 'control-responses', `${name}.json`)));
    return JSON.parse(readFileSync(join(context.runDir, 'control-responses', `${name}.json`), 'utf8'));
  };
  await until(() => interactions().length > 0 || settled);
  return { f, context, run, events, interactions, frames, control, settled: () => settled };
}

test('an Antigravity form request declares the capability, waits for the Board answer, and accepts with the chosen values or a written answer', async () => {
  const { f, context, run, interactions, frames, control, settled, events } = await elicitationRun('elicit');
  expect(frames().find(frame => frame.method === 'initialize').params.clientCapabilities).toEqual({
    fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } });
  expect(interactions()).toEqual([{
    type: 'interaction', id: 'antigravity-elicitation-elicit-1', status: 'requested',
    questions: [
      { id: 'layout', header: 'Question 1', question: 'Which layout?', allowOther: true, options: [{ label: 'Rows', description: '' }, { label: 'Columns', description: '' }] },
      { id: 'extras', header: 'Question 2', question: 'Which extras?', allowOther: false, multiSelect: true, options: [{ label: 'tests', description: '' }, { label: 'docs', description: '' }] },
    ],
  }]);
  await Bun.sleep(300);
  expect(settled()).toBe(false);
  expect(frames().some(frame => frame.id === 'elicit-1')).toBe(false);
  const answer = (layout: string, extras: string[]) => ({ action: 'answerUserInput', requestId: 'antigravity-elicitation-elicit-1', answers: { layout: { answers: [layout] }, extras: { answers: extras } } });
  // Text is refused where the schema has no write-in field, and so is an empty or overfull answer; the question stays open.
  expect(await control('no-write-in', answer('Rows', ['tests', 'something else']))).toMatchObject({ ok: false, error: expect.stringContaining('"something else" is not an option') });
  expect(await control('empty', answer('Rows', []))).toMatchObject({ ok: false });
  expect(await control('two', { ...answer('Rows', ['docs']), answers: { layout: { answers: ['Rows', 'Columns'] }, extras: { answers: ['docs'] } } })).toMatchObject({ ok: false });
  expect(frames().some(frame => frame.id === 'elicit-1')).toBe(false);
  expect(settled()).toBe(false);

  expect(await control('answer', answer('Diagonal', ['tests', 'docs']))).toEqual({ ok: true, result: {} });
  expect(await run).toBe(0);
  f.daemon(context.runDir);
  expect(frames().find(frame => frame.id === 'elicit-1')).toEqual({ jsonrpc: '2.0', id: 'elicit-1', result: {
    action: 'accept', content: { layout_other: 'Diagonal', extras: ['tests', 'docs'] } } });
  expect(interactions().map(event => event.status)).toEqual(['requested', 'answered']);
  expect(events().at(-1)).toMatchObject({ type: 'run', status: 'completed' });
}, 20_000);

test('an Antigravity form request that maps to no question gets a JSON-RPC error and no interaction', async () => {
  const { f, context, run, interactions, frames, events } = await elicitationRun('elicit-url');
  expect(await run).toBe(0);
  f.daemon(context.runDir);
  expect(frames().find(frame => frame.id === 'elicit-1')).toMatchObject({ jsonrpc: '2.0', id: 'elicit-1', error: { code: -32602 } });
  expect(interactions()).toEqual([]);
  expect(events().at(-1)).toMatchObject({ type: 'run', status: 'completed' });
}, 20_000);

test('an interrupt while an Antigravity form is open cancels it and ends the turn', async () => {
  const { f, context, run, interactions, frames, control, events } = await elicitationRun('elicit');
  expect(await control('stop', { action: 'interrupt' })).toMatchObject({ ok: true });
  expect(await run).toBe(0);
  f.daemon(context.runDir);
  expect(frames().find(frame => frame.id === 'elicit-1')).toEqual({ jsonrpc: '2.0', id: 'elicit-1', result: { action: 'cancel' } });
  expect(frames().some(frame => frame.method === 'session/cancel')).toBe(true);
  expect(interactions().map(event => event.status)).toEqual(['requested', 'cancelled']);
  expect(events().at(-1)).not.toMatchObject({ status: 'failed' });
}, 20_000);

// The real CLI sends the `ask_question` tool call together with the form request of the same question.
test.each(['ask-elicit', 'elicit-ask'])('an Antigravity question sent as a tool call and a form request (%s) is one form that the Board answer reaches in the same turn', async prompt => {
  const { f, context, run, events, interactions, frames, control, settled } = await elicitationRun(prompt);
  await Bun.sleep(300);
  expect(interactions()).toEqual([expect.objectContaining({ type: 'interaction', id: 'antigravity-elicitation-elicit-1', status: 'requested' })]);
  expect(await control('answer', { action: 'answerUserInput', requestId: 'antigravity-elicitation-elicit-1', answers: { layout: { answers: ['Rows'] } } })).toEqual({ ok: true, result: {} });
  const streamed = () => events().some(event => event.type === 'message_delta' && event.delta === 'Thanks, continuing');
  for (const end = Date.now() + 10_000; Date.now() < end && !streamed(); ) await Bun.sleep(20);
  // The text after the answer is written while the turn is still open.
  expect(streamed()).toBe(true);
  expect(settled()).toBe(false);
  expect(await run).toBe(0);
  f.daemon(context.runDir);
  expect(frames().find(frame => frame.id === 'elicit-1')).toEqual({ jsonrpc: '2.0', id: 'elicit-1', result: { action: 'accept', content: { layout: 'rows' } } });
  expect(interactions().map(event => event.status)).toEqual(['requested', 'answered']);
  expect(events().filter(event => event.type === 'tool_call')).toEqual([]);
}, 20_000);

test('a question asked after an answered form is published when its form is rejected or never comes', () => {
  const second = { ...askQuestion, toolCallId: 'tool-call_2' };
  const form = (mode: string) => ({ jsonrpc: '2.0', id: 'e2', method: 'elicitation/create', params: mode === 'url'
    ? { mode, message: 'Sign in', url: 'https://example.com', elicitationId: 'e1' }
    : { mode, message: 'Questions', requestedSchema: { type: 'object', properties: {
      layout: { type: 'string', title: 'Which layout?', oneOf: [{ const: 'rows', title: 'Rows' }] } } } } });
  const run = (request?: Record<string, unknown>) => {
    const events: CarapaRunEventV1[] = [];
    const writer = { append: (event: CarapaRunEventV1) => { events.push(event); }, finish: () => { } } as unknown as RunV1Writer;
    const adapter = antigravityAcpContract.createV1!(fixture().context('v1'), writer, false);
    adapter.start('s');
    adapter.consume(form('form'));
    adapter.questionAnswered!();
    adapter.consume({ method: 'session/update', params: { update: second } });
    if (request) adapter.consume(request);
    adapter.finish(0);
    return events.filter(event => event.type === 'interaction').map(event => event.id);
  };
  expect(run(form('url'))).toEqual(['tool-call_2']);
  expect(run()).toEqual(['tool-call_2']);
  // Its own form request replaces the tool call's interaction.
  expect(run(form('form'))).toEqual([]);
});

test('delivers layered home, group, and workspace rules via git-excluded GEMINI.md without altering the prompt', async () => {
  const f = fixture();
  const cwd = join(f.root, 'repo');
  mkdirSync(cwd, { recursive: true });
  spawnSync('git', ['init', '-q', cwd]);
  const writeRule = (dir: string, name: string, content: string) => {
    mkdirSync(join(dir, '.agent', 'rules'), { recursive: true });
    writeFileSync(join(dir, '.agent', 'rules', name), content);
  };
  const expectedPrompt = 'Base system prompt.\n\nWeb access: the built-in `search_web` tool is unavailable here. Use the carapa-board `web_search` and `web_view` MCP tools instead.\n\nUser request:\ncomplete';

  // No rules: no GEMINI.md written and prompt stays unchanged.
  const empty = f.context('empty', false);
  empty.cwd = cwd;
  empty.args.systemPrompt = 'Base system prompt.';
  antigravityAcpContract.prepare!(empty);
  expect(existsSync(join(cwd, 'GEMINI.md'))).toBe(false);
  expect(empty.prompt).toBe(expectedPrompt);

  // Layered rules: home, group, cwd; same-named cwd rule replaces home; model_decision indexed only.
  writeRule(f.home, 'x.md', '---\ntrigger: always_on\n---\nHome rule X.\n');
  writeRule(f.home, 'shared.md', '---\ntrigger: always_on\n---\nHome shared.\n');
  writeRule(f.group, 'g.md', '---\ntrigger: always_on\n---\nGroup rule G.\n');
  writeRule(cwd, 'y.md', '---\ntrigger: always_on\n---\nWorkspace rule Y.\n');
  writeRule(cwd, 'shared.md', '---\ntrigger: always_on\n---\nWorkspace shared.\n');
  writeRule(cwd, 'cond.md', '---\ntrigger: model_decision\ndescription: Use for conditional checks.\n---\nHidden conditional body.\n');

  const first = f.context('rules-first');
  first.cwd = cwd;
  first.args.systemPrompt = 'Base system prompt.';
  expect(await executeRun(first)).toBe(0);
  f.daemon(first.runDir);

  const geminiPath = join(cwd, 'GEMINI.md');
  const delivered = readFileSync(geminiPath, 'utf8');
  expect(delivered).toContain('Home rule X.');
  expect(delivered).toContain('Group rule G.');
  expect(delivered).toContain('Workspace rule Y.');
  expect(delivered).toContain('Workspace shared.');
  expect(delivered).not.toContain('Home shared.');
  expect(delivered).toContain('- [Use for conditional checks.](.agent/rules/cond.md)');
  expect(delivered).not.toContain('Hidden conditional body.');
  expect(f.frames().find(frame => frame.method === 'session/prompt').params.prompt[0].text).toBe(expectedPrompt);

  // Second turn refreshes cleanly and keeps git exclude deduplicated.
  const second = f.context('rules-second');
  second.cwd = cwd;
  expect(await executeRun(second)).toBe(0);
  const status = spawnSync('git', ['-C', cwd, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
  expect(status.stdout).not.toContain('GEMINI.md');
  const exclude = readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8');
  expect(exclude.split('/GEMINI.md').length - 1).toBe(1);

  // Removing all rules cleans up the generated GEMINI.md.
  for (const dir of [f.home, f.group, cwd]) rmSync(join(dir, '.agent'), { recursive: true, force: true });
  const cleared = f.context('cleared', false);
  cleared.cwd = cwd;
  antigravityAcpContract.prepare!(cleared);
  expect(existsSync(geminiPath)).toBe(false);
}, 15_000);

test('starts with a GEMINI.md link to AGENTS.md in place and leaves both untouched', () => {
  const f = fixture();
  const cwd = join(f.root, 'user-repo');
  mkdirSync(join(f.home, '.agent', 'rules'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(f.home, '.agent', 'rules', 'x.md'), '---\ntrigger: always_on\n---\nHome rule X.\n');
  writeFileSync(join(cwd, 'AGENTS.md'), '# Project\n');
  const geminiPath = join(cwd, 'GEMINI.md');
  symlinkSync('AGENTS.md', geminiPath);

  const run = f.context('user-authored', false);
  run.cwd = cwd;
  antigravityAcpContract.prepare!(run);
  expect(readlinkSync(geminiPath)).toBe('AGENTS.md');
  expect(readFileSync(join(cwd, 'AGENTS.md'), 'utf8')).toBe('# Project\n');
});
