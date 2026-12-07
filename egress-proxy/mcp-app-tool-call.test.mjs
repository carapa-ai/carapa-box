import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { createMcpAppViewProcessor } from './api-relay/mcp-app-view.mjs';
import { validateMcpOAuthConfig } from './api-relay/mcp-oauth.mjs';

const MODERN = '2026-07-28';
const SERVICE = validateMcpOAuthConfig('notion', { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp?workspace=w1', projects: ['proj-a'] });
const MEDIATED = validateMcpOAuthConfig('notion', { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp?workspace=w1', projects: ['proj-a'], mediateElicitation: true });
const HUB_SECRET = 'h'.repeat(24);

const tmp = [];
const tempDir = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-app-tool-call-test-')); tmp.push(dir); return dir; };
afterEach(() => { for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const reply = (statusCode, headers, body = '') => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
const json = (body, headers = {}) => reply(200, { 'content-type': 'application/json', ...headers }, JSON.stringify(body));
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const modernError = (code, status = 400) => reply(status, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message: 'x' } }));

const VIEW = { name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } };
const TOOLS = [
  VIEW,
  { name: 'plain' },
  { name: 'app_only', _meta: { ui: { visibility: ['app'] } } },
  { name: 'both', _meta: { ui: { visibility: ['model', 'app'] } } },
  { name: 'model_only', _meta: { ui: { visibility: ['model'] } } },
  { name: 'empty_visibility', _meta: { ui: { visibility: [] } } },
  { name: 'bad_visibility', _meta: { ui: { visibility: 'app' } } },
];

/**
 * A recording MCP server in one era. `modern` answers like a 2026-07-28 server (no handshake, `resultType`);
 * otherwise it is a legacy sessionful one. `onCall(message, headers, count)` answers a `tools/call` (a result object or a ready response).
 */
function server({ modern = false, tools = TOOLS, onCall = message => ({ content: [{ type: 'text', text: 'saved ' + message.params.name }] }), override } = {}) {
  const seen = [];
  const send = async (host, target, method, headers, body) => {
    const message = body ? JSON.parse(body.toString()) : undefined;
    seen.push({ host, target, method, headers: { ...headers }, message });
    const replaced = await override?.(message, method, seen.length);
    if (replaced) return replaced;
    if (method === 'DELETE') return modern ? reply(405, {}) : reply(200, {});
    if (modern) {
      if (message.method === 'initialize') return modernError(-32022);
      const meta = message.params?._meta ?? {};
      const named = message.method === 'tools/call' ? headers['mcp-name'] === message.params.name : headers['mcp-name'] === undefined;
      if (headers['mcp-protocol-version'] !== MODERN || meta['io.modelcontextprotocol/protocolVersion'] !== MODERN || headers['mcp-method'] !== message.method || !named
        || headers['mcp-session-id'] !== undefined) return modernError(-32020);
    } else {
      if (message.method === 'initialize') return json(rpc(message.id, { protocolVersion: '2025-06-18', capabilities: {} }), { 'mcp-session-id': 'session-1' });
      if (message.method === 'notifications/initialized') return reply(202, {});
      if (headers['mcp-session-id'] !== 'session-1') return reply(400, { 'content-type': 'application/json' }, '{}');
    }
    const resultType = modern ? { resultType: 'complete' } : {};
    if (message.method === 'tools/list') return json(rpc(message.id, { ...resultType, tools }));
    if (message.method === 'tools/call') {
      const answered = onCall(message, headers, seen.filter(call => call.message?.method === 'tools/call').length);
      return answered instanceof Readable ? answered : json(rpc(message.id, { ...resultType, ...answered }));
    }
    return json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
  };
  return { send, seen, methods: () => seen.map(call => call.message?.method ?? call.method) };
}

function harness(upstream, { auth = async () => ({ headers: { authorization: 'Bearer token-secret' } }), timeoutMs = 2000, services = new Map([['notion', SERVICE]]), getMediation } = {}) {
  const accountsDir = tempDir();
  const logs = [];
  const authCalls = [];
  const processor = createMcpAppViewProcessor({ accountsDir, getServices: () => services, send: upstream.send, toolCallTimeoutMs: timeoutMs, log: line => logs.push(line),
    getMcpAuth: (service, project, options) => { authCalls.push({ service, project, ...options }); return auth(service, project, options); }, getMediation });
  const directory = path.join(accountsDir, 'mcp', 'app-tool-calls');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  /** Writes a request like Box and waits for the relay's result. */
  const ask = async (request, id = crypto.randomUUID()) => {
    fs.mkdirSync(path.join(directory, id));
    fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify(request), { mode: 0o600 });
    await processor.scan();
    await processor.idle();
    return JSON.parse(fs.readFileSync(path.join(directory, id, 'result.json'), 'utf8'));
  };
  const request = (tool = 'plain', extra = {}) => ({ service: 'notion', project: 'proj-a', viewTool: 'show', tool, arguments: { text: 'note-secret' }, ...extra });
  return { processor, directory, ask, logs, authCalls, request };
}

test('modern era: a tool without _meta.ui or with visibility containing "app" is called once, with only tools/list before it', async () => {
  for (const tool of ['plain', 'app_only', 'both']) {
    const upstream = server({ modern: true, onCall: () => ({ content: [{ type: 'text', text: 'ok' }], structuredContent: { n: 1 }, isError: false, _meta: { x: 1 }, extra: 'dropped' }) });
    const t = harness(upstream);
    expect(await t.ask(t.request(tool))).toEqual({ result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { n: 1 }, isError: false } });
    expect(upstream.methods()).toEqual(['tools/list', 'tools/call']);
    const call = upstream.seen[1];
    expect(call.message.params).toMatchObject({ name: tool, arguments: { text: 'note-secret' } });
    expect(call.headers).toMatchObject({ 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': tool, authorization: 'Bearer token-secret', host: 'mcp.example.com' });
    expect(upstream.seen.every(entry => entry.host === 'mcp.example.com' && entry.target === '/mcp?workspace=w1')).toBe(true);
  }
});

test('a tool visible only to the model, an unlisted one or a malformed visibility is refused with tool_not_allowed and no tools/call is sent', async () => {
  for (const tool of ['model_only', 'empty_visibility', 'bad_visibility', 'missing']) {
    for (const modern of [true, false]) {
      const upstream = server({ modern });
      const t = harness(upstream);
      expect(await t.ask(t.request(tool))).toEqual({ error: 'tool_not_allowed' });
      expect(upstream.methods()).not.toContain('tools/call');
    }
  }
});

test('a viewTool without a ui:// view, or an unlisted one, is no_view and nothing is called', async () => {
  for (const viewTool of ['plain', 'missing']) {
    const upstream = server({ modern: true });
    const t = harness(upstream);
    expect(await t.ask(t.request('plain', { viewTool }))).toEqual({ error: 'no_view' });
    expect(upstream.methods()).toEqual(['tools/list']);
  }
  const web = server({ modern: true, tools: [{ name: 'show', _meta: { ui: { resourceUri: 'https://evil.example.com/' } } }, { name: 'plain' }] });
  const t = harness(web);
  expect(await t.ask(t.request())).toEqual({ error: 'no_view' });
});

test('legacy era: handshake, tools/list, one tools/call with the session, then DELETE', async () => {
  const upstream = server();
  const t = harness(upstream);
  expect(await t.ask(t.request('both'))).toEqual({ result: { content: [{ type: 'text', text: 'saved both' }] } });
  expect(upstream.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE']);
  expect(upstream.seen.slice(2).every(call => call.headers['mcp-session-id'] === 'session-1' && call.headers.authorization === 'Bearer token-secret')).toBe(true);
});

test('the tool list is paged until both tools are found, at most 10 pages', async () => {
  const pages = {
    0: { tools: [VIEW], nextCursor: 'p1' },
    p1: { tools: [{ name: 'late' }] },
  };
  const upstream = server({ modern: true, override: (message) => message.method === 'tools/list'
    ? json(rpc(message.id, { resultType: 'complete', ...pages[message.params.cursor ?? 0] })) : undefined });
  const t = harness(upstream);
  expect(await t.ask(t.request('late'))).toMatchObject({ result: {} });
  expect(upstream.methods()).toEqual(['tools/list', 'tools/list', 'tools/call']);
  const endless = server({ modern: true, override: message => message.method === 'tools/list'
    ? json(rpc(message.id, { resultType: 'complete', tools: [], nextCursor: 'again' })) : undefined });
  const u = harness(endless);
  expect(await u.ask(u.request())).toEqual({ error: 'no_view' });
  expect(endless.methods().length).toBe(10);
});

test('invalid request files are refused before any upstream call', async () => {
  const upstream = server({ modern: true });
  const t = harness(upstream);
  const bad = [
    t.request('plain', { arguments: [] }), t.request('plain', { arguments: 'x' }), t.request('plain', { arguments: null }),
    t.request('plain', { arguments: { big: 'x'.repeat(64 * 1024) } }), t.request('plain', { extra: 1 }), t.request('a b'), t.request('plain', { viewTool: 'a b' }),
    t.request('plain', { service: 5 }), { service: 'notion', project: 'proj-a', viewTool: 'show', tool: 'plain' },
  ];
  for (const request of bad) expect(await t.ask(request)).toEqual({ error: 'invalid_request' });
  expect(await t.ask(t.request('plain', { arguments: { ok: 'x'.repeat(60 * 1024) } }))).toMatchObject({ result: {} });
  expect(upstream.methods()).toEqual(['tools/list', 'tools/call']);
});

test('an unknown service or an unlisted project is unknown_target and nothing is sent', async () => {
  const upstream = server({ modern: true });
  const t = harness(upstream);
  expect(await t.ask(t.request('plain', { service: 'other' }))).toEqual({ error: 'unknown_target' });
  expect(await t.ask(t.request('plain', { project: 'proj-b' }))).toEqual({ error: 'unknown_target' });
  expect(upstream.seen).toEqual([]);
});

test('not connected, one forced refresh on a 401, and a second 401 is not_connected', async () => {
  const none = server({ modern: true });
  expect(await harness(none, { auth: async () => null }).ask(harness(none).request())).toEqual({ error: 'not_connected' });
  expect(none.seen).toEqual([]);

  let first = true;
  const upstream = server({ modern: true, override: (_message, method) => { if (method === 'POST' && first) { first = false; return reply(401, {}); } return undefined; } });
  const t = harness(upstream, { auth: async (_service, _project, options) => ({ headers: { authorization: options?.force ? 'Bearer renewed' : 'Bearer old' } }) });
  expect(await t.ask(t.request())).toMatchObject({ result: {} });
  expect(t.authCalls.filter(call => call.force).length).toBe(1);
  expect(upstream.seen.at(-1).headers.authorization).toBe('Bearer renewed');
  expect(upstream.methods().filter(method => method === 'tools/call').length).toBe(1);

  const refused = server({ modern: true, override: (_message, method) => method === 'POST' ? reply(401, {}) : undefined });
  expect(await harness(refused).ask(harness(refused).request())).toEqual({ error: 'not_connected' });
});

test('upstream failures are fixed codes: JSON-RPC error, HTTP 500, malformed result; a result over 2 MiB is result_too_large', async () => {
  const errored = server({ modern: true, override: message => message?.method === 'tools/call'
    ? json({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'upstream-text-secret' } }) : undefined });
  const a = harness(errored);
  expect(await a.ask(a.request())).toEqual({ error: 'upstream_failed' });
  const failing = server({ modern: true, override: message => message?.method === 'tools/call' ? reply(500, {}, 'upstream-text-secret') : undefined });
  const b = harness(failing);
  expect(await b.ask(b.request())).toEqual({ error: 'upstream_failed' });
  const incomplete = server({ modern: true, onCall: () => ({ resultType: 'input_required', content: [] }) });
  const c = harness(incomplete);
  expect(await c.ask(c.request())).toEqual({ error: 'upstream_failed' });
  const huge = server({ modern: true, onCall: () => ({ content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024 + 1) }] }) });
  const d = harness(huge);
  expect(await d.ask(d.request())).toEqual({ error: 'result_too_large' });
  for (const t of [a, b, c, d]) expect(t.logs.join('\n')).not.toContain('upstream-text-secret');
});

test('a call that does not finish within the limit is timeout and the response is destroyed', async () => {
  let destroyed = false;
  const hanging = server({ modern: true, override: message => {
    if (message?.method !== 'tools/call') return undefined;
    return Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: { 'content-type': 'application/json' }, destroy() { destroyed = true; return this; } });
  } });
  const t = harness(hanging, { timeoutMs: 100 });
  expect(await t.ask(t.request())).toEqual({ error: 'timeout' });
  expect(destroyed).toBe(true);
});

test('app views and tool calls share one cap of four in flight', async () => {
  const release = [];
  const blocked = server({ modern: true, override: message => message?.method === 'tools/list'
    ? new Promise(resolve => release.push(() => resolve(json(rpc(message.id, { resultType: 'complete', tools: TOOLS }))))) : undefined });
  const t = harness(blocked, { timeoutMs: 5000 });
  const pending = [];
  const views = path.join(path.dirname(t.directory), 'app-views');
  fs.mkdirSync(views, { recursive: true });
  for (let index = 0; index < 4; index++) {
    // The first one is an app-view request: it counts against the same cap.
    const dir = index === 0 ? views : t.directory;
    const id = crypto.randomUUID();
    fs.mkdirSync(path.join(dir, id));
    fs.writeFileSync(path.join(dir, id, 'request.json'), JSON.stringify(index === 0 ? { service: 'notion', project: 'proj-a', tool: 'show' } : t.request()));
    pending.push(path.join(dir, id));
  }
  await t.processor.scan();
  // The fifth is refused while the four wait on the upstream (`ask` would wait for them too).
  const fifth = crypto.randomUUID();
  fs.mkdirSync(path.join(t.directory, fifth));
  fs.writeFileSync(path.join(t.directory, fifth, 'request.json'), JSON.stringify(t.request()));
  await t.processor.scan();
  expect(JSON.parse(fs.readFileSync(path.join(t.directory, fifth, 'result.json'), 'utf8'))).toEqual({ error: 'busy' });
  release.splice(0).forEach(run => run());
  await t.processor.idle();
  for (const dir of pending.slice(1)) expect(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'))).toMatchObject({ result: {} });
});

test('logs hold names and the outcome, never arguments, results, tokens or the service URL', async () => {
  const upstream = server({ modern: true, onCall: () => ({ content: [{ type: 'text', text: 'result-secret' }] }) });
  const t = harness(upstream);
  await t.ask(t.request('plain', { arguments: { text: 'argument-secret' } }));
  expect(t.logs.length).toBe(1);
  const line = t.logs[0];
  expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({ service: 'notion', project: 'proj-a', viewTool: 'show', tool: 'plain', outcome: 'ok', era: 'modern' });
  for (const secret of ['argument-secret', 'result-secret', 'token-secret', 'mcp.example.com', 'workspace=w1']) expect(line).not.toContain(secret);
});

test('a request file is read once and its directory is swept after two minutes', async () => {
  let clock = 1_000_000;
  const upstream = server({ modern: true });
  const accountsDir = tempDir();
  const processor = createMcpAppViewProcessor({ accountsDir, getServices: () => new Map([['notion', SERVICE]]), send: upstream.send, now: () => clock, log: () => {},
    getMcpAuth: async () => ({ headers: { authorization: 'Bearer t' } }) });
  const directory = path.join(accountsDir, 'mcp', 'app-tool-calls');
  const id = crypto.randomUUID();
  fs.mkdirSync(path.join(directory, id), { recursive: true });
  fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify({ service: 'notion', project: 'proj-a', viewTool: 'show', tool: 'plain', arguments: {} }));
  await processor.scan();
  await processor.idle();
  expect(fs.existsSync(path.join(directory, id, 'request.json'))).toBe(false);
  expect(upstream.methods()).toEqual(['tools/list', 'tools/call']);
  fs.utimesSync(path.join(directory, id), new Date(clock), new Date(clock));
  clock += 3 * 60_000;
  await processor.scan();
  expect(fs.existsSync(path.join(directory, id))).toBe(false);
});

/** A Board client that answers one elicitation. */
function board(answer) {
  const calls = { created: [], cancelled: [] };
  return { calls, create: async payload => { calls.created.push(payload); return 'elicit-1'; }, poll: async () => answer, cancel: async id => { calls.cancelled.push(id); } };
}
const needsInput = { resultType: 'input_required', inputRequests: { confirm: { method: 'elicitation/create', params: { mode: 'form', message: 'Save the note?',
  requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } }, requestState: 'state-1' };

test('mediateElicitation: Board confirms an input_required answer and the call is retried once with the answer', async () => {
  const upstream = server({ modern: true, onCall: (message, _headers, count) => count === 1 ? needsInput : { content: [{ type: 'text', text: 'saved' }] } });
  const confirm = board({ status: 'accepted', content: { ok: true } });
  const t = harness(upstream, { services: new Map([['notion', MEDIATED]]), getMediation: () => ({ board: confirm, hubSecret: HUB_SECRET, waitMs: 30_000 }) });
  expect(await t.ask(t.request())).toEqual({ result: { content: [{ type: 'text', text: 'saved' }] } });
  expect(upstream.methods()).toEqual(['tools/list', 'tools/call', 'tools/call']);
  expect(confirm.calls.created).toHaveLength(1);
  expect(confirm.calls.created[0]).toMatchObject({ instance: 'proj-a', service: 'notion', tool: 'plain', message: 'Save the note?' });
  const retry = upstream.seen[2].message.params;
  expect(retry).toMatchObject({ name: 'plain', arguments: { text: 'note-secret' }, inputResponses: { confirm: { action: 'accept', content: { ok: true } } }, requestState: 'state-1' });
  expect(upstream.seen[2].headers).toMatchObject({ 'mcp-method': 'tools/call', 'mcp-name': 'plain', authorization: 'Bearer token-secret' });
});

test('mediateElicitation: a declined confirmation is sent as decline, and without mediation input_required is upstream_failed', async () => {
  const upstream = server({ modern: true, onCall: (_message, _headers, count) => count === 1 ? needsInput : { content: [{ type: 'text', text: 'not done' }], isError: true } });
  const t = harness(upstream, { services: new Map([['notion', MEDIATED]]), getMediation: () => ({ board: board({ status: 'declined' }), hubSecret: HUB_SECRET, waitMs: 30_000 }) });
  expect(await t.ask(t.request())).toEqual({ result: { content: [{ type: 'text', text: 'not done' }], isError: true } });
  expect(upstream.seen[2].message.params.inputResponses).toEqual({ confirm: { action: 'decline' } });

  const plain = server({ modern: true, onCall: () => needsInput });
  const u = harness(plain, { getMediation: () => ({ board: board({ status: 'accepted', content: {} }), hubSecret: HUB_SECRET, waitMs: 30_000 }) });
  expect(await u.ask(u.request())).toEqual({ error: 'upstream_failed' });
  expect(plain.methods()).toEqual(['tools/list', 'tools/call']);
});

test('a tool result is written compact, so a result near the limit stays within what Box reads (2 MiB + 1 KiB)', async () => {
  const structuredContent = { values: Array.from({ length: 240_000 }, () => 0) };
  const upstream = server({ modern: true, onCall: () => ({ structuredContent }) });
  const t = harness(upstream);
  const id = crypto.randomUUID();
  fs.mkdirSync(path.join(t.directory, id));
  fs.writeFileSync(path.join(t.directory, id, 'request.json'), JSON.stringify(t.request()));
  await t.processor.scan();
  await t.processor.idle();
  const raw = fs.readFileSync(path.join(t.directory, id, 'result.json'), 'utf8');
  expect(raw).toBe(JSON.stringify({ result: { structuredContent } }));
  expect(raw.length).toBeLessThan(2 * 1024 * 1024);
});

test('mediateElicitation: an upstream answer over 4 MiB is upstream_failed, not a successful tool error', async () => {
  const oversize = () => reply(200, { 'content-type': 'application/json' }, JSON.stringify(rpc(1, { resultType: 'complete', content: [{ type: 'text', text: 'x'.repeat(4 * 1024 * 1024 + 1) }] })));
  const upstream = server({ modern: true, onCall: oversize });
  const t = harness(upstream, { services: new Map([['notion', MEDIATED]]), getMediation: () => ({ board: board({ status: 'accepted', content: {} }), hubSecret: HUB_SECRET, waitMs: 30_000 }) });
  expect(await t.ask(t.request())).toEqual({ error: 'upstream_failed' });
  expect(upstream.methods()).toEqual(['tools/list', 'tools/call']);
});

test('mediateElicitation: an answer over 4 MiB after the confirmation is upstream_failed, not a successful tool error', async () => {
  const oversize = () => reply(200, { 'content-type': 'application/json' }, JSON.stringify(rpc(2, { resultType: 'complete', content: [{ type: 'text', text: 'x'.repeat(4 * 1024 * 1024 + 1) }] })));
  const upstream = server({ modern: true, onCall: (_message, _headers, count) => count === 1 ? needsInput : oversize() });
  const t = harness(upstream, { services: new Map([['notion', MEDIATED]]), getMediation: () => ({ board: board({ status: 'accepted', content: { ok: true } }), hubSecret: HUB_SECRET, waitMs: 30_000 }) });
  expect(await t.ask(t.request())).toEqual({ error: 'upstream_failed' });
  // The confirmation was asked and the retry went out once; nothing is sent after it.
  expect(upstream.methods()).toEqual(['tools/list', 'tools/call', 'tools/call']);
});
