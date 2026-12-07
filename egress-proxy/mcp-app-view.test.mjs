import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { startApiRelay } from './api-relay/api-relay.mjs';
import { createMcpAppViewProcessor, sanitizeCsp } from './api-relay/mcp-app-view.mjs';
import { validateMcpOAuthConfig } from './api-relay/mcp-oauth.mjs';
import { canonicalArguments, createAppResultStore, createReplyCapture, teeReplyResult } from './api-relay/mcp-app-results.mjs';

const MIME = 'text/html;profile=mcp-app';
const SERVICE = validateMcpOAuthConfig('notion', { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp?workspace=w1', projects: ['proj-a'] });

const tmp = [];
const tempDir = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-app-view-test-')); tmp.push(dir); return dir; };
afterEach(() => { for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const reply = (statusCode, headers, body = '') => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
const json = (body, headers = {}) => reply(200, { 'content-type': 'application/json', ...headers }, JSON.stringify(body));
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });

const html = '<html><body>view</body></html>';
const viewItem = (extra = {}) => ({ uri: 'ui://notes/view', mimeType: MIME, text: html, ...extra });

/** A recording MCP server; `tools` and `contents` shape its answers, `override` replaces any HTTP exchange. */
function upstream({ tools = [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }], contents = [viewItem()], pages, override } = {}) {
  const seen = [];
  const send = async (host, target, method, headers, body) => {
    const message = body ? JSON.parse(body.toString()) : undefined;
    seen.push({ host, target, method, headers: { ...headers }, message });
    const replaced = await override?.(message, seen.length, method);
    if (replaced) return replaced;
    if (method === 'DELETE') return reply(200, {});
    if (message.method === 'initialize') return json(rpc(message.id, { protocolVersion: '2025-06-18', capabilities: {} }), { 'mcp-session-id': 'session-1' });
    if (message.method === 'notifications/initialized') return reply(202, {});
    if (message.method === 'tools/list') {
      const page = pages ? pages[message.params.cursor ?? 0] : { tools };
      return json(rpc(message.id, page));
    }
    if (message.method === 'resources/read') return json(rpc(message.id, { contents }));
    return json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
  };
  return { send, seen, methods: () => seen.map(call => call.message?.method ?? call.method) };
}

const MODERN = '2026-07-28';
const modernError = (code, status = 400) => reply(status, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message: 'x', data: { supported: [MODERN] } } }));
const decodeHeader = value => /^=\?base64\?(.*)\?=$/.exec(value) ? Buffer.from(/^=\?base64\?(.*)\?=$/.exec(value)[1], 'base64').toString('utf8') : value;

/** A modern-only server: rejects `initialize`, checks the era headers against `_meta` and the body, answers with `resultType`. */
function modernServer({ tools = [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }], contents = [viewItem()], resultType = 'complete', refuse } = {}) {
  const server = upstream({ override: (message, _count, method) => {
    const { headers } = server.seen.at(-1);
    if (method === 'DELETE') return reply(405, {});
    if (refuse !== undefined) return modernError(refuse);
    if (message.method === 'initialize') return modernError(-32022);
    const meta = message.params?._meta ?? {};
    const named = message.method === 'resources/read' ? decodeHeader(headers['mcp-name'] ?? '') === message.params.uri : headers['mcp-name'] === undefined;
    if (headers['mcp-protocol-version'] !== MODERN || meta['io.modelcontextprotocol/protocolVersion'] !== MODERN || headers['mcp-method'] !== message.method || !named
      || headers['mcp-session-id'] !== undefined) return modernError(-32020);
    if (message.method === 'tools/list') return json(rpc(message.id, { resultType, tools }));
    return json(rpc(message.id, { resultType, contents }));
  } });
  return server;
}

/** A legacy sessionful server: refuses any request without a session with 400 / -32000. */
function sessionServer(options) {
  const server = upstream({ ...options, override: (message, _count, method) => {
    const { headers } = server.seen.at(-1);
    if (method !== 'DELETE' && message.method !== 'initialize' && !headers['mcp-session-id']) {
      return reply(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }));
    }
    return undefined;
  } });
  return server;
}

function harness(server, { auth = async () => ({ headers: { authorization: 'Bearer token-a' } }), timeoutMs = 2000, services = new Map([['notion', SERVICE]]), now } = {}) {
  const accountsDir = tempDir();
  const authCalls = [];
  const logs = [];
  const processor = createMcpAppViewProcessor({ accountsDir, getServices: () => services, send: server.send, timeoutMs, log: line => logs.push(line), ...(now && { now }),
    getMcpAuth: (service, project, options) => { authCalls.push({ service, project, ...options }); return auth(service, project, options); } });
  const directory = path.join(accountsDir, 'mcp', 'app-views');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  /** Writes a request like Box and waits for the relay's result. */
  const ask = async (request, id = crypto.randomUUID()) => {
    fs.mkdirSync(path.join(directory, id));
    fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify(request), { mode: 0o600 });
    await processor.scan();
    await processor.idle();
    return JSON.parse(fs.readFileSync(path.join(directory, id, 'result.json'), 'utf8'));
  };
  return { processor, directory, ask, authCalls, logs, request: (tool = 'show', extra = {}) => ({ service: 'notion', project: 'proj-a', tool, ...extra }) };
}

test('a tool with a view returns the HTML and a validated csp through the four allowed methods, then closes the session', async () => {
  const server = upstream({ contents: [viewItem({ _meta: { ui: { prefersBorder: true, csp: {
    connectDomains: ['https://api.example.com', 'javascript:alert(1)', 'https://x.example.com/path', 42],
    resourceDomains: ['https://*.cdn.example.com:8443', 'wss://live.example.com'], frameDomains: 'https://nope.example.com',
    baseUriDomains: Array.from({ length: 30 }, (_, index) => `https://h${index}.example.com`), scriptSrc: ['https://evil.example.com'] } } } })] });
  const t = harness(server);
  const result = await t.ask(t.request());
  expect(result.view).toEqual({ resourceUri: 'ui://notes/view', mimeType: MIME, html, prefersBorder: true, csp: {
    connectDomains: ['https://api.example.com'], resourceDomains: ['https://*.cdn.example.com:8443', 'wss://live.example.com'], frameDomains: [],
    baseUriDomains: Array.from({ length: 20 }, (_, index) => `https://h${index}.example.com`) } });
  // The first tools/list is the modern probe; this stub answers it without resultType, so the legacy path runs.
  expect(server.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list', 'resources/read', 'DELETE']);
  const [, initialize, , , read, close] = server.seen;
  expect(initialize.message.params).toMatchObject({ clientInfo: { name: 'carapa-board' },
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MIME] } } } });
  expect(read.message.params).toEqual({ uri: 'ui://notes/view' });
  expect(server.seen.every(call => call.host === 'mcp.example.com' && call.target === '/mcp?workspace=w1' && call.headers.authorization === 'Bearer token-a')).toBe(true);
  expect(server.seen.slice(2).every(call => call.headers['mcp-session-id'] === 'session-1')).toBe(true);
  expect(close.method).toBe('DELETE');
  expect(fs.statSync(path.join(t.directory, fs.readdirSync(t.directory)[0], 'result.json')).mode & 0o777).toBe(0o600);
  // One log line, without HTML or tokens.
  expect(t.logs.length).toBe(1);
  expect(t.logs[0]).toContain('"outcome":"ok"');
  expect(t.logs[0]).not.toContain('token-a');
  expect(t.logs[0]).not.toContain('<html>');
});

test('the older flat ui/resourceUri key works, a view without prefersBorder or csp gives nulls, a blob is decoded, SSE answers are read', async () => {
  const server = upstream({ tools: [{ name: 'show', _meta: { 'ui/resourceUri': 'ui://notes/view' } }], contents: [{ uri: 'ui://notes/view', mimeType: MIME,
    blob: Buffer.from(html).toString('base64') }],
  override: message => message?.method === 'tools/list'
    ? reply(200, { 'content-type': 'text/event-stream' }, `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: ${JSON.stringify(rpc(message.id,
      { tools: [{ name: 'show', _meta: { 'ui/resourceUri': 'ui://notes/view' } }] }))}\n\n`) : undefined });
  const t = harness(server);
  expect((await t.ask(t.request())).view).toEqual({ resourceUri: 'ui://notes/view', mimeType: MIME, html, prefersBorder: null, csp: null });
});

test('an unknown tool, a tool without a view and a non-ui:// address give view null and never reach resources/read', async () => {
  for (const [tools, tool] of [
    [[{ name: 'other', _meta: { ui: { resourceUri: 'ui://notes/view' } } }], 'show'],
    [[{ name: 'show' }], 'show'],
    [[{ name: 'show', _meta: { ui: { resourceUri: 'https://evil.example.com/view' } } }], 'show'],
    [[{ name: 'show', _meta: { ui: { resourceUri: 'ui://' + 'a'.repeat(1030) } } }], 'show'],
    [[{ name: 'Show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }], 'show'],
  ]) {
    const server = upstream({ tools });
    const t = harness(server);
    expect(await t.ask(t.request(tool))).toEqual({ view: null });
    expect(server.methods()).not.toContain('resources/read');
  }
});

test('tools/list follows nextCursor for at most 10 pages', async () => {
  const pages = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [index === 0 ? 0 : `c${index}`,
    { tools: [{ name: `t${index}` }, ...(index === 11 ? [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] : [])], nextCursor: `c${index + 1}` }]));
  const server = upstream({ pages });
  const t = harness(server);
  expect(await t.ask(t.request('show'))).toEqual({ view: null });
  // The discarded modern probe plus the 10 legacy pages.
  expect(server.methods().filter(method => method === 'tools/list').length).toBe(11);
  const near = upstream({ pages: { 0: { tools: [], nextCursor: 'c1' }, c1: { tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] } } });
  expect((await harness(near).ask(harness(near).request('show'))).view?.html).toBe(html);
});

test('a wrong mime type, two items, an oversized view, bad base64, an upstream error and a too-large response each fail with upstream_failed', async () => {
  const cases = {
    mime: { contents: [viewItem({ mimeType: 'text/html' })] },
    two: { contents: [viewItem(), viewItem()] },
    oversized: { contents: [viewItem({ text: 'x'.repeat(512 * 1024 + 1) })] },
    blob: { contents: [{ mimeType: MIME, blob: '@@not base64@@' }] },
    none: { contents: [{ mimeType: MIME }] },
    rpcError: { override: message => message?.method === 'resources/read' ? json({ jsonrpc: '2.0', id: message.id, error: { code: -32002, message: 'secret upstream text' } }) : undefined },
    httpError: { override: message => message?.method === 'tools/list' ? reply(500, {}, 'boom') : undefined },
    huge: { override: message => message?.method === 'tools/list' ? reply(200, { 'content-type': 'application/json' }, ' '.repeat(4 * 1024 * 1024 + 1)) : undefined },
    hugeStream: { override: message => message?.method === 'tools/list' ? reply(200, { 'content-type': 'text/event-stream' }, ': ' + 'x'.repeat(4 * 1024 * 1024 + 1)) : undefined },
    notJson: { override: message => message?.method === 'tools/list' ? reply(200, { 'content-type': 'application/json' }, '<html>') : undefined },
  };
  for (const [name, options] of Object.entries(cases)) {
    const t = harness(upstream(options));
    const result = await t.ask(t.request());
    expect([name, result]).toEqual([name, { error: 'upstream_failed' }]);
    expect(JSON.stringify(result)).not.toContain('secret');
  }
});

test('a 401 leads to one forced refresh and a retry; a second 401 is not_connected; no credential is not_connected', async () => {
  let rejected = false;
  const server = upstream({ override: (message, count) => !rejected && count === 1 ? (rejected = true, reply(401, {})) : undefined });
  const t = harness(server, { auth: async (_service, _project, options) => ({ headers: { authorization: options?.force ? 'Bearer fresh' : 'Bearer stale' } }) });
  expect((await t.ask(t.request())).view?.html).toBe(html);
  expect(t.authCalls.map(call => call.force === true)).toEqual([false, true]);
  expect(server.seen.map(call => call.headers.authorization).slice(0, 2)).toEqual(['Bearer stale', 'Bearer fresh']);

  const always = upstream({ override: () => reply(401, {}) });
  const second = harness(always);
  expect(await second.ask(second.request())).toEqual({ error: 'not_connected' });
  expect(second.authCalls.filter(call => call.force).length).toBe(1);
  expect(always.seen.length).toBe(2);

  // The refresh fails after a session was opened: still not_connected, and the session is closed with the last good token.
  const midway = upstream({ override: (message, count) => message?.method === 'tools/list' && count > 2 ? reply(401, {}) : undefined });
  const lost = harness(midway, { auth: async (_service, _project, options) => options?.force ? null : { headers: { authorization: 'Bearer stale' } } });
  expect(await lost.ask(lost.request())).toEqual({ error: 'not_connected' });
  expect(lost.logs[0]).toContain('"outcome":"not_connected"');
  expect(midway.seen.at(-1)).toMatchObject({ method: 'DELETE', headers: { authorization: 'Bearer stale', 'mcp-session-id': 'session-1' } });

  const none = upstream();
  const missing = harness(none, { auth: async () => null });
  expect(await missing.ask(missing.request())).toEqual({ error: 'not_connected' });
  expect(none.seen.length).toBe(0);
});

test('whatever the tool name contains, only tools/list and resources/read (modern) or initialize, notifications/initialized, tools/list and resources/read (legacy) are sent', async () => {
  const server = upstream({ tools: [{ name: 'tools/call', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] });
  const t = harness(server);
  for (const tool of ['tools/call', 'resources/read', '../../x', 'a.b-c_d/e']) await t.ask(t.request(tool));
  const methods = new Set(server.methods());
  expect([...methods].sort()).toEqual(['DELETE', 'initialize', 'notifications/initialized', 'resources/read', 'tools/list']);
  const modern = modernServer({ tools: [{ name: 'tools/call', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] });
  const modernTest = harness(modern);
  for (const tool of ['tools/call', 'resources/read', '../../x', 'a.b-c_d/e']) await modernTest.ask(modernTest.request(tool));
  expect([...new Set(modern.methods())].sort()).toEqual(['resources/read', 'tools/list']);
  // Bad tool names and extra keys are refused by the relay itself, with no upstream call at all.
  const before = server.seen.length;
  for (const request of [t.request('x y'), t.request(''), t.request('a'.repeat(129)), t.request('show', { method: 'tools/call' }), t.request('show', { url: 'https://evil.example.com' }),
    { service: 'notion', project: 'proj-a' }, { service: 'notion', project: 'proj-a', tool: ['show'] }]) {
    expect(await t.ask(request)).toEqual({ error: 'invalid_request' });
  }
  expect(server.seen.length).toBe(before);
});

test('a modern-only server loads the view with only tools/list and resources/read, each with the era headers, _meta and the UI capability, and no session', async () => {
  const server = modernServer();
  const t = harness(server);
  expect((await t.ask(t.request())).view).toEqual({ resourceUri: 'ui://notes/view', mimeType: MIME, html, prefersBorder: null, csp: null });
  expect(server.methods()).toEqual(['tools/list', 'resources/read']);
  const [list, read] = server.seen;
  expect(list.headers).toMatchObject({ 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list', authorization: 'Bearer token-a' });
  expect(read.headers).toMatchObject({ 'mcp-protocol-version': MODERN, 'mcp-method': 'resources/read', 'mcp-name': 'ui://notes/view' });
  expect(list.headers['mcp-name']).toBeUndefined();
  for (const call of server.seen) {
    expect(call.headers['mcp-session-id']).toBeUndefined();
    expect(call.message.params._meta).toEqual({ 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': { name: 'carapa-board', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MIME] } } } });
  }
  expect(t.logs[0]).toContain('"era":"modern"');
});

test('a ui:// address with non-ASCII characters is sent in Mcp-Name as =?base64?...?= and decodes to the body uri', async () => {
  const uri = 'ui://notes/vue-é-日本';
  const server = modernServer({ tools: [{ name: 'show', _meta: { ui: { resourceUri: uri } } }], contents: [viewItem({ uri })] });
  const t = harness(server);
  expect((await t.ask(t.request())).view?.resourceUri).toBe(uri);
  const read = server.seen.find(call => call.message.method === 'resources/read');
  expect(read.headers['mcp-name']).toBe(`=?base64?${Buffer.from(uri).toString('base64')}?=`);
  expect(read.message.params.uri).toBe(uri);
});

test('legacy servers (sessionful with 400 / -32000, stateless without resultType) load through the legacy path, and a second request skips the modern attempt', async () => {
  for (const server of [sessionServer(), upstream()]) {
    const t = harness(server);
    expect((await t.ask(t.request())).view?.html).toBe(html);
    expect(server.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list', 'resources/read', 'DELETE']);
    expect(t.logs[0]).toContain('"era":"legacy"');
    server.seen.length = 0;
    expect((await t.ask(t.request())).view?.html).toBe(html);
    expect(server.methods()).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'resources/read', 'DELETE']);
    expect(t.logs[1]).toContain('"era":"legacy"');
  }
});

test('a modern refusal (-32020, -32021, -32022) or input_required is upstream_failed with no fallback and no cache; a 404 or an empty 400 falls back', async () => {
  for (const code of [-32020, -32021, -32022]) {
    const server = modernServer({ refuse: code });
    const t = harness(server);
    expect([code, await t.ask(t.request())]).toEqual([code, { error: 'upstream_failed' }]);
    expect(server.methods()).toEqual(['tools/list']);
    expect(await t.ask(t.request())).toEqual({ error: 'upstream_failed' });
    expect(server.methods()).toEqual(['tools/list', 'tools/list']);
  }
  const input = modernServer({ resultType: 'input_required' });
  const pending = harness(input);
  expect(await pending.ask(pending.request())).toEqual({ error: 'upstream_failed' });
  expect(input.methods()).toEqual(['tools/list']);
  for (const answer of [() => modernError(-32601, 404), () => reply(400, {}), () => reply(405, {}, 'nope')]) {
    const server = upstream({ override: (message, count) => count === 1 ? answer() : undefined });
    const t = harness(server);
    expect((await t.ask(t.request())).view?.html).toBe(html);
    expect(server.methods()[1]).toBe('initialize');
  }
  // A 5xx on the modern attempt does not fall back.
  const down = upstream({ override: () => reply(503, {}) });
  const failing = harness(down);
  expect(await failing.ask(failing.request())).toEqual({ error: 'upstream_failed' });
  expect(down.methods()).toEqual(['tools/list']);
});

test('a cached modern server that turns legacy is reclassified once; a cached legacy server that turns modern costs one failed attempt', async () => {
  const modern = modernServer();
  const legacy = sessionServer();
  const flip = { legacy: false };
  const t = harness({ send: (...args) => (flip.legacy ? legacy : modern).send(...args) });
  expect((await t.ask(t.request())).view?.html).toBe(html);
  flip.legacy = true;
  expect((await t.ask(t.request())).view?.html).toBe(html);
  expect(legacy.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list', 'resources/read', 'DELETE']);
  legacy.seen.length = 0;
  expect((await t.ask(t.request())).view?.html).toBe(html);
  expect(legacy.methods()[0]).toBe('initialize');
  flip.legacy = false;
  modern.seen.length = 0;
  expect(await t.ask(t.request())).toEqual({ error: 'upstream_failed' });
  expect(modern.methods()).toEqual(['initialize']);
  expect((await t.ask(t.request())).view?.html).toBe(html);
  expect(modern.methods().slice(1)).toEqual(['tools/list', 'resources/read']);
});

test('the era cache expires after an hour', async () => {
  let clock = Date.now();
  const server = upstream();
  const accountsDir = tempDir();
  const processor = createMcpAppViewProcessor({ accountsDir, getServices: () => new Map([['notion', SERVICE]]), send: server.send, now: () => clock, log: () => {},
    getMcpAuth: async () => ({ headers: { authorization: 'Bearer t' } }) });
  const directory = path.join(accountsDir, 'mcp', 'app-views');
  const ask = async () => {
    const id = crypto.randomUUID();
    fs.mkdirSync(path.join(directory, id), { recursive: true });
    fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify({ service: 'notion', project: 'proj-a', tool: 'show' }));
    fs.utimesSync(path.join(directory, id), clock / 1000, clock / 1000);
    await processor.scan();
    await processor.idle();
  };
  await ask();
  server.seen.length = 0;
  clock += 30 * 60_000;
  await ask();
  expect(server.methods()[0]).toBe('initialize');
  server.seen.length = 0;
  clock += 61 * 60_000;
  await ask();
  expect(server.methods()[0]).toBe('tools/list');
});

test('a request for an unlisted project or unknown service is refused by the relay, even when written by hand', async () => {
  const server = upstream();
  const t = harness(server);
  expect(await t.ask(t.request('show', { project: 'proj-b' }))).toEqual({ error: 'unknown_target' });
  expect(await t.ask(t.request('show', { service: 'other' }))).toEqual({ error: 'unknown_target' });
  expect(await t.ask(t.request('show', { service: '__proto__' }))).toEqual({ error: 'unknown_target' });
  expect(server.seen.length).toBe(0);
});

test('a request is read once; symlinks, non-UUID names and non-directories are skipped; old directories are removed', async () => {
  const server = upstream();
  let clock = Date.now();
  const accountsDir = tempDir();
  const processor = createMcpAppViewProcessor({ accountsDir, getServices: () => new Map([['notion', SERVICE]]), send: server.send, now: () => clock, log: () => {},
    getMcpAuth: async () => ({ headers: { authorization: 'Bearer t' } }) });
  const directory = path.join(accountsDir, 'mcp', 'app-views');
  fs.mkdirSync(directory, { recursive: true });
  const write = (id, request) => { fs.mkdirSync(path.join(directory, id)); fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify(request)); };
  const request = { service: 'notion', project: 'proj-a', tool: 'show' };
  const id = crypto.randomUUID();
  write(id, request);
  write('not-a-uuid', request);
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, 'request.json'), JSON.stringify(request));
  fs.symlinkSync(outside, path.join(directory, crypto.randomUUID()));
  fs.writeFileSync(path.join(directory, crypto.randomUUID()), JSON.stringify(request));
  await processor.scan();
  await processor.idle();
  expect(fs.existsSync(path.join(directory, id, 'result.json'))).toBe(true);
  expect(fs.existsSync(path.join(directory, id, 'request.json'))).toBe(false);
  expect(fs.existsSync(path.join(directory, 'not-a-uuid', 'result.json'))).toBe(false);
  expect(fs.existsSync(path.join(outside, 'result.json'))).toBe(false);
  const calls = server.seen.length;
  // The same request file rewritten into a handled directory is not run again.
  fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify(request));
  await processor.scan();
  await processor.idle();
  expect(server.seen.length).toBe(calls);
  clock += 3 * 60_000;
  await processor.scan();
  expect(fs.existsSync(path.join(directory, id))).toBe(false);
  expect(fs.existsSync(path.join(directory, 'not-a-uuid'))).toBe(true);
});

test('a stalled upstream ends with timeout and a fifth parallel request is busy', async () => {
  const stalled = () => new Promise(() => {});
  const t = harness(upstream({ override: message => message?.method === 'initialize' ? stalled() : undefined }), { timeoutMs: 300 });
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
  for (const id of ids) {
    fs.mkdirSync(path.join(t.directory, id));
    fs.writeFileSync(path.join(t.directory, id, 'request.json'), JSON.stringify(t.request()));
  }
  await t.processor.scan();
  await t.processor.idle();
  const results = ids.map(id => JSON.parse(fs.readFileSync(path.join(t.directory, id, 'result.json'), 'utf8')).error);
  expect(results.filter(error => error === 'timeout').length).toBe(4);
  expect(results.filter(error => error === 'busy').length).toBe(1);
});

test('sanitizeCsp keeps only the four lists and null for a missing csp', () => {
  expect(sanitizeCsp(undefined)).toBeNull();
  expect(sanitizeCsp([])).toBeNull();
  expect(sanitizeCsp({ connectDomains: ['http://a.example.com', 'ftp://a.example.com', 'https://a b.example.com'] }))
    .toEqual({ connectDomains: ['http://a.example.com'], resourceDomains: [], frameDomains: [], baseUriDomains: [] });
});

test('the relay serves app-view requests: a listed project without a credential is not_connected, an unlisted one unknown_target', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    notion: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['proj-a'] } } }));
  const sent = [];
  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients, env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts },
    externalRequest: async (...args) => { sent.push(args); return reply(200, {}); } });
  if (!relay.server.listening) await once(relay.server, 'listening');
  try {
    const directory = path.join(accounts, 'mcp', 'app-views');
    const results = [];
    for (const project of ['proj-a', 'proj-b']) {
      const id = crypto.randomUUID();
      fs.mkdirSync(path.join(directory, id), { recursive: true });
      fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify({ service: 'notion', project, tool: 'show' }));
      await relay.mcpAppViews.scan();
      await relay.mcpAppViews.idle();
      results.push(JSON.parse(fs.readFileSync(path.join(directory, id, 'result.json'), 'utf8')));
    }
    expect(results).toEqual([{ error: 'not_connected' }, { error: 'unknown_target' }]);
    expect(sent.length).toBe(0);
  } finally { await relay.close(); }
});

test('the relay serves an app-view for a token-login service using its pasted bearer token with zero OAuth requests', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    brain: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['proj-a'], login: 'token' } } }));
  const server = modernServer();
  const oauthCalls = [];
  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients,
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts },
    mcpOAuthRequest: async req => { oauthCalls.push(req); return { status: 500, headers: {}, body: null }; },
    externalRequest: (provider, target, method, headers, body) => server.send(provider.host, target, method, headers, body) });
  if (!relay.server.listening) await once(relay.server, 'listening');
  try {
    const attemptDir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(attemptDir, { recursive: true });
    fs.writeFileSync(path.join(attemptDir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    fs.writeFileSync(path.join(attemptDir, 'callback.json'), JSON.stringify({ value: 'brain-static-token-12345' }));
    await relay.mcpOAuth.scan();
    expect(oauthCalls).toEqual([]);

    const viewDir = path.join(accounts, 'mcp', 'app-views', crypto.randomUUID());
    fs.mkdirSync(viewDir, { recursive: true });
    fs.writeFileSync(path.join(viewDir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a', tool: 'show' }));
    await relay.mcpAppViews.scan();
    await relay.mcpAppViews.idle();
    const result = JSON.parse(fs.readFileSync(path.join(viewDir, 'result.json'), 'utf8'));
    expect(result.view).toEqual({ resourceUri: 'ui://notes/view', mimeType: MIME, html, prefersBorder: null, csp: null });
    expect(server.seen.every(call => call.headers.authorization === 'Bearer brain-static-token-12345')).toBe(true);
  } finally { await relay.close(); }
});

test('a legacy session-bearing token service returning 401 invalidates the token without sending DELETE with the rejected token', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    brain: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['proj-a'], login: 'token' } } }));
  const server = upstream({ override: (message, count, method) => {
    const { headers } = server.seen.at(-1);
    if (method !== 'DELETE' && message?.method !== 'initialize' && !headers['mcp-session-id']) {
      return reply(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }));
    }
    if (message?.method === 'tools/list' && count > 2) return reply(401, {});
    return undefined;
  } });
  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients,
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts },
    externalRequest: (provider, target, method, headers, body) => server.send(provider.host, target, method, headers, body) });
  if (!relay.server.listening) await once(relay.server, 'listening');
  try {
    const attemptDir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(attemptDir, { recursive: true });
    fs.writeFileSync(path.join(attemptDir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    fs.writeFileSync(path.join(attemptDir, 'callback.json'), JSON.stringify({ value: 'brain-session-token-12345' }));
    await relay.mcpOAuth.scan();

    const askView = async () => {
      const viewDir = path.join(accounts, 'mcp', 'app-views', crypto.randomUUID());
      fs.mkdirSync(viewDir, { recursive: true });
      fs.writeFileSync(path.join(viewDir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a', tool: 'show' }));
      await relay.mcpAppViews.scan();
      await relay.mcpAppViews.idle();
      return JSON.parse(fs.readFileSync(path.join(viewDir, 'result.json'), 'utf8'));
    };

    expect(await askView()).toEqual({ error: 'not_connected' });
    // Session opened (initialize + notifications/initialized), tools/list got 401 -> no DELETE resent with rejected token.
    expect(server.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list']);
    expect(relay.mcpOAuth.projectState('brain', 'proj-a')).toBe('loginRequired');

    // Subsequent call answers not_connected without hitting upstream again.
    const callsAt401 = server.seen.length;
    expect(await askView()).toEqual({ error: 'not_connected' });
    expect(server.seen.length).toBe(callsAt401);
  } finally { await relay.close(); }
});

test('concurrent token invalidation stops subsequent app-view sends (resources/read, DELETE, resumed elicitation call) without resending', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    brain: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['proj-a'], login: 'token', mediateElicitation: true } } }));

  const http = await import('node:http');
  let onPoll;
  const board = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/relay/mcp-elicitations') {
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'elicit-1' }));
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/relay/mcp-elicitations/elicit-1')) {
      return void Promise.resolve(onPoll?.()).then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'accepted', content: { ok: true } }));
      });
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise(resolve => board.listen(0, '127.0.0.1', resolve));

  let mode = 'beforeRead';
  let relay;
  const server = upstream({ override: async (message, count, method) => {
    if (mode === 'elicitation') {
      if (message?.method === 'tools/list') {
        return json(rpc(message.id, { resultType: 'complete', tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] }));
      }
      if (message?.method === 'tools/call') {
        return json(rpc(message.id, { resultType: 'input_required', requestState: 'st-1',
          inputRequests: { confirm: { method: 'elicitation/create', params: { message: 'Proceed?', requestedSchema: { type: 'object' } } } } }));
      }
      return undefined;
    }
    const { headers } = server.seen.at(-1);
    if (method !== 'DELETE' && message?.method !== 'initialize' && !headers['mcp-session-id']) {
      return reply(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }));
    }
    if (mode === 'beforeRead' && message?.method === 'tools/list' && count > 2) {
      await relay.mcpOAuth.getMcpAuth('brain', 'proj-a', { force: true });
    }
    if (mode === 'beforeDelete' && message?.method === 'resources/read') {
      await relay.mcpOAuth.getMcpAuth('brain', 'proj-a', { force: true });
    }
    return undefined;
  } });

  relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients,
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts,
      CARAPA_RELAY_HUB_SECRET: 'hub-secret-0123456789', CARAPA_BOARD_URL: `http://127.0.0.1:${board.address().port}` },
    externalRequest: (provider, target, method, headers, body) => server.send(provider.host, target, method, headers, body) });
  if (!relay.server.listening) await once(relay.server, 'listening');

  const connect = async token => {
    const dir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    fs.writeFileSync(path.join(dir, 'callback.json'), JSON.stringify({ value: token }));
    await relay.mcpOAuth.scan();
  };
  const ask = async (parent, request) => {
    const dir = path.join(accounts, 'mcp', parent, crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify(request));
    await relay.mcpAppViews.scan();
    await relay.mcpAppViews.idle();
    return JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  };

  try {
    // 1. Token invalidated right after tools/list -> stops with not_connected, sends neither resources/read nor DELETE.
    await connect('brain-concurrent-token-1');
    mode = 'beforeRead';
    expect(await ask('app-views', { service: 'brain', project: 'proj-a', tool: 'show' })).toEqual({ error: 'not_connected' });
    expect(server.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list']);

    // 2. Token invalidated right after resources/read -> skips DELETE cleanup.
    await connect('brain-concurrent-token-2');
    server.seen.length = 0;
    mode = 'beforeDelete';
    expect((await ask('app-views', { service: 'brain', project: 'proj-a', tool: 'show' })).view?.html).toBe(html);
    expect(server.methods()).not.toContain('DELETE');

    // 3. Token invalidated while waiting for elicitation confirmation -> fails with not_connected and never sends resumed tools/call.
    await connect('brain-concurrent-token-3');
    server.seen.length = 0;
    mode = 'elicitation';
    // Use a separate modern service so the cached legacy era of `brain` does not apply.
    fs.writeFileSync(path.join(clients, 'modern.json'), JSON.stringify({ match: ['other-*'], providers: {}, services: {
      modernBrain: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['proj-a'], login: 'token', mediateElicitation: true } } }));
    relay.reload();
    const modernAttempt = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(modernAttempt, { recursive: true });
    fs.writeFileSync(path.join(modernAttempt, 'request.json'), JSON.stringify({ service: 'modernBrain', project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    fs.writeFileSync(path.join(modernAttempt, 'callback.json'), JSON.stringify({ value: 'brain-concurrent-token-4' }));
    await relay.mcpOAuth.scan();
    onPoll = () => relay.mcpOAuth.getMcpAuth('modernBrain', 'proj-a', { force: true });
    expect(await ask('app-tool-calls', { service: 'modernBrain', project: 'proj-a', viewTool: 'show', tool: 'show', arguments: {} }))
      .toEqual({ error: 'not_connected' });
    expect(server.methods()).toEqual(['tools/list', 'tools/call']);
  } finally {
    await relay.close();
    board.close();
  }
});

test('a 401 on session-closing DELETE invalidates the rejected token (identity-bound) so later calls never resend it', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    brain: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['proj-a'], login: 'token' } } }));
  let onDelete;
  const server = upstream({ override: async (message, _count, method) => {
    const { headers } = server.seen.at(-1);
    if (method === 'DELETE') {
      await onDelete?.();
      return reply(401, {});
    }
    if (message?.method !== 'initialize' && !headers['mcp-session-id']) {
      return reply(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }));
    }
    return undefined;
  } });
  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients,
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts },
    externalRequest: (provider, target, method, headers, body) => server.send(provider.host, target, method, headers, body) });
  if (!relay.server.listening) await once(relay.server, 'listening');

  const connect = async token => {
    const dir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    fs.writeFileSync(path.join(dir, 'callback.json'), JSON.stringify({ value: token }));
    await relay.mcpOAuth.scan();
  };
  const askView = async () => {
    const dir = path.join(accounts, 'mcp', 'app-views', crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a', tool: 'show' }));
    await relay.mcpAppViews.scan();
    await relay.mcpAppViews.idle();
    return JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  };

  try {
    // 1. Preceding requests succeed, DELETE returns 401 -> token invalidated, project loginRequired, next call makes zero upstream requests.
    await connect('brain-delete-401-token-1');
    expect((await askView()).view?.html).toBe(html);
    expect(server.methods()).toContain('DELETE');
    expect(relay.mcpOAuth.projectState('brain', 'proj-a')).toBe('loginRequired');
    const callsAfterDelete401 = server.seen.length;
    expect(await askView()).toEqual({ error: 'not_connected' });
    expect(server.seen.length).toBe(callsAfterDelete401);

    // 2. If a newer token is saved while DELETE with the older token is in flight, the cleanup 401 preserves the newer token.
    await connect('brain-delete-401-token-2');
    onDelete = async () => { onDelete = undefined; await connect('brain-delete-401-token-3'); };
    expect((await askView()).view?.html).toBe(html);
    expect(relay.mcpOAuth.projectState('brain', 'proj-a')).toBe('connected');
    expect(await relay.mcpOAuth.getMcpAuth('brain', 'proj-a')).toEqual({ headers: { authorization: 'Bearer brain-delete-401-token-3' } });
  } finally { await relay.close(); }
});

test('mode change during an in-flight OAuth app-tool-call or legacy app-view stops resumed POST and DELETE from sending the old OAuth credential', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  const mcpUrl = 'https://mcp.example.com/mcp';
  const authHost = 'auth.example.com';
  const writeServices = services => fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services }));
  writeServices({
    modernOAuth: { auth: 'mcp-oauth', url: mcpUrl, projects: ['proj-a'], authHosts: [authHost], mediateElicitation: true },
    legacyOAuth: { auth: 'mcp-oauth', url: mcpUrl, projects: ['proj-a'], authHosts: [authHost] },
  });

  const http = await import('node:http');
  let onPoll;
  const board = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/relay/mcp-elicitations') {
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'elicit-mode-1' }));
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/relay/mcp-elicitations/elicit-mode-1')) {
      return void Promise.resolve(onPoll?.()).then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'accepted', content: { ok: true } }));
      });
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise(resolve => board.listen(0, '127.0.0.1', resolve));

  const oauthNetwork = async req => {
    if (req.method === 'POST' && req.url === mcpUrl) {
      return { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"` }, body: null };
    }
    if (req.url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
      return { status: 200, headers: {}, body: { resource: mcpUrl, authorization_servers: [`https://${authHost}`] } };
    }
    if (req.url === `https://${authHost}/.well-known/oauth-authorization-server`) {
      return { status: 200, headers: {}, body: { issuer: `https://${authHost}`, authorization_endpoint: `https://${authHost}/authorize`,
        token_endpoint: `https://${authHost}/token`, registration_endpoint: `https://${authHost}/register`, code_challenge_methods_supported: ['S256'] } };
    }
    if (req.url === `https://${authHost}/register`) return { status: 201, headers: {}, body: { client_id: 'cid-1' } };
    if (req.url === `https://${authHost}/token`) return { status: 200, headers: {}, body: { access_token: 'oauth-token-1', refresh_token: 'oauth-refresh-1', expires_in: 3600 } };
    return { status: 404, headers: {}, body: null };
  };

  let era = 'modern';
  let onRead;
  const server = upstream({ override: async (message, _count, method) => {
    if (era === 'modern') {
      if (message?.method === 'tools/list') {
        return json(rpc(message.id, { resultType: 'complete', tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] }));
      }
      if (message?.method === 'tools/call') {
        return json(rpc(message.id, { resultType: 'input_required', requestState: 'st-mode',
          inputRequests: { confirm: { method: 'elicitation/create', params: { message: 'Confirm?', requestedSchema: { type: 'object' } } } } }));
      }
      return undefined;
    }
    const { headers } = server.seen.at(-1);
    if (method !== 'DELETE' && message?.method !== 'initialize' && !headers['mcp-session-id']) {
      return reply(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }));
    }
    if (message?.method === 'resources/read') await onRead?.();
    return undefined;
  } });

  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients,
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts,
      CARAPA_RELAY_HUB_SECRET: 'hub-secret-0123456789', CARAPA_BOARD_URL: `http://127.0.0.1:${board.address().port}` },
    mcpOAuthRequest: oauthNetwork,
    externalRequest: (provider, target, method, headers, body) => server.send(provider.host, target, method, headers, body) });
  if (!relay.server.listening) await once(relay.server, 'listening');

  const connectOAuth = async service => {
    const dir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service, project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    const state = new URL(JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).authorizationUrl).searchParams.get('state');
    fs.writeFileSync(path.join(dir, 'callback.json'), JSON.stringify({ value: `http://127.0.0.1:33418/callback?code=c&state=${state}` }));
    await relay.mcpOAuth.scan();
  };
  const ask = async (parent, request) => {
    const dir = path.join(accounts, 'mcp', parent, crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify(request));
    await relay.mcpAppViews.scan();
    await relay.mcpAppViews.idle();
    return JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  };

  try {
    await connectOAuth('modernOAuth');
    await connectOAuth('legacyOAuth');

    // 1. Switch modernOAuth from oauth -> token while awaiting elicitation confirmation: resumed POST is never sent.
    era = 'modern';
    onPoll = () => {
      writeServices({
        modernOAuth: { auth: 'mcp-oauth', url: mcpUrl, projects: ['proj-a'], login: 'token', mediateElicitation: true },
        legacyOAuth: { auth: 'mcp-oauth', url: mcpUrl, projects: ['proj-a'], authHosts: [authHost] },
      });
      relay.reload();
    };
    expect(await ask('app-tool-calls', { service: 'modernOAuth', project: 'proj-a', viewTool: 'show', tool: 'show', arguments: {} }))
      .toEqual({ error: 'not_connected' });
    expect(server.methods()).toEqual(['tools/list', 'tools/call']);

    // 2. Switch legacyOAuth from oauth -> token right after resources/read: session DELETE is never sent with the old OAuth credential.
    era = 'legacy';
    server.seen.length = 0;
    onRead = () => {
      writeServices({
        modernOAuth: { auth: 'mcp-oauth', url: mcpUrl, projects: ['proj-a'], login: 'token', mediateElicitation: true },
        legacyOAuth: { auth: 'mcp-oauth', url: mcpUrl, projects: ['proj-a'], login: 'token' },
      });
      relay.reload();
    };
    expect((await ask('app-views', { service: 'legacyOAuth', project: 'proj-a', tool: 'show' })).view?.html).toBe(html);
    expect(server.methods()).not.toContain('DELETE');
  } finally {
    await relay.close();
    board.close();
  }
});

test('replacing a token service URL and re-logging in mid-view aborts the in-flight exchange and never sends the new bearer to the old host', async () => {
  const accounts = tempDir();
  const clients = tempDir();
  const oldUrl = 'https://old.example.com/mcp';
  const newUrl = 'https://new.example.com/mcp';
  const writeBrain = url => fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    brain: { auth: 'mcp-oauth', url, projects: ['proj-a'], login: 'token' } } }));
  writeBrain(oldUrl);

  let onToolsList;
  let onRead;
  const server = upstream({ override: async (message, count, method) => {
    const { headers } = server.seen.at(-1);
    if (method !== 'DELETE' && message?.method !== 'initialize' && !headers['mcp-session-id']) {
      return reply(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }));
    }
    if (message?.method === 'tools/list' && count > 2) await onToolsList?.();
    if (message?.method === 'resources/read') await onRead?.();
    return undefined;
  } });

  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients,
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts },
    externalRequest: (provider, target, method, headers, body) => server.send(provider.host, target, method, headers, body) });
  if (!relay.server.listening) await once(relay.server, 'listening');

  const connect = async token => {
    const dir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a' }));
    await relay.mcpOAuth.scan();
    fs.writeFileSync(path.join(dir, 'callback.json'), JSON.stringify({ value: token }));
    await relay.mcpOAuth.scan();
  };
  const askView = async () => {
    const dir = path.join(accounts, 'mcp', 'app-views', crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service: 'brain', project: 'proj-a', tool: 'show' }));
    await relay.mcpAppViews.scan();
    await relay.mcpAppViews.idle();
    return JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  };

  try {
    // 1. URL changes + new token saved between tools/list and resources/read -> aborts with not_connected; old host never sees new token and no DELETE is sent.
    await connect('old-endpoint-token-1');
    onToolsList = async () => {
      onToolsList = undefined;
      writeBrain(newUrl);
      relay.reload();
      await connect('new-endpoint-token-1');
    };
    expect(await askView()).toEqual({ error: 'not_connected' });
    expect(server.methods()).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list']);
    expect(server.seen.filter(call => call.host === 'old.example.com').every(call => call.headers.authorization === 'Bearer old-endpoint-token-1')).toBe(true);
    expect(JSON.stringify(server.seen)).not.toContain('new-endpoint-token-1');
    // The new endpoint's credential stays connected and serves subsequent views on new.example.com.
    expect(relay.mcpOAuth.projectState('brain', 'proj-a')).toBe('connected');

    // 2. URL changes + new token saved right after resources/read -> DELETE cleanup is skipped so old host never receives the new token.
    server.seen.length = 0;
    onRead = async () => {
      onRead = undefined;
      writeBrain('https://third.example.com/mcp');
      relay.reload();
      await connect('third-endpoint-token-1');
    };
    expect((await askView()).view?.html).toBe(html);
    expect(server.methods()).not.toContain('DELETE');
    expect(server.seen.every(call => call.host === 'new.example.com' && call.headers.authorization === 'Bearer new-endpoint-token-1')).toBe(true);
    expect(JSON.stringify(server.seen)).not.toContain('third-endpoint-token-1');
    expect(relay.mcpOAuth.projectState('brain', 'proj-a')).toBe('connected');
  } finally { await relay.close(); }
});

const kept = { content: [{ type: 'text', text: 'rows' }], structuredContent: { rows: [1, 2] }, _meta: { k: 'v' } };
const keepCall = (tool = 'show', result = kept, extra = {}) => ({ service: 'notion', project: 'proj-a', tool, arguments: { b: [{ y: 1, x: 2 }], a: 1 }, result, ...extra });

test('a result is kept only for a view tool of a listed service, found with the same arguments in any key order, and a request without arguments stays as before', async () => {
  const server = modernServer({ tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }, { name: 'plain' }] });
  const t = harness(server);
  expect(await t.processor.keepResult(keepCall('plain'))).toBe(false);
  expect(await t.processor.keepResult(keepCall('show', kept, { project: 'proj-b' }))).toBe(false);
  expect(await t.processor.keepResult(keepCall('show'))).toBe(true);
  // One listing answered both tools and is cached for 2 minutes.
  expect(server.methods().filter(method => method === 'tools/list')).toHaveLength(1);
  const view = (await t.ask(t.request())).view;
  expect(await t.ask(t.request())).toEqual({ view });
  expect(await t.ask(t.request('show', { arguments: { a: 1, b: [{ x: 2, y: 1 }] } }))).toEqual({ view, toolResult: kept });
  expect(await t.ask(t.request('show', { arguments: { a: 1, b: [{ x: 2, y: 2 }] } }))).toEqual({ view });
  expect(await t.ask(t.request('show', { arguments: {} }))).toEqual({ view });
  for (const bad of [null, [], 'x', 5]) expect(await t.ask(t.request('show', { arguments: bad }))).toEqual({ error: 'invalid_request' });
});

test('a kept result of 2 MiB comes back next to a view in one answer; a result over 2 MiB is not kept', async () => {
  const t = harness(modernServer());
  const nearLimit = { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024 - 200) }] };
  expect(await t.processor.keepResult(keepCall('show', { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] }))).toBe(false);
  expect(await t.processor.keepResult(keepCall('show', nearLimit))).toBe(true);
  const answer = await t.ask(t.request('show', { arguments: keepCall().arguments }));
  expect(answer.toolResult).toEqual(nearLimit);
  expect(answer.view.html).toBe(html);
});

test('a dense kept result is written compact, so the result file stays within the size the reader in Box accepts', async () => {
  const t = harness(modernServer());
  const dense = { structuredContent: { rows: Array(400_000).fill(0) } };
  expect(await t.processor.keepResult(keepCall('show', dense))).toBe(true);
  const answer = await t.ask(t.request('show', { arguments: keepCall().arguments }));
  expect(answer.toolResult).toEqual(dense);
  const file = path.join(t.directory, fs.readdirSync(t.directory)[0], 'result.json');
  // Box refuses a result file above 4 MiB + 64 KiB; indented JSON of this result is 4.4 MB.
  expect(fs.statSync(file).size).toBe(Buffer.byteLength(JSON.stringify(answer)));
  expect(fs.statSync(file).size).toBeLessThan(4 * 1024 * 1024 + 64 * 1024);
});

test('the result store expires entries after 24 h, drops the oldest kept result beyond 28 MiB and lets a newer result replace the same call', () => {
  let clock = 0;
  const store = createAppResultStore({ now: () => clock });
  const keep = (service, project, tool, toolArguments, result) => !!store.hold(service, project, tool, toolArguments, result, { confirmed: true });
  const big = tag => ({ tag, text: 'x'.repeat(1.5 * 1024 * 1024) });
  expect(keep('s', 'p', 'tool', { n: 0 }, { v: 1 })).toBe(true);
  expect(keep('s', 'p', 'tool', { n: 0 }, { v: 2 })).toBe(true);
  expect(store.find('s', 'p', 'tool', { n: 0 })).toEqual({ v: 2 });
  expect(store.find('s', 'q', 'tool', { n: 0 })).toBeUndefined();
  clock = 24 * 60 * 60_000 - 1;
  expect(store.find('s', 'p', 'tool', { n: 0 })).toEqual({ v: 2 });
  clock = 24 * 60 * 60_000;
  expect(store.find('s', 'p', 'tool', { n: 0 })).toBeUndefined();
  // 22 entries of ~1.5 MiB are 33 MiB; 28 MiB are kept, so the oldest four are gone.
  for (let n = 0; n < 22; n++) { clock += 1; keep('s', 'p', 'big', { n }, big(n)); }
  expect(store.find('s', 'p', 'big', { n: 0 })).toBeUndefined();
  expect(store.find('s', 'p', 'big', { n: 3 })).toBeUndefined();
  expect(store.find('s', 'p', 'big', { n: 4 })?.tag).toBe(4);
  expect(store.find('s', 'p', 'big', { n: 21 })?.tag).toBe(21);
});

test('results waiting for their view check count toward the 32 MiB, are never found before they are confirmed, and an older one cannot replace a newer one', () => {
  const store = createAppResultStore();
  const big = { text: 'x'.repeat(1.5 * 1024 * 1024) };
  const waiting = Array.from({ length: 40 }, (_, n) => store.hold('s', 'p', 'tool', { n }, big));
  // 40 x 1.5 MiB waiting are held back to the 4 MiB pool: the oldest waiting ones are gone, the newest stay.
  expect(waiting[0].confirm()).toBe(false);
  expect(waiting[39].confirm()).toBe(true);
  expect(store.find('s', 'p', 'tool', { n: 38 })).toBeUndefined();
  const older = store.hold('s', 'p', 'tool', { k: 1 }, { v: 'older' });
  const newer = store.hold('s', 'p', 'tool', { k: 1 }, { v: 'newer' });
  expect(newer.confirm()).toBe(true);
  expect(older.confirm()).toBe(false);
  older.discard();
  expect(store.find('s', 'p', 'tool', { k: 1 })).toEqual({ v: 'newer' });
});

test('a reply that arrives while an older reply of the same call is still waiting for its view check wins', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // Legacy server: the older check ends with the session DELETE, which this server holds back.
  const server = upstream({ override: (message, _count, method) => method === 'DELETE' ? gate.then(() => reply(200, {})) : undefined });
  const t = harness(server);
  const older = t.processor.keepResult(keepCall('show', { content: [{ type: 'text', text: 'older' }] }));
  while (!server.methods().includes('resources/read') && !server.methods().includes('DELETE')) await new Promise(resolve => setTimeout(resolve, 5));
  // The view check already knows the tool; the newer reply is kept at once while the older one still waits.
  expect(await t.processor.keepResult(keepCall('show', { content: [{ type: 'text', text: 'newer' }] }))).toBe(true);
  release();
  expect(await older).toBe(false);
  expect((await t.ask(t.request('show', { arguments: keepCall().arguments }))).toolResult).toEqual({ content: [{ type: 'text', text: 'newer' }] });
});

test('a result of a tool without a view never pushes a kept view result out of a full store', async () => {
  const t = harness(modernServer({ tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }, { name: 'plain' }] }));
  const result = n => ({ content: [{ type: 'text', text: String(n).padEnd(2 * 1024 * 1024 - 1024, 'x') }] });
  // 14 results of ~2 MiB fill the 28 MiB the store keeps.
  for (let n = 0; n < 14; n++) expect(await t.processor.keepResult(keepCall('show', result(n), { arguments: { n } }))).toBe(true);
  // Neither the first call of an unknown tool nor later calls of it take anything away.
  for (let n = 0; n < 2; n++) expect(await t.processor.keepResult(keepCall('plain', result(99), { arguments: { n } }))).toBe(false);
  const oldest = await t.ask(t.request('show', { arguments: { n: 0 } }));
  expect(oldest.toolResult).toEqual(result(0));
});

test('a new result of a tool whose declaration is unknown is kept when the store is full: the oldest kept result goes instead', async () => {
  let clock = 1_000_000;
  const t = harness(modernServer({ tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://notes/view' } } }] }), { now: () => clock });
  const result = n => ({ content: [{ type: 'text', text: String(n).padEnd(2 * 1024 * 1024 - 1024, 'x') }] });
  for (let n = 0; n < 14; n++) expect(await t.processor.keepResult(keepCall('show', result(n), { arguments: { n } }))).toBe(true);
  // The declaration cache (2 minutes) has expired, so the next result waits for a new listing.
  clock += 3 * 60_000;
  const fresh = { content: [{ type: 'text', text: 'y'.repeat(1024 * 1024) }] };
  expect(await t.processor.keepResult(keepCall('show', fresh, { arguments: { n: 'fresh' } }))).toBe(true);
  expect((await t.ask(t.request('show', { arguments: { n: 'fresh' } }))).toolResult).toEqual(fresh);
  expect((await t.ask(t.request('show', { arguments: { n: 0 } }))).toolResult).toBeUndefined();
  expect((await t.ask(t.request('show', { arguments: { n: 13 } }))).toolResult).toEqual(result(13));
});

test('a listing of more than 500 view tools answers for every tool, whatever the declaration cache still holds', async () => {
  const tools = Array.from({ length: 501 }, (_, n) => ({ name: `tool${n}`, _meta: { ui: { resourceUri: `ui://notes/v${n}` } } }));
  const server = modernServer({ tools });
  const t = harness(server);
  expect(await t.processor.keepResult(keepCall('tool0', kept))).toBe(true);
  expect(await t.processor.keepResult(keepCall('tool500', kept))).toBe(true);
  expect(await t.processor.keepResult(keepCall('missing', kept))).toBe(false);
  // The first listing (the cache holds 500 tools, so it dropped tool0 again) and the one for the unknown name.
  expect(server.methods().filter(method => method === 'tools/list')).toHaveLength(2);
});

test('first results of several view tools of one service share one tools/list; more services than listing slots wait their turn and lose nothing', async () => {
  const tools = Array.from({ length: 5 }, (_, n) => ({ name: `tool${n}`, _meta: { ui: { resourceUri: `ui://notes/v${n}` } } }));
  const single = modernServer({ tools });
  const one = harness(single);
  const kept = await Promise.all(tools.map((tool, n) => one.processor.keepResult(keepCall(tool.name, { n }))));
  expect(kept).toEqual([true, true, true, true, true]);
  expect(single.methods().filter(method => method === 'tools/list')).toHaveLength(1);

  // Six services, each needs its own listing; the legacy handshake of the first four is held back.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const names = Array.from({ length: 6 }, (_, n) => `svc${n}`);
  const slow = upstream({ tools, override: (message, _count, method) => message?.method === 'initialize' ? gate.then(() => undefined) : undefined });
  const many = harness(slow, { services: new Map(names.map(name => [name, SERVICE])) });
  const all = Promise.all(names.map((service, n) => many.processor.keepResult(keepCall('tool0', { n }, { service }))));
  while (slow.methods().filter(method => method === 'initialize').length < 4) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 50));
  // Only four listings run; the other two wait.
  expect(slow.methods().filter(method => method === 'initialize')).toHaveLength(4);
  release();
  expect(await all).toEqual([true, true, true, true, true, true]);
});

test('replaced or evicted results held for a view check give their memory back', () => {
  const store = createAppResultStore();
  const result = { text: 'x'.repeat(1.5 * 1024 * 1024) };
  Bun.gc(true);
  const before = process.memoryUsage().heapUsed + process.memoryUsage().external;
  // 80 replies of one call wait for a check: the handles stay referenced, only the newest result may stay in memory.
  const handles = Array.from({ length: 80 }, () => store.hold('s', 'p', 'tool', { n: 1 }, { text: result.text + Math.random() }));
  Bun.gc(true);
  const grown = process.memoryUsage().heapUsed + process.memoryUsage().external - before;
  expect(handles.slice(0, 79).every(handle => !handle.confirm())).toBe(true);
  expect(grown).toBeLessThan(32 * 1024 * 1024);
});

test('arguments are canonical JSON with sorted keys, and a deeply nested value has no key', () => {
  expect(canonicalArguments(JSON.parse('{"b":[{"z":1,"y":null}],"a":"x","__proto__":1}'))).toBe('{"__proto__":1,"a":"x","b":[{"y":null,"z":1}]}');
  let deep = {};
  for (let level = 0; level < 200; level++) deep = { next: deep };
  expect(() => canonicalArguments(deep)).toThrow();
  const store = createAppResultStore();
  expect(store.hold('s', 'p', 't', deep, { v: 1 })).toBeNull();
  expect(store.hold('s', 'p', 't', [], { v: 1 })).toBeNull();
});

test('the reply capture finds the result of its own id across chunk boundaries and ignores errors, isError results, other ids and unreadable replies', () => {
  const stream = (headers, id, chunks) => { const capture = createReplyCapture(headers, id); let found; for (const chunk of chunks) found ??= capture.write(Buffer.from(chunk)); return found ?? capture.end(); };
  const sseHeaders = { 'content-type': 'text/event-stream' };
  const message = (id, result) => `data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\r\n\r\n`;
  const whole = `data: {"jsonrpc":"2.0","method":"ping"}\n\n${message(5, { ok: 1 })}${message(6, { ok: 2 })}`;
  // Split inside an event and inside the blank line.
  for (const cut of [10, 41, whole.indexOf('\r\n\r\n') + 2, whole.length - 3]) expect(stream(sseHeaders, 6, [whole.slice(0, cut), whole.slice(cut)])).toEqual({ ok: 2 });
  expect(stream(sseHeaders, 5, [message(5, { ok: 1, isError: true })])).toBeUndefined();
  expect(stream(sseHeaders, 5, [message(5, { resultType: 'input_required' })])).toBeUndefined();
  expect(stream(sseHeaders, 5, [`data: ${JSON.stringify({ jsonrpc: '2.0', id: 5, error: { code: -1, message: 'x' } })}\n\n`])).toBeUndefined();
  expect(stream(sseHeaders, 9, [whole])).toBeUndefined();
  const json = { 'content-type': 'application/json' };
  expect(stream(json, 5, ['{"jsonrpc":"2.0","id":5,', '"result":{"ok":3}}'])).toEqual({ ok: 3 });
  expect(stream(json, 5, ['not json'])).toBeUndefined();
  expect(stream({ ...json, 'content-encoding': 'gzip' }, 5, ['{"jsonrpc":"2.0","id":5,"result":{"ok":3}}'])).toBeUndefined();
  expect(stream({ 'content-type': 'text/plain' }, 5, ['{"jsonrpc":"2.0","id":5,"result":{"ok":3}}'])).toBeUndefined();
});

test('the reply capture measures a result by its serialized size, not by the formatting of the reply', () => {
  const stream = (headers, id, chunks) => { const capture = createReplyCapture(headers, id); let found; for (const chunk of chunks) found ??= capture.write(Buffer.from(chunk)); return found ?? capture.end(); };
  // 250,000 zeros: 500,032 bytes serialized, 2.75 MB pretty-printed.
  const result = { structuredContent: { rows: new Array(250_000).fill(0), note: 'a  b\n"c" \\' } };
  const pretty = JSON.stringify({ jsonrpc: '2.0', id: 4, result }, null, 2);
  expect(Buffer.byteLength(pretty)).toBeGreaterThan(2 * 1024 * 1024 + 64 * 1024);
  const json = { 'content-type': 'application/json' };
  const sse = { 'content-type': 'text/event-stream' };
  const cut = Math.floor(pretty.length / 3);
  expect(stream(json, 4, [pretty.slice(0, cut), pretty.slice(cut)])).toEqual(result);
  // The same reply as an event whose data lines are the pretty-printed lines, with the break kept between tokens.
  const lines = pretty.split('\n').map(line => `data: ${line}`).join('\r\n');
  expect(stream(sse, 4, [`event: message\r\n${lines.slice(0, cut)}`, `${lines.slice(cut)}\r\n\r\n`])).toEqual(result);
  expect(stream(sse, 4, ['data: {"id":4,"result":{"n":12\n', 'data: 34}}\n\n'])).toBeUndefined();
  // Over 2 MiB serialized: skipped, and the next event is still read.
  const big = JSON.stringify({ jsonrpc: '2.0', id: 4, result: { text: 'x'.repeat(2 * 1024 * 1024 + 70_000) } });
  expect(stream(sse, 4, [`data: ${big}\n\ndata: {"jsonrpc":"2.0","id":4,"result":{"ok":1}}\n\n`])).toEqual({ ok: 1 });
  expect(stream(json, 4, [big])).toBeUndefined();
});

test('the reply capture measures a result by its serialized size, not by how the reply spells strings and numbers', () => {
  const stream = (headers, id, chunks) => { const capture = createReplyCapture(headers, id); let found; for (const chunk of chunks) found ??= capture.write(Buffer.from(chunk)); return found ?? capture.end(); };
  const json = { 'content-type': 'application/json' };
  const sse = { 'content-type': 'text/event-stream' };
  // 200,000 emoji as \uXXXX\uXXXX escapes: 2,400,000 bytes on the wire, 800,000 serialized.
  const result = { structuredContent: { text: '😀'.repeat(200_000), ascii: 'A"\\/\n\u0001\ud800x', n: [1, 2.5, 1e21, -0] } };
  const wire = JSON.stringify({ jsonrpc: '2.0', id: 4, result }).replaceAll('😀', '\\ud83d\\ude00')
    .replace('"A\\"', '"\\u0041\\u0022').replace('\\\\/', '\\u005c\\/').replace('[1,2.5,1e+21,0]', '[1.0,2.50,1E21,-0.0]');
  expect(Buffer.byteLength(wire)).toBeGreaterThan(2 * 1024 * 1024 + 64 * 1024);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(2 * 1024 * 1024);
  // Cuts inside an escape and inside a number.
  for (const cut of [1000, 1002, 1005, wire.indexOf('1.0,') + 1]) {
    expect(stream(json, 4, [wire.slice(0, cut), wire.slice(cut)])).toEqual(JSON.parse(JSON.stringify(result)));
    expect(stream(sse, 4, [`data: ${wire.slice(0, cut)}`, `${wire.slice(cut)}\n\n`])).toEqual(JSON.parse(JSON.stringify(result)));
  }
  // A result that really is over 2 MiB serialized is still not kept, however it is spelled.
  const large = JSON.stringify({ jsonrpc: '2.0', id: 4, result: { text: 'é'.repeat(1_100_000) } });
  expect(stream(json, 4, [large])).toBeUndefined();
});

test('the reply capture gives up on a number token that spans many chunks instead of holding it', () => {
  const json = { 'content-type': 'application/json' };
  const sse = { 'content-type': 'text/event-stream' };
  const digits = Buffer.alloc(64 * 1024, '0');
  for (const [headers, open, close] of [[json, '{"jsonrpc":"2.0","id":4,"result":{"n":1', '}}'], [sse, 'data: {"jsonrpc":"2.0","id":4,"result":{"n":1', '}}\n\n']]) {
    const capture = createReplyCapture(headers, 4);
    capture.write(Buffer.from(open));
    for (let chunk = 0; chunk < 64; chunk++) expect(capture.write(digits)).toBeUndefined();
    expect(capture.write(Buffer.from(close))).toBeUndefined();
    expect(capture.end()).toBeUndefined();
  }
  // A long but sane number is still read.
  const capture = createReplyCapture(json, 4);
  capture.write(Buffer.from(`{"jsonrpc":"2.0","id":4,"result":{"n":0.${'1'.repeat(30)}`));
  capture.write(Buffer.from('}}'));
  expect(capture.end()).toEqual({ n: 0.1111111111111111 });
});

test('delivered SSE captures release their payloads and detach without disrupting forwarding while streams stay open', async () => {
  const store = createAppResultStore();
  const payload = 'x'.repeat(1024 * 1024);
  const followUp = 'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}\n\n';
  const refs = [];
  const open = [];

  const openStream = n => {
    const upstream = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-type': 'text/event-stream' } });
    const received = crypto.createHash('sha256');
    const sink = new Writable({ write(chunk, _enc, cb) { received.update(chunk); cb(); } });
    teeReplyResult(upstream, n, result => {
      refs.push(new WeakRef(result));
      store.hold('s', 'p', 'tool', { n }, result, { confirmed: true });
    });
    upstream.pipe(sink, { end: true });
    const first = `data: ${JSON.stringify({ jsonrpc: '2.0', id: n, result: { tag: n, text: `${payload}-${n}` } })}\n\n`;
    const expected = crypto.createHash('sha256').update(first).update(followUp).digest('hex');
    upstream.write(first);
    open.push({ upstream, sink, received, expected });
  };

  // Direct createReplyCapture callers holding the capture object also must not retain delivered payloads.
  const directSse = createReplyCapture({ 'content-type': 'text/event-stream' }, 1);
  const directJson = createReplyCapture({ 'content-type': 'application/json' }, 2);
  const runDirect = () => {
    const sseResult = directSse.write(Buffer.from(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tag: 'sse', text: `${payload}-sse` } })}\n\n`));
    expect(sseResult?.tag).toBe('sse');
    refs.push(new WeakRef(sseResult));
    directJson.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tag: 'json', text: `${payload}-json` } })));
    const jsonResult = directJson.end();
    expect(jsonResult?.tag).toBe('json');
    refs.push(new WeakRef(jsonResult));
  };

  Bun.gc(true);
  const before = process.memoryUsage().heapUsed + process.memoryUsage().external;
  runDirect();
  for (let n = 0; n < 40; n++) openStream(n);
  Bun.gc(true);
  const grown = process.memoryUsage().heapUsed + process.memoryUsage().external - before;

  // Store evicted the oldest entries beyond 28 MiB and kept the newest.
  expect(store.find('s', 'p', 'tool', { n: 0 })).toBeUndefined();
  expect(store.find('s', 'p', 'tool', { n: 39 })?.tag).toBe(39);
  // Every capture listener detached while the SSE streams are still open (only pipe's listeners remain).
  for (const { upstream } of open) {
    expect(upstream.listenerCount('data')).toBe(1);
    expect(upstream.listenerCount('end')).toBe(1);
    expect(upstream.listenerCount('close')).toBe(0);
  }
  // Delivered result objects are no longer pinned by captures or open SSE listeners.
  expect(refs.every(ref => ref.deref() === undefined)).toBe(true);
  expect(grown).toBeLessThan(64 * 1024 * 1024);

  // Subsequent SSE events on the same open streams still forward unchanged through pipe().
  await Promise.all(open.map(({ upstream, sink, received, expected }) => new Promise(resolve => {
    sink.once('finish', () => {
      expect(received.digest('hex')).toBe(expected);
      resolve();
    });
    upstream.write(followUp);
    upstream.end();
  })));
  expect(directSse.done).toBe(true);
  expect(directJson.done).toBe(true);

  // A capture that gives up mid-stream (oversize JSON) also detaches immediately without disrupting forwarding.
  const hugeUp = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-type': 'application/json' } });
  const hugeHash = crypto.createHash('sha256');
  const hugeSink = new Writable({ write(chunk, _enc, cb) { hugeHash.update(chunk); cb(); } });
  const kept = [];
  teeReplyResult(hugeUp, 7, result => kept.push(result));
  hugeUp.pipe(hugeSink, { end: true });
  const oversize = `{"jsonrpc":"2.0","id":7,"result":{"text":"${'z'.repeat(2 * 1024 * 1024 + 70_000)}"}}`;
  const tail = ' ';
  hugeUp.write(oversize);
  expect(hugeUp.listenerCount('data')).toBe(1);
  expect(hugeUp.listenerCount('end')).toBe(1);
  expect(hugeUp.listenerCount('close')).toBe(0);
  await new Promise(resolve => {
    hugeSink.once('finish', resolve);
    hugeUp.end(tail);
  });
  expect(kept).toEqual([]);
  expect(hugeHash.digest('hex')).toBe(crypto.createHash('sha256').update(oversize).update(tail).digest('hex'));
});
