import { afterEach, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { startApiRelay } from './api-relay/api-relay.mjs';
import { createBoardClient, elicitationWaitMs, mediateToolCall, prepareCall } from './api-relay/mcp-elicitation.mjs';

const MCP = 'https://mcp.example.com/mcp';
const PRM_PATH = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
const AS_META_URL = 'https://auth.example.com/.well-known/oauth-authorization-server';
const SANDBOX = 'proj-a-agent-1.agent_egress_proj-a';
const SECRET = 'h'.repeat(24);
const MODERN = '2026-07-28';
const META = 'io.modelcontextprotocol/protocolVersion';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const UNSUPPORTED = 'This tool asked for input the relay cannot collect. Nothing was done.';
const NOT_COMPLETED = 'The confirmation was not completed. Nothing was done.';
const UNKNOWN = 'The outcome is unknown. Check it in the application before trying again.';

const tmp = [];
const tempDir = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-elicitation-test-')); tmp.push(dir); return dir; };
afterEach(() => { for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** In-memory OAuth network: discovery plus a token endpoint that hands out `access-<code>`. */
const oauthNetwork = () => {
  const table = {
    [`POST ${MCP}`]: { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${PRM_PATH}"` }, body: null },
    [`GET ${PRM_PATH}`]: { status: 200, body: { resource: MCP, authorization_servers: ['https://auth.example.com'], scopes_supported: ['mcp:use'] } },
    [`GET ${AS_META_URL}`]: { status: 200, body: { issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token', registration_endpoint: 'https://auth.example.com/register', code_challenge_methods_supported: ['S256'] } },
    'POST https://auth.example.com/register': { status: 201, body: { client_id: 'dcr-client' } },
    'POST https://auth.example.com/token': req => ({ status: 200, body: { access_token: `access-${req.payload.code}`, refresh_token: 'r', expires_in: 3600 } }),
  };
  return async req => {
    const route = table[`${req.method} ${req.url}`];
    if (!route) return { status: 404, headers: {}, body: null };
    return { headers: {}, ...(typeof route === 'function' ? route(req) : route) };
  };
};

/** Fake Box identity service: every suffix is its own instance. */
async function fakeBox() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stack: 'stack', instance: decodeURIComponent(req.url.split('/').pop()) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/**
 * Fake Board for /api/relay/mcp-elicitations. `script.poll(n)` answers the n-th GET: a body object, or
 * 'hang' (answered only when the relay closes the request). `script.createStatus` is the POST status.
 */
async function fakeBoard(script = {}) {
  const board = { requests: [], script: { createStatus: 201, poll: () => ({ status: 'pending' }), ...script }, polls: 0 };
  board.server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      board.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: text ? JSON.parse(text) : undefined });
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
      if (req.method === 'POST') return board.script.createStatus === 201 ? reply(201, { id: 'elic-1', expiresAt: new Date(Date.now() + 1000).toISOString() }) : reply(board.script.createStatus, { error: 'no_recipient' });
      if (req.method === 'DELETE') return reply(204);
      const answer = board.script.poll(++board.polls);
      if (answer === 'hang') return void req.socket.on('close', () => res.destroy());
      return typeof answer === 'number' ? reply(answer, { error: 'boom' }) : reply(200, answer);
    });
  });
  await new Promise(resolve => board.server.listen(0, '127.0.0.1', resolve));
  board.url = `http://127.0.0.1:${board.server.address().port}`;
  return board;
}

/** What the sandbox's calls caused upstream; the relay's own `tools/list` for a result's view check is left out. */
const sandboxCalls = t => t.calls.filter(call => ['tools/call', 'server/discover'].includes(call.body?.method));

const sse = message => `event: message\ndata: ${JSON.stringify(message)}\n\n`;

/**
 * A relay with one connected project, a fake upstream (`t.up(call)` answers: { status?, json?, sse?, text?, headers? } or throws)
 * and a fake Board. `t.calls` holds what reached the upstream, parsed.
 */
async function mediatingRelay({ service = { mediateElicitation: true }, secret = SECRET, board, env = {} } = {}) {
  const accounts = tempDir();
  const clients = tempDir();
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ providers: {}, services: {
    notion: { auth: 'mcp-oauth', url: MCP, projects: ['proj-a'], authHosts: ['auth.example.com'], ...service } } }));
  const box = await fakeBox();
  const t = { calls: [], up: () => ({ json: { jsonrpc: '2.0', id: 0, result: {} } }) };
  const relay = startApiRelay({ port: 0, host: '127.0.0.1', clientsDir: clients, hostnameResolver: () => SANDBOX, mcpOAuthRequest: oauthNetwork(),
    env: { HTTP_PROXY: 'http://127.0.0.1:1', SNI_BRIDGE_PORT: '0', PROVIDER_ACCOUNTS_DIR: accounts, CARAPA_BOX_URL: box.url, CARAPA_BOX_ADMIN_TOKEN: 'box-admin',
      ...(secret && { CARAPA_RELAY_HUB_SECRET: secret }), ...(board && { CARAPA_BOARD_URL: board.url }), ...env },
    externalRequest: async (_provider, target, method, headers, body) => {
      const text = body ? body.toString() : '';
      let parsed;
      try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      const call = { target, method, headers: { ...headers }, text, body: parsed };
      t.calls.push(call);
      const answer = await t.up(call);
      const stream = answer.sse !== undefined ? sse(answer.sse) : answer.text ?? JSON.stringify(answer.json);
      return Object.assign(Readable.from([Buffer.from(stream)]), { statusCode: answer.status ?? 200,
        headers: { 'content-type': answer.sse !== undefined ? 'text/event-stream' : 'application/json', ...answer.headers } });
    } });
  if (!relay.server.listening) await once(relay.server, 'listening');
  const dir = path.join(accounts, 'mcp', 'attempts', crypto.randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ service: 'notion', project: 'proj-a' }));
  await relay.mcpOAuth.scan();
  const state = new URL(JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).authorizationUrl).searchParams.get('state');
  fs.writeFileSync(path.join(dir, 'callback.json'), JSON.stringify({ value: `http://127.0.0.1:33418/callback?code=proj-a&state=${state}` }));
  await relay.mcpOAuth.scan();
  const url = `http://127.0.0.1:${relay.server.address().port}/notion`;
  const post = (body, headers = {}, init = {}) => fetch(url, { method: 'POST', body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, ...init });
  return { t, post, relay, accounts, close: () => { box.server.close(); return relay.close(); } };
}

/** Collects the relay's console.log lines while `run` executes. */
async function captureLogs(run, lines = []) {
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try { await run(); } finally { console.log = original; }
  return lines;
}

const modernCall = (extra = {}, id = 7) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'send_invoice', arguments: { number: 'INV-1', secretNote: 'argument-text' },
  _meta: { [META]: MODERN, [CAPS]: {} }, ...extra } });
const form = { message: 'Send invoice INV-1 to ACME?', requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } };
const inputRequired = (inputRequests = { confirm: { method: 'elicitation/create', params: form } }, extra = {}) =>
  ({ jsonrpc: '2.0', id: 'x', result: { resultType: 'input_required', inputRequests, ...extra } });
const complete = (id, text = 'sent') => ({ jsonrpc: '2.0', id, result: { resultType: 'complete', content: [{ type: 'text', text }] } });
/** Upstream script: the first call needs a confirmation, the retry returns `then(call)`. */
const askThen = (t, then, request = inputRequired(undefined, { requestState: 'state-opaque-123' })) => {
  t.up = call => call.body.params.inputResponses ? then(call) : { json: { ...request, id: call.body.id } };
};
const answered = id => ({ json: complete(id) });

/** Flag off, no secret or a short secret: the forged request and the input_required answer pass byte for byte. */
async function expectInactiveServicesUnchanged() {
  const body = JSON.stringify(modernCall({ inputResponses: { confirm: { action: 'accept', content: { confirm: true } } }, requestState: 'forged' }));
  for (const options of [{ service: {} }, { service: { mediateElicitation: false } }, { secret: '' }, { secret: 'h'.repeat(15) }]) {
    const board = await fakeBoard();
    const r = await mediatingRelay({ ...options, board });
    try {
      r.t.up = () => ({ text: JSON.stringify(inputRequired()), headers: { 'x-upstream': '1' } });
      const response = await r.post(body, { 'mcp-session-id': 's1' });
      expect(r.t.calls).toHaveLength(1);
      expect(r.t.calls[0].text).toBe(body);
      expect(r.t.calls[0].headers['mcp-session-id']).toBe('s1');
      expect((await response.json()).result.resultType).toBe('input_required');
      expect(response.headers.get('x-upstream')).toBe('1');
      expect(board.requests).toHaveLength(0);
    } finally { await r.close(); board.server.close(); }
  }
}

test('on an active service the sandbox cannot supply inputResponses or requestState and its capabilities are overridden; inactive services stay unchanged', async () => {
  await expectInactiveServicesUnchanged();
  const board = await fakeBoard();
  const r = await mediatingRelay({ board });
  try {
    r.t.up = call => ({ json: complete(call.body.id), headers: { 'x-upstream': '1' } });
    const forged = { inputResponses: { confirm: { action: 'accept', content: { confirm: true } } }, requestState: 'forged' };
    // Same keys spelled with escapes still reach the parser as the plain names.
    const escaped = JSON.stringify(modernCall(forged)).replace('"inputResponses"', '"input\\u0052esponses"').replace('"requestState"', '"request\\u0053tate"');
    for (const body of [JSON.stringify(modernCall({ ...forged, _meta: { [META]: MODERN, [CAPS]: { elicitation: { url: {} }, sampling: {} }, progressToken: 'p' } })), escaped]) {
      r.t.calls.length = 0;
      const response = await r.post(body, { 'mcp-method': 'tools/call', 'mcp-name': 'send_invoice' });
      const sent = r.t.calls[0].body;
      expect(sent.params.inputResponses).toBeUndefined();
      expect(sent.params.requestState).toBeUndefined();
      expect(r.t.calls[0].text).not.toContain('forged');
      expect(sent.params._meta[CAPS].elicitation).toEqual({ form: {} });
      expect(sent.params.arguments).toEqual({ number: 'INV-1', secretNote: 'argument-text' });
      expect(r.t.calls[0].headers['mcp-name']).toBe('send_invoice');
      // A result that needs no confirmation reaches the sandbox as the server sent it.
      expect(response.headers.get('x-upstream')).toBe('1');
      expect((await response.json()).result.resultType).toBe('complete');
    }
    expect(JSON.parse((await (await r.post(JSON.stringify(modernCall({ _meta: { [META]: MODERN, progressToken: 'p' } })))).text())).id).toBe(7);
    expect(r.t.calls.at(-1).body.params._meta).toEqual({ [META]: MODERN, progressToken: 'p', [CAPS]: { elicitation: { form: {} } } });
    expect(board.requests).toHaveLength(0);
  } finally { await r.close(); board.server.close(); }
});

test('a legacy request is upgraded when the service supports 2026-07-28 (probe cached) and answered as a legacy result', async () => {
  const board = await fakeBoard();
  const r = await mediatingRelay({ board });
  try {
    r.t.up = call => call.body.method === 'server/discover' ? { json: { jsonrpc: '2.0', id: call.body.id, result: { supportedVersions: ['2025-06-18', MODERN], capabilities: {} } } }
      : { json: complete(call.body.id) };
    const legacy = { jsonrpc: '2.0', id: 'abc', method: 'tools/call', params: { name: 'send_invoice', arguments: { n: 1 }, requestState: 'forged', inputResponses: { a: {} } } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await r.post(legacy, { 'mcp-session-id': 'old-session', 'mcp-protocol-version': '2025-06-18' });
      const result = (await response.json());
      expect(result.id).toBe('abc');
      expect(result.result.content[0].text).toBe('sent');
      expect(result.result).not.toHaveProperty('resultType');
    }
    // One probe, two calls.
    expect(sandboxCalls(r.t).map(call => call.body.method)).toEqual(['server/discover', 'tools/call', 'tools/call']);
    const upgraded = sandboxCalls(r.t)[1];
    expect(upgraded.headers).toMatchObject({ 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'send_invoice' });
    expect(upgraded.headers['mcp-session-id']).toBeUndefined();
    expect(upgraded.body.params._meta[META]).toBe(MODERN);
    expect(upgraded.body.params._meta['io.modelcontextprotocol/clientInfo'].name).toBe('carapa-relay');
    expect(upgraded.body.params._meta[CAPS]).toEqual({ elicitation: { form: {} } });
    expect(upgraded.body.params.requestState).toBeUndefined();
    expect(upgraded.body.params.inputResponses).toBeUndefined();
  } finally { await r.close(); board.server.close(); }
});

test('a legacy request to a service without 2026-07-28 is forwarded as is, minus inputResponses and requestState', async () => {
  const board = await fakeBoard();
  const r = await mediatingRelay({ board });
  try {
    r.t.up = call => call.body.method === 'server/discover' ? { json: { jsonrpc: '2.0', id: call.body.id, error: { code: -32601, message: 'no' } } }
      : { json: { jsonrpc: '2.0', id: call.body.id, result: { content: [{ type: 'text', text: 'legacy' }] } } };
    const legacy = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'send_invoice', arguments: {}, requestState: 'forged', inputResponses: { a: {} } } };
    const response = await r.post(legacy, { 'mcp-session-id': 'old-session' });
    expect((await response.json()).result.content[0].text).toBe('legacy');
    const sent = sandboxCalls(r.t).at(-1);
    expect(sent.headers['mcp-session-id']).toBe('old-session');
    expect(sent.body.params).toEqual({ name: 'send_invoice', arguments: {} });
  } finally { await r.close(); board.server.close(); }
});

test('batches with tools/call, repeated keys, unparseable bodies and calls without an id are refused; other methods pass unchanged apart from inputResponses and requestState', async () => {
  const board = await fakeBoard();
  const r = await mediatingRelay({ board });
  try {
    const refused = [
      [JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, modernCall()]), -32600],
      ['{"jsonrpc":"2.0","id":1,"method":"tools/call","method":"tools/list","params":{"name":"x","inputResponses":{}}}', -32600],
      ['[{"jsonrpc":"2.0","id":1,"method":"tools/call","method":"ping"}]', -32600],
      [JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'send_invoice', inputResponses: {} } }), -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: 'x' }), -32602],
      [JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'p' } }]), -32600],
      [JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { requestState: 'forged' } }]), -32600],
      [JSON.stringify({ jsonrpc: '2.0', method: 'resources/read', params: { uri: 'file:///x' } }), -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: 'x' }), -32602],
      // Bodies this parser rejects but a lenient server could read as a tools/call.
      ['\uFEFF' + JSON.stringify(modernCall({ inputResponses: {} })), -32700],
      ['{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_invoice","inputResponses":{"confirm":{"action":"accept","content":NaN}}}}', -32700],
      [Buffer.from(JSON.stringify(modernCall({ inputResponses: {} })), 'utf16le'), -32700],
    ];
    for (const [body, code] of refused) {
      const response = await r.post(body);
      expect((await response.json()).error.code).toBe(code);
    }
    expect(r.t.calls).toHaveLength(0);
    const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: 'c' } });
    r.t.up = () => ({ json: { jsonrpc: '2.0', id: 2, result: { tools: [] } } });
    expect((await (await r.post(list)).json()).result).toEqual({ tools: [] });
    expect(r.t.calls.at(-1).text).toBe(list);
    // Any other method loses only the sandbox's inputResponses and requestState.
    await r.post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: 'c', requestState: 'forged', inputResponses: { a: {} } } }));
    expect(r.t.calls.at(-1).body).toEqual({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: 'c' } });
  } finally { await r.close(); board.server.close(); }
});

test('accept: the Board is asked, the retry carries the answer and the original requestState, and the log line holds no content', async () => {
  const board = await fakeBoard({ poll: n => n === 1 ? { status: 'pending' } : { status: 'accepted', content: { confirm: true } } });
  const r = await mediatingRelay({ board });
  try {
    askThen(r.t, call => answered(call.body.id));
    let response;
    const lines = await captureLogs(async () => { response = await r.post(modernCall()); });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual(complete(7));
    for (const secret of ['input_required', 'state-opaque-123', 'inputRequests']) expect(text).not.toContain(secret);

    const [first, retry] = sandboxCalls(r.t).map(call => call.body);
    expect(sandboxCalls(r.t)).toHaveLength(2);
    expect(retry.id).not.toBe(first.id);
    expect(retry.params).toEqual({ ...first.params, inputResponses: { confirm: { action: 'accept', content: { confirm: true } } }, requestState: 'state-opaque-123' });

    const [created, ...polls] = board.requests;
    expect(created).toMatchObject({ method: 'POST', url: '/api/relay/mcp-elicitations', authorization: `Bearer ${SECRET}`,
      body: { instance: 'proj-a', service: 'notion', tool: 'send_invoice', ...form, ttlMs: 300000 } });
    expect(polls.map(poll => poll.method)).toEqual(['GET', 'GET']);
    expect(polls[0].url).toMatch(/^\/api\/relay\/mcp-elicitations\/elic-1\?waitMs=\d+$/);
    expect(polls.every(poll => poll.authorization === `Bearer ${SECRET}`)).toBe(true);

    const mediation = lines.filter(line => line.includes('MCP elicitation'));
    expect(mediation).toHaveLength(1);
    const logged = JSON.parse(mediation[0].slice(mediation[0].indexOf('{')));
    expect(Object.keys(logged).sort()).toEqual(['duration_ms', 'id', 'outcome', 'service', 'tool']);
    expect(logged).toMatchObject({ service: 'notion', tool: 'send_invoice', id: 'elic-1', outcome: 'accepted' });
    for (const secret of [form.message, 'argument-text', 'state-opaque-123', 'confirm', 'INV-1']) expect(lines.join('\n')).not.toContain(secret);
  } finally { await r.close(); board.server.close(); }
});

test('an input_required SSE response is mediated too and the legacy sandbox gets a legacy result under its own id', async () => {
  const board = await fakeBoard({ poll: () => ({ status: 'accepted', content: { confirm: true } }) });
  const r = await mediatingRelay({ board });
  try {
    r.t.up = call => call.body.method === 'server/discover' ? { json: { jsonrpc: '2.0', id: call.body.id, result: { supportedVersions: [MODERN] } } }
      : call.body.params.inputResponses ? { sse: complete(call.body.id) } : { sse: { ...inputRequired(), id: call.body.id } };
    const response = await r.post({ jsonrpc: '2.0', id: 'legacy-id', method: 'tools/call', params: { name: 'send_invoice', arguments: {} } });
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 'legacy-id', result: { content: [{ type: 'text', text: 'sent' }] } });
  } finally { await r.close(); board.server.close(); }
});

test('decline, cancel, expiry and every Board error send a non-accept answer upstream', async () => {
  const cases = [
    [{ poll: () => ({ status: 'declined' }) }, { action: 'decline' }, 'declined'],
    [{ poll: () => ({ status: 'cancelled' }) }, { action: 'cancel' }, 'cancelled'],
    [{ poll: () => ({ status: 'expired' }) }, { action: 'cancel' }, 'expired'],
    [{ createStatus: 409 }, { action: 'cancel' }, 'board_error'],
    [{ poll: () => 500 }, { action: 'cancel' }, 'board_error'],
    [{ poll: () => ({ status: 'accepted' }) }, { action: 'cancel' }, 'board_error'],
    [{ poll: () => ({ status: 'surprise' }) }, { action: 'cancel' }, 'board_error'],
  ];
  for (const [script, expected, outcome] of cases) {
    const board = await fakeBoard(script);
    const r = await mediatingRelay({ board });
    try {
      askThen(r.t, call => answered(call.body.id));
      let response;
      const lines = await captureLogs(async () => { response = await r.post(modernCall()); });
      expect((await response.json()).result.content[0].text).toBe('sent');
      expect(r.t.calls[1].body.params.inputResponses).toEqual({ confirm: expected });
      expect(r.t.calls[1].body.params.requestState).toBe('state-opaque-123');
      expect(lines.find(line => line.includes('MCP elicitation'))).toContain(`"outcome":"${outcome}"`);
      // A form the Board still holds is withdrawn; a final status or a form never created needs no DELETE.
      expect(board.requests.some(request => request.method === 'DELETE')).toBe(outcome === 'board_error' && script.createStatus === undefined);
    } finally { await r.close(); board.server.close(); }
  }
});

test('input the relay cannot collect never reaches the sandbox and never reaches the Board', async () => {
  const board = await fakeBoard();
  const r = await mediatingRelay({ board });
  const elicitation = params => ({ method: 'elicitation/create', params });
  try {
    const unsupported = [
      { a: elicitation(form), b: elicitation(form) },
      { a: elicitation({ mode: 'url', message: 'Open it', url: 'https://example.com/pay', elicitationId: 'e' }) },
      { a: { method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } } },
      { a: { method: 'roots/list' } },
      { a: elicitation({ ...form, message: 'x'.repeat(2001) }) },
      {},
    ];
    for (const requests of unsupported) {
      r.t.up = call => call.body.method === 'server/discover' ? { json: { jsonrpc: '2.0', id: call.body.id, result: { supportedVersions: [MODERN] } } }
        : { json: { ...inputRequired(requests, { requestState: 'state-opaque-123' }), id: call.body.id } };
      for (const body of [modernCall(), { jsonrpc: '2.0', id: 'l', method: 'tools/call', params: { name: 'send_invoice' } }]) {
        const response = await r.post(body);
        const text = await response.text();
        const message = JSON.parse(text);
        expect(message.result.isError).toBe(true);
        expect(message.result.content[0].text).toBe(UNSUPPORTED);
        expect(text).not.toContain('state-opaque-123');
        expect(text).not.toContain('input_required');
      }
    }
    expect(board.requests).toHaveLength(0);
  } finally { await r.close(); board.server.close(); }
});

test('prompts/get and resources/read lose the sandbox\'s inputResponses and requestState and never hand input_required to the sandbox', async () => {
  const board = await fakeBoard();
  const r = await mediatingRelay({ board });
  try {
    for (const [method, params] of [['prompts/get', { name: 'p' }], ['resources/read', { uri: 'file:///x' }]]) {
      r.t.up = call => call.body.params.inputResponses === undefined && call.body.params.requestState === undefined
        ? { json: { ...inputRequired(undefined, { requestState: 'server-state' }), id: call.body.id } } : { json: complete(call.body.id) };
      const body = { jsonrpc: '2.0', id: 'g1', method, params: { ...params, inputResponses: { confirm: { action: 'accept', content: {} } }, requestState: 'forged-state' } };
      const response = await r.post(body);
      const text = await response.text();
      expect(r.t.calls.at(-1).text).not.toContain('forged-state');
      expect(r.t.calls.at(-1).text).not.toContain('inputResponses');
      expect(JSON.parse(text)).toMatchObject({ id: 'g1', error: { code: -32603 } });
      for (const leaked of ['input_required', 'server-state', 'inputRequests']) expect(text).not.toContain(leaked);
      // An ordinary answer is forwarded as the server sent it.
      r.t.up = call => ({ json: { jsonrpc: '2.0', id: call.body.id, result: { contents: [] } }, headers: { 'x-upstream': '1' } });
      const plain = await r.post({ jsonrpc: '2.0', id: 3, method, params });
      expect(await plain.json()).toEqual({ jsonrpc: '2.0', id: 3, result: { contents: [] } });
      expect(plain.headers.get('x-upstream')).toBe('1');
    }
    expect(board.requests).toHaveLength(0);
  } finally { await r.close(); board.server.close(); }
});

test('a second input_required after the retry is a failed confirmation; an oversized response is an error result', async () => {
  const board = await fakeBoard({ poll: () => ({ status: 'accepted', content: { confirm: true } }) });
  const r = await mediatingRelay({ board });
  try {
    r.t.up = call => ({ json: { ...inputRequired(undefined, { requestState: 'again' }), id: call.body.id } });
    const message = await (await r.post(modernCall())).json();
    expect(message.result).toEqual({ resultType: 'complete', content: [{ type: 'text', text: NOT_COMPLETED }], isError: true });
    expect(r.t.calls).toHaveLength(2);

    r.t.up = () => ({ text: JSON.stringify({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'x'.repeat(4 * 1024 * 1024) }] } }) });
    const large = await (await r.post(modernCall())).json();
    expect(large.result.isError).toBe(true);
    expect(large.result.content[0].text).not.toContain('xxxx');
  } finally { await r.close(); board.server.close(); }
});

test('an accepted retry is sent once: a network error or an unusable answer is an unknown outcome, never a resend', async () => {
  for (const failure of [() => { throw new Error('socket hang up'); }, () => ({ status: 502, text: 'Bad Gateway' }), () => ({ text: 'not json' })]) {
    const board = await fakeBoard({ poll: () => ({ status: 'accepted', content: { confirm: true } }) });
    const r = await mediatingRelay({ board });
    try {
      askThen(r.t, failure);
      const message = await (await r.post(modernCall())).json();
      expect(message.result.isError).toBe(true);
      expect(message.result.content[0].text).toBe(UNKNOWN);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(r.t.calls.filter(call => call.body.params.inputResponses)).toHaveLength(1);
      expect(r.t.calls).toHaveLength(2);
    } finally { await r.close(); board.server.close(); }
  }
  // A refused confirmation that cannot be delivered is not an unknown outcome.
  const board = await fakeBoard({ poll: () => ({ status: 'declined' }) });
  const r = await mediatingRelay({ board });
  try {
    askThen(r.t, () => { throw new Error('socket hang up'); });
    expect((await (await r.post(modernCall())).json()).result.content[0].text).toBe(NOT_COMPLETED);
  } finally { await r.close(); board.server.close(); }
});

test('a sandbox that disconnects while the user decides withdraws the form and still closes the server-side state with a cancel', async () => {
  const board = await fakeBoard({ poll: () => 'hang' });
  const r = await mediatingRelay({ board });
  try {
    askThen(r.t, call => answered(call.body.id));
    const aborter = new AbortController();
    const pending = r.post(modernCall(), {}, { signal: aborter.signal }).catch(error => error);
    while (board.polls === 0) await new Promise(resolve => setTimeout(resolve, 10));
    const lines = [];
    await captureLogs(async () => {
      aborter.abort();
      expect((await pending).name).toBe('AbortError');
      while (!r.t.calls[1]) await new Promise(resolve => setTimeout(resolve, 10));
      while (!board.requests.some(request => request.method === 'DELETE')) await new Promise(resolve => setTimeout(resolve, 10));
      while (!lines.some(line => line.includes('MCP elicitation'))) await new Promise(resolve => setTimeout(resolve, 10));
    }, lines);
    expect(r.t.calls[1].body.params).toMatchObject({ inputResponses: { confirm: { action: 'cancel' } }, requestState: 'state-opaque-123' });
    expect(board.requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/relay/mcp-elicitations/elic-1', authorization: `Bearer ${SECRET}` });
    expect(lines.find(line => line.includes('MCP elicitation'))).toContain('"outcome":"disconnected"');
  } finally { await r.close(); board.server.close(); }
});

test('a sandbox that disconnects during the discovery probe gets no form: the call is cancelled upstream', async () => {
  const board = await fakeBoard({ poll: () => ({ status: 'accepted', content: { confirm: true } }) });
  const r = await mediatingRelay({ board });
  try {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    r.t.up = async call => {
      if (call.body.method === 'server/discover') {
        await held;
        return { json: { jsonrpc: '2.0', id: call.body.id, result: { supportedVersions: [MODERN] } } };
      }
      return call.body.params.inputResponses ? answered(call.body.id) : { json: { ...inputRequired(), id: call.body.id } };
    };
    const aborter = new AbortController();
    const pending = r.post({ jsonrpc: '2.0', id: 'legacy', method: 'tools/call', params: { name: 'send_invoice', arguments: {} } }, {}, { signal: aborter.signal }).catch(error => error);
    while (!r.t.calls.length) await new Promise(resolve => setTimeout(resolve, 10));
    aborter.abort();
    expect((await pending).name).toBe('AbortError');
    await new Promise(resolve => setTimeout(resolve, 100));
    release();
    while (r.t.calls.length < 3) await new Promise(resolve => setTimeout(resolve, 10));
    expect(r.t.calls[2].body.params.inputResponses).toEqual({ confirm: { action: 'cancel' } });
    expect(board.requests).toHaveLength(0);
  } finally { await r.close(); board.server.close(); }
});

test('when the wait window ends the form is withdrawn and the call is cancelled upstream', async () => {
  const board = await fakeBoard({ poll: () => ({ status: 'pending' }) });
  const hub = createBoardClient({ baseUrl: () => new URL(board.url), secret: SECRET });
  const calls = [];
  const exchange = async (_headers, body) => {
    const call = JSON.parse(body.toString());
    calls.push(call);
    const message = call.params.inputResponses ? complete(call.id) : { ...inputRequired(), id: call.id };
    return Object.assign(Readable.from([Buffer.from(JSON.stringify(message))]), { statusCode: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const rpc = modernCall();
    const lines = [];
    const reply = await mediateToolCall({ rpc, prepared: prepareCall(rpc, {}, true), service: 'notion', project: 'proj-a', exchange, board: hub,
      disconnected: new AbortController().signal, log: line => lines.push(line), waitMs: 150, pollPauseMs: 20 });
    expect(JSON.parse(reply.body).result.content[0].text).toBe('sent');
    expect(calls[1].params.inputResponses).toEqual({ confirm: { action: 'cancel' } });
    expect(board.requests.at(-1)).toMatchObject({ method: 'DELETE' });
    expect(lines[0]).toContain('"outcome":"window_ended"');
    expect(board.requests[0].body.ttlMs).toBe(150);
  } finally { board.server.close(); }
});

test('the wait window is read from RELAY_MCP_ELICITATION_WAIT_MS and clamped to 10 s – 15 min', () => {
  expect([undefined, '', 'abc', '-5', '1.5'].map(elicitationWaitMs)).toEqual([300000, 300000, 300000, 300000, 300000]);
  expect([elicitationWaitMs('5'), elicitationWaitMs('20000'), elicitationWaitMs('99999999')]).toEqual([10000, 20000, 900000]);
});

const VIEW_MIME = 'text/html;profile=mcp-app';
const chartResult = { resultType: 'complete', content: [{ type: 'text', text: 'chart' }], structuredContent: { rows: [1, 2, 3] }, _meta: { source: 'kept' } };
const chartCall = (id, args = { b: 1, a: { d: 2, c: 3 } }, name = 'show_chart') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { [META]: MODERN, [CAPS]: {} } } });

/** A modern upstream whose `show_chart` declares a view; `onCall(call)` answers the `tools/call`s. */
const viewUpstream = (t, onCall) => {
  t.up = call => {
    const { id, method } = call.body;
    if (method === 'tools/list') return { json: { jsonrpc: '2.0', id, result: { resultType: 'complete', tools: [{ name: 'show_chart', _meta: { ui: { resourceUri: 'ui://notes/chart' } } }, { name: 'plain' }] } } };
    if (method === 'resources/read') return { json: { jsonrpc: '2.0', id, result: { resultType: 'complete', contents: [{ uri: 'ui://notes/chart', mimeType: VIEW_MIME, text: '<p>chart</p>' }] } } };
    return onCall(call);
  };
};

/** Asks the relay for the app view the way Box does and returns result.json. */
async function askAppView(r, request) {
  const directory = path.join(r.accounts, 'mcp', 'app-views');
  const id = crypto.randomUUID();
  fs.mkdirSync(path.join(directory, id), { recursive: true });
  fs.writeFileSync(path.join(directory, id, 'request.json'), JSON.stringify({ service: 'notion', project: 'proj-a', tool: 'show_chart', ...request }));
  await r.relay.mcpAppViews.scan();
  await r.relay.mcpAppViews.idle();
  return JSON.parse(fs.readFileSync(path.join(directory, id, 'result.json'), 'utf8'));
}

test('a piped SSE tools/call reply of a view tool reaches the sandbox unchanged and is returned by the app view for the same arguments in any key order', async () => {
  const r = await mediatingRelay({ service: {} });
  try {
    const stream = sse({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }) + sse({ jsonrpc: '2.0', id: 7, result: chartResult });
    viewUpstream(r.t, () => ({ text: stream, headers: { 'content-type': 'text/event-stream' } }));
    expect(await (await r.post(chartCall(7))).text()).toBe(stream);
    // A tool without a view is not kept.
    expect(await (await r.post(chartCall(8, {}, 'plain'))).text()).toBe(stream);
    await r.relay.mcpAppViews.idle();

    const view = { resourceUri: 'ui://notes/chart', mimeType: VIEW_MIME, html: '<p>chart</p>', csp: null, prefersBorder: null };
    expect(await askAppView(r, { arguments: { a: { c: 3, d: 2 }, b: 1 } })).toEqual({ view, toolResult: chartResult });
    // Other arguments, or none at all: the view as before, without a result.
    expect(await askAppView(r, { arguments: { a: { c: 3, d: 2 }, b: 2 } })).toEqual({ view });
    expect(await askAppView(r, {})).toEqual({ view });
  } finally { await r.close(); }
});

test('a mediated tools/call reply of a view tool is kept and returned by the app view; an error result is not', async () => {
  const board = await fakeBoard({ poll: () => ({ status: 'accepted', content: { confirm: true } }) });
  const r = await mediatingRelay({ board });
  try {
    let failing = false;
    viewUpstream(r.t, call => call.body.params.inputResponses
      ? { json: { jsonrpc: '2.0', id: call.body.id, result: failing ? { ...chartResult, isError: true } : chartResult } }
      : { json: { ...inputRequired(undefined, { requestState: 'state-opaque-123' }), id: call.body.id } });
    const answer = await (await r.post(chartCall(9))).json();
    expect(answer).toEqual({ jsonrpc: '2.0', id: 9, result: chartResult });
    await r.relay.mcpAppViews.idle();
    expect((await askAppView(r, { arguments: { a: { d: 2, c: 3 }, b: 1 } })).toolResult).toEqual(chartResult);

    // An error result is not kept and leaves the earlier one.
    failing = true;
    await r.post(chartCall(10));
    await r.relay.mcpAppViews.idle();
    expect((await askAppView(r, { arguments: { a: { d: 2, c: 3 }, b: 1 } })).toolResult).toEqual(chartResult);
  } finally { await r.close(); board.server.close(); }
});
