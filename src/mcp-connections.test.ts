import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpAppViewError, McpConnections, McpServiceError } from './mcp-connections.js';

const ID = '11111111-2222-4333-8444-555555555555';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'box-mcp-'));
  const clients = path.join(root, 'clients');
  fs.mkdirSync(clients);
  fs.writeFileSync(path.join(clients, 'default.json'), JSON.stringify({ services: {
    notes: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['alpha'] } } }));
  const accounts = path.join(root, 'accounts');
  return { root, accounts, mcp: new McpConnections({ directory: accounts, clientsDirectory: clients }) };
}

test('start validates service and project, writes a private request and lists the attempt', () => {
  const { root, accounts, mcp } = setup();
  try {
    expect(() => mcp.start({ service: 'nope', project: 'alpha' })).toThrow();
    expect(() => mcp.start({ service: 'notes', project: 'beta' })).toThrow();
    const { id } = mcp.start({ service: 'notes', project: 'alpha' });
    const file = path.join(accounts, 'mcp', 'attempts', id, 'request.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ service: 'notes', project: 'alpha' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(mcp.list().logins).toEqual([expect.objectContaining({ id, service: 'notes', project: 'alpha', state: 'starting' })]);
    expect(mcp.list().services).toEqual([{ service: 'notes', host: 'mcp.example.com', login: 'oauth', source: 'operator', projects: [{ project: 'alpha', state: 'loginRequired' }] }]);
    expect(() => mcp.start({ service: 'notes', project: 'alpha' })).toThrow();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('start validates returnOrigin, writes it to request.json, lists callback mode, and rejects invalid origins with HTTP 400', () => {
  const { root, accounts, mcp } = setup();
  try {
    fs.writeFileSync(path.join(root, 'clients', 'extra.json'), JSON.stringify({ services: {
      staticSvc: { auth: 'mcp-oauth', url: 'https://static.example.com/mcp', projects: ['alpha'], clientId: 'cid' },
      opRedirect: { auth: 'mcp-oauth', url: 'https://op.example.com/mcp', projects: ['alpha'], redirectUri: 'https://op.example.com/cb' },
      opDefault: { auth: 'mcp-oauth', url: 'https://op2.example.com/mcp', projects: ['alpha'], redirectUri: 'http://127.0.0.1:33418/callback' },
    } }));

    const maxValid = 'https://' + ('a'.repeat(50) + '.').repeat(4) + 'a'.repeat(39) + '.com';
    expect(maxValid.length).toBe(255);
    const tooLong = 'https://' + ('a'.repeat(50) + '.').repeat(4) + 'a'.repeat(40) + '.com';
    expect(tooLong.length).toBe(256);

    for (const bad of ['http://board.example.com', 'http://127.0.0.1:3000', 'https://board.example.com/', 'https://board.example.com/path',
      'https://board.example.com?q=1', 'https://board.example.com#frag', 'https://user:pw@board.example.com', 'https://user@board.example.com',
      'https://board.example.com:443', 'HTTPS://BOARD.EXAMPLE.COM', ' https://board.example.com', tooLong, '', null, 42, true, ['https://board.example.com'], {}]) {
      expect(() => mcp.start({ service: 'notes', project: 'alpha', returnOrigin: bad })).toThrow();
    }
    expect(fs.existsSync(path.join(accounts, 'mcp', 'attempts'))).toBe(false);

    // Valid origins (with optional port and 255-char boundary) write returnOrigin and list callback: 'board' for DCR services.
    for (const origin of ['https://board.example.com', 'https://board.example.com:8443', maxValid]) {
      const { id } = mcp.start({ service: 'notes', project: 'alpha', returnOrigin: origin });
      const dir = path.join(accounts, 'mcp', 'attempts', id);
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'))).toEqual({ service: 'notes', project: 'alpha', returnOrigin: origin });
      expect(mcp.list().logins.find(l => l.id === id)?.callback).toBe('board');
      // Relay status.json is authoritative once written.
      fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'awaitingCallback', authorizationUrl: 'https://mcp.example.com/auth', expiresAt: Date.now() + 60_000, callback: 'board' }));
      expect(mcp.list().logins.find(l => l.id === id)?.callback).toBe('board');
      mcp.cancel(id);
    }

    // No returnOrigin, static clientId, or operator redirectUri all list callback: 'paste'.
    const plain = mcp.start({ service: 'notes', project: 'alpha' }).id;
    expect(JSON.parse(fs.readFileSync(path.join(accounts, 'mcp', 'attempts', plain, 'request.json'), 'utf8'))).toEqual({ service: 'notes', project: 'alpha' });
    const staticId = mcp.start({ service: 'staticSvc', project: 'alpha', returnOrigin: 'https://board.example.com' }).id;
    const opId = mcp.start({ service: 'opRedirect', project: 'alpha', returnOrigin: 'https://board.example.com' }).id;
    const opDefId = mcp.start({ service: 'opDefault', project: 'alpha', returnOrigin: 'https://board.example.com' }).id;
    for (const id of [plain, staticId, opId, opDefId]) expect(mcp.list().logins.find(l => l.id === id)?.callback).toBe('paste');

    // HTTP POST /api/admin/mcp-connections/login returns 400 and publishes nothing on invalid returnOrigin, and 200 on valid returnOrigin.
    const httpAccounts = path.join(root, 'http-accounts');
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      process.env.CARAPA_BOX_API_TOKEN = 'api';
      process.env.CARAPA_BOX_ADMIN_TOKEN = 'admin';
      process.env.PROVIDER_ACCOUNTS_DIR = process.env.TEST_ACCOUNTS;
      process.env.PROVIDER_RELAY_CLIENTS_DIR = process.env.TEST_CLIENTS;
      const { handleBunRequest } = await import(process.env.HTTP_HANDLER);
      const login = body => handleBunRequest(new Request('http://localhost/api/admin/mcp-connections/login', {
        method: 'POST', headers: { Authorization: 'Bearer api', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
      for (const bad of ['http://board.example.com', 'https://board.example.com/cb', 'https://u@board.example.com', 123]) {
        assert.equal((await login({ service: 'notes', project: 'alpha', returnOrigin: bad })).status, 400, String(bad));
      }
      assert.equal(fs.existsSync(path.join(process.env.TEST_ACCOUNTS, 'mcp', 'attempts')), false);
      const ok = await login({ service: 'notes', project: 'alpha', returnOrigin: 'https://board.example.com' });
      assert.equal(ok.status, 200);
      const { id } = await ok.json();
      const listed = await (await handleBunRequest(new Request('http://localhost/api/admin/mcp-connections', {
        headers: { Authorization: 'Bearer api' } }))).json();
      assert.equal(listed.logins.find(l => l.id === id)?.callback, 'board');
      process.exit(0);
    `], { cwd: root, env: { PATH: process.env.PATH || '', SECRETS_DIR: root, LOG_LEVEL: 'silent',
      TEST_ACCOUNTS: httpAccounts, TEST_CLIENTS: path.join(root, 'clients'),
      HTTP_HANDLER: new URL('./http/server.ts', import.meta.url).href }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('complete and cancel reject non-UUID and traversal ids, oversized values and non-waiting logins', () => {
  const { root, accounts, mcp } = setup();
  try {
    const { id } = mcp.start({ service: 'notes', project: 'alpha' });
    for (const bad of ['not-a-uuid', '../' + ID, ID + '/../..', '..']) {
      expect(() => mcp.complete(bad, 'http://127.0.0.1:33418/callback?code=a')).toThrow();
      expect(() => mcp.cancel(bad)).toThrow();
    }
    const dir = path.join(accounts, 'mcp', 'attempts', id);
    // Not yet awaiting the callback.
    expect(() => mcp.complete(id, 'http://127.0.0.1:33418/callback?code=a')).toThrow();
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'awaitingCallback', authorizationUrl: 'https://mcp.example.com/auth', expiresAt: Date.now() + 60_000 }));
    expect(() => mcp.complete(id, 'x'.repeat(16 * 1024 + 1))).toThrow();
    expect(() => mcp.complete(id, 42)).toThrow();
    expect(mcp.list().logins[0]?.authorizationUrl).toBe('https://mcp.example.com/auth');
    mcp.complete(id, 'http://127.0.0.1:33418/callback?code=a&state=b');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'callback.json'), 'utf8'))).toEqual({ value: 'http://127.0.0.1:33418/callback?code=a&state=b' });
    mcp.cancel(id);
    expect(fs.existsSync(dir)).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a symlinked attempts directory and a symlinked attempt are refused', () => {
  const { root, accounts, mcp } = setup();
  try {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(accounts, 'mcp'), { recursive: true });
    fs.symlinkSync(outside, path.join(accounts, 'mcp', 'attempts'));
    expect(() => mcp.start({ service: 'notes', project: 'alpha' })).toThrow();
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(path.join(accounts, 'mcp', 'attempts'));
    fs.mkdirSync(path.join(accounts, 'mcp', 'attempts'));
    fs.mkdirSync(path.join(outside, 'x'));
    fs.symlinkSync(outside, path.join(accounts, 'mcp', 'attempts', ID));
    expect(() => mcp.cancel(ID)).toThrow();
    expect(fs.existsSync(path.join(outside, 'x'))).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('revoke writes an intent atomically and every call fails closed without PROVIDER_ACCOUNTS_DIR', async () => {
  const { root, accounts, mcp } = setup();
  try {
    expect(() => mcp.revoke({ service: 'notes', project: 'beta' })).toThrow();
    mcp.revoke({ service: 'notes', project: 'alpha' });
    const [id] = fs.readdirSync(path.join(accounts, 'mcp', 'attempts'));
    const dir = path.join(accounts, 'mcp', 'attempts', id!);
    expect(fs.existsSync(path.join(dir, 'revoke.json'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'))).toEqual({ service: 'notes', project: 'alpha' });
    expect(mcp.list().logins).toEqual([]);
    const { configuredMcpConnections } = await import('./mcp-connections.js');
    const saved = process.env.PROVIDER_ACCOUNTS_DIR;
    delete process.env.PROVIDER_ACCOUNTS_DIR;
    try { expect(() => configuredMcpConnections()).toThrow(); }
    finally { if (saved !== undefined) process.env.PROVIDER_ACCOUNTS_DIR = saved; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('finished and revoked attempts do not block a new login', () => {
  const { root, accounts, mcp } = setup();
  try {
    const target = { service: 'notes', project: 'alpha' };
    const attempts = path.join(accounts, 'mcp', 'attempts');
    // Revoke, then simulate the relay: status revoked, revoke.json removed, request.json kept.
    mcp.revoke(target);
    const [revoked] = fs.readdirSync(attempts);
    fs.writeFileSync(path.join(attempts, revoked!, 'status.json'), JSON.stringify({ state: 'revoked' }));
    fs.rmSync(path.join(attempts, revoked!, 'revoke.json'));
    const { id } = mcp.start(target);
    // A connected login also lingers for the relay's TTL.
    fs.writeFileSync(path.join(attempts, id, 'status.json'), JSON.stringify({ state: 'connected' }));
    expect(mcp.start(target).id).not.toBe(id);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('API token is accepted only on the documented MCP connection routes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'box-mcp-auth-'));
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const { handleBunRequest } = await import(process.env.HTTP_HANDLER);
      process.env.CARAPA_BOX_API_TOKEN = 'api';
      process.env.CARAPA_BOX_ADMIN_TOKEN = 'admin';
      delete process.env.PROVIDER_ACCOUNTS_DIR;
      const id = '${ID}';
      const call = (method, p) => handleBunRequest(new Request('http://localhost' + p, { method, headers: { Authorization: 'Bearer api', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) }));
      const base = '/api/admin/mcp-connections';
      // Allowed routes pass auth and reach the (unconfigured, generic 400) handler.
      for (const [m, p] of [['GET', base], ['POST', base + '/login'], ['POST', base + '/login/' + id + '/complete'],
        ['DELETE', base + '/login/' + id], ['POST', base + '/revoke']]) {
        const response = await call(m, p);
        assert.equal(response.status, 400, m + ' ' + p);
        assert.equal((await response.json()).error.includes('MCP connection operation failed'), true);
      }
      for (const [m, p] of [['POST', base], ['GET', base + '/login'], ['GET', base + '/revoke'], ['DELETE', base + '/revoke'],
        ['POST', base + '/login/' + id], ['GET', base + '/login/' + id + '/complete'], ['DELETE', base + '/login/' + id + '/complete'],
        ['POST', base + '/login/not-a-uuid/complete'], ['DELETE', base + '/login/' + id + '/x'], ['GET', base + '/other']]) {
        assert.equal((await call(m, p)).status, 401, m + ' ' + p);
      }
      process.exit(0);
    `], { cwd: root, env: { PATH: process.env.PATH || '', SECRETS_DIR: root, LOG_LEVEL: 'silent',
      HTTP_HANDLER: new URL('./http/server.ts', import.meta.url).href }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a failed login lists only a short error code; other error text is omitted', () => {
  const { root, accounts, mcp } = setup();
  try {
    const { id } = mcp.start({ service: 'notes', project: 'alpha' });
    const status = path.join(accounts, 'mcp', 'attempts', id, 'status.json');
    fs.writeFileSync(status, JSON.stringify({ state: 'failed', error: 'issuer_mismatch' }));
    expect(mcp.list().logins[0]).toMatchObject({ state: 'failed', error: 'issuer_mismatch' });
    for (const error of ['see https://evil.example/x', 'has spaces', 'UPPER', 'a'.repeat(65), 7]) {
      fs.writeFileSync(status, JSON.stringify({ state: 'failed', error }));
      expect(mcp.list().logins[0]?.error).toBeUndefined();
    }
    fs.writeFileSync(status, JSON.stringify({ state: 'starting', error: 'issuer_mismatch' }));
    expect(mcp.list().logins[0]?.error).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const status = (run: () => unknown) => { try { run(); } catch (error) { return error instanceof McpServiceError ? error.status : 'other'; } return 'ok'; };

test('admin services: PUT validates and refuses taken names, GET shows the source, login works and DELETE removes', () => {
  const { root, accounts, mcp } = setup();
  try {
    const file = path.join(accounts, 'mcp', 'services.json');
    const body = { url: 'https://admin.example.com/mcp', projects: ['alpha'], authHosts: ['auth.example.com'], clientId: 'cid', scopes: ['read'], mediateElicitation: true };
    expect(mcp.putService('wiki', body)).toEqual(body);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ services: { wiki: body } });

    // Invalid input, including keys that stay operator-only.
    for (const bad of [{ ...body, clientSecretEnv: 'WIKI_SECRET' }, { ...body, redirectUri: 'https://x.example.com/cb' }, { ...body, auth: 'none' },
      { ...body, extra: 1 }, { ...body, mediateElicitation: 'yes' }, { ...body, url: 'http://admin.example.com/mcp' }, { ...body, projects: [] }, null, []]) {
      expect(status(() => mcp.putService('other', bad))).toBe(400);
    }
    expect(status(() => mcp.putService('bad--name', body))).toBe(400);
    // Taken by a relay-clients file, or by a project integration route.
    expect(status(() => mcp.putService('notes', body))).toBe(409);
    fs.writeFileSync(path.join(accounts, 'accounts.json'), JSON.stringify([{ id: ID, credentialId: ID, provider: 'custom', label: 'crm', scope: 'project',
      project: { stack: 'demo-site', instance: 'demo-app' }, containers: ['demo-1'], allow: [{ method: 'GET', path: '/x' }],
      route: 'crm', host: 'crm.example.com', pathPrefix: '', auth: { type: 'bearer' } }]));
    expect(status(() => mcp.putService('crm', body))).toBe(409);

    const listed = mcp.list().services;
    expect(listed.find(s => s.service === 'notes')).toMatchObject({ source: 'operator' });
    expect(listed.find(s => s.service === 'notes')).not.toHaveProperty('url');
    expect(listed.find(s => s.service === 'wiki')).toMatchObject({ source: 'admin', host: 'admin.example.com', ...body, projects: [{ project: 'alpha', state: 'loginRequired' }] });
    expect(mcp.start({ service: 'wiki', project: 'alpha' }).id).toMatch(/^[0-9a-f-]{36}$/);

    // A relay-clients file that later defines the name wins over the registry entry.
    fs.writeFileSync(path.join(root, 'clients', 'extra.json'), JSON.stringify({ services: { wiki: { auth: 'mcp-oauth', url: 'https://file.example.com/mcp', projects: ['beta'] } } }));
    expect(mcp.list().services.find(s => s.service === 'wiki')).toMatchObject({ source: 'operator', host: 'file.example.com' });
    expect(status(() => mcp.deleteService('wiki'))).toBe(409);
    fs.rmSync(path.join(root, 'clients', 'extra.json'));

    expect(status(() => mcp.deleteService('missing'))).toBe(404);
    expect(status(() => mcp.deleteService('__proto__'))).toBe(404);
    expect(status(() => mcp.deleteService('notes'))).toBe(409);
    mcp.deleteService('wiki');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ services: {} });
    expect(() => mcp.start({ service: 'wiki', project: 'alpha' })).toThrow();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('admin services: create-only PUT refuses an existing name and leaves the registry untouched', () => {
  const { root, accounts, mcp } = setup();
  try {
    const file = path.join(accounts, 'mcp', 'services.json');
    const first = { url: 'https://admin.example.com/mcp', projects: ['alpha'] };
    expect(mcp.putService('wiki', first, { createOnly: true })).toEqual(first);
    const before = fs.readFileSync(file);
    expect(status(() => mcp.putService('wiki', { url: 'https://other.example.com/mcp', projects: ['beta'] }, { createOnly: true }))).toBe(412);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    // Validation and name conflicts keep their own status.
    expect(status(() => mcp.putService('wiki', null, { createOnly: true }))).toBe(400);
    expect(status(() => mcp.putService('notes', first, { createOnly: true }))).toBe(409);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('admin services are limited to 50', () => {
  const { root, mcp } = setup();
  try {
    for (let i = 0; i < 50; i++) mcp.putService('svc' + i, { url: 'https://mcp.example.com/mcp', projects: ['alpha'] });
    expect(status(() => mcp.putService('one-more', { url: 'https://mcp.example.com/mcp', projects: ['alpha'] }))).toBe(409);
    // Replacing an existing entry is not a new service.
    expect(mcp.putService('svc0', { url: 'https://mcp.example.com/v2', projects: ['beta'] })).toMatchObject({ projects: ['beta'] });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('login mode: validated in PUT, listed on admin and operator services, paste callback for token, and mode change resets listed status', () => {
  const { root, accounts, mcp } = setup();
  try {
    fs.writeFileSync(path.join(root, 'clients', 'token-op.json'), JSON.stringify({ services: {
      opBrain: { auth: 'mcp-oauth', url: 'https://op-brain.example.com/mcp', projects: ['alpha'], login: 'token' },
    } }));
    const tokenEntry = { url: 'https://brain.example.com/mcp', projects: ['alpha'], login: 'token' as const };
    expect(mcp.putService('brain', tokenEntry)).toEqual(tokenEntry);
    for (const bad of [
      { ...tokenEntry, login: 'bearer' }, { ...tokenEntry, login: '' }, { ...tokenEntry, login: null },
      { ...tokenEntry, authHosts: ['auth.example.com'] }, { ...tokenEntry, clientId: 'cid' }, { ...tokenEntry, scopes: ['read'] },
      { ...tokenEntry, clientSecretEnv: 'SECRET' }, { ...tokenEntry, redirectUri: 'https://x.example.com/cb' },
    ]) expect(status(() => mcp.putService('bad-token', bad))).toBe(400);

    const listed = mcp.list().services;
    expect(listed.find(s => s.service === 'notes')).toMatchObject({ source: 'operator', login: 'oauth' });
    expect(listed.find(s => s.service === 'opBrain')).toMatchObject({ source: 'operator', login: 'token' });
    expect(listed.find(s => s.service === 'brain')).toMatchObject({ source: 'admin', login: 'token' });

    // Even with a valid returnOrigin, a token service never advertises Board redirect callback.
    const { id } = mcp.start({ service: 'brain', project: 'alpha', returnOrigin: 'https://board.example.com' });
    expect(mcp.list().logins.find(l => l.id === id)?.callback).toBe('paste');
    mcp.cancel(id);

    // Status written under one login mode becomes loginRequired once the service switches modes.
    fs.mkdirSync(path.join(accounts, 'mcp', 'status'), { recursive: true });
    fs.writeFileSync(path.join(accounts, 'mcp', 'status', 'brain--alpha.json'), JSON.stringify({ state: 'connected', login: 'token', updatedAt: Date.now() }));
    expect(mcp.list().services.find(s => s.service === 'brain')?.projects).toEqual([{ project: 'alpha', state: 'connected' }]);
    mcp.putService('brain', { url: 'https://brain.example.com/mcp', projects: ['alpha'], login: 'oauth' });
    expect(mcp.list().services.find(s => s.service === 'brain')?.projects).toEqual([{ project: 'alpha', state: 'loginRequired' }]);
    // Legacy OAuth status (no login field) also resets when switched to token.
    fs.writeFileSync(path.join(accounts, 'mcp', 'status', 'brain--alpha.json'), JSON.stringify({ state: 'connected', updatedAt: Date.now() }));
    expect(mcp.list().services.find(s => s.service === 'brain')?.projects).toEqual([{ project: 'alpha', state: 'connected' }]);
    mcp.putService('brain', tokenEntry);
    expect(mcp.list().services.find(s => s.service === 'brain')?.projects).toEqual([{ project: 'alpha', state: 'loginRequired' }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/** Plays the relay: answers every request directory of `parent` (app views by default) with `respond(request)` as result.json. */
function fakeRelay(accounts: string, respond: (request: Record<string, unknown>) => unknown, parent = 'app-views') {
  const requests: Record<string, unknown>[] = [];
  const timer = setInterval(() => {
    const dir = path.join(accounts, 'mcp', parent);
    for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const request = path.join(dir, id, 'request.json');
      if (!/^[0-9a-f-]{36}$/.test(id) || !fs.existsSync(request)) continue;
      requests.push(JSON.parse(fs.readFileSync(request, 'utf8')));
      fs.rmSync(request);
      // Like the relay: write, then rename, so Box never reads half a file.
      fs.writeFileSync(path.join(dir, id, '.result.tmp'), JSON.stringify(respond(requests.at(-1)!)));
      fs.renameSync(path.join(dir, id, '.result.tmp'), path.join(dir, id, 'result.json'));
    }
  }, 10);
  return { requests, stop: () => clearInterval(timer) };
}

const appViewFailure = async (run: Promise<unknown>): Promise<Array<string | number>> => {
  try { await run; } catch (error) { return error instanceof McpAppViewError ? [error.status, error.code] : ['other', String(error)]; }
  return ['ok'];
};
const VIEW = { resourceUri: 'ui://notes/view', mimeType: 'text/html;profile=mcp-app', html: '<p>x</p>', prefersBorder: false,
  csp: { connectDomains: ['https://a.example.com'], resourceDomains: [], frameDomains: [], baseUriDomains: [] } };

test('appView publishes a private request, returns the relay result with only the documented fields and removes the directory', async () => {
  const { root, accounts, mcp } = setup();
  const relay = fakeRelay(accounts, request => ({ view: { ...VIEW, extra: 'dropped', csp: { ...VIEW.csp, connectDomains: ['https://a.example.com', 'javascript:x'], scriptSrc: ['*'] } }, request }));
  try {
    const modes: number[] = [];
    const watcher = setInterval(() => {
      const dir = path.join(accounts, 'mcp', 'app-views');
      for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const file = path.join(dir, id, 'request.json');
        if (fs.existsSync(file)) modes.push(fs.statSync(file).mode & 0o777);
      }
    }, 1);
    const result = await mcp.appView({ service: 'notes', project: 'alpha', tool: 'show' });
    clearInterval(watcher);
    expect(result).toEqual({ view: VIEW });
    expect(relay.requests).toEqual([{ service: 'notes', project: 'alpha', tool: 'show' }]);
    expect(modes.every(mode => mode === 0o600)).toBe(true);
    expect(fs.readdirSync(path.join(accounts, 'mcp', 'app-views'))).toEqual([]);
  } finally { relay.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('appView passes the call arguments to the relay and returns the kept toolResult; a bad arguments value or toolResult is refused', async () => {
  const { root, accounts, mcp } = setup();
  const toolResult = { structuredContent: { rows: [1] } };
  let answer: unknown = { view: VIEW, toolResult };
  const relay = fakeRelay(accounts, () => answer);
  try {
    const call = { service: 'notes', project: 'alpha', tool: 'show' };
    expect(await mcp.appView({ ...call, arguments: { a: 1 } })).toEqual({ view: VIEW, toolResult });
    expect(relay.requests).toEqual([{ ...call, arguments: { a: 1 } }]);
    answer = { view: VIEW };
    expect(await mcp.appView({ ...call, arguments: {} })).toEqual({ view: VIEW });
    for (const bad of [null, [], 'x', 5]) {
      expect(await appViewFailure(mcp.appView({ ...call, arguments: bad as unknown as Record<string, unknown> }))).toEqual([400, 'invalid_request']);
    }
    expect(relay.requests).toHaveLength(2);
    for (const badResult of [[], 'x', null]) {
      answer = { view: VIEW, toolResult: badResult };
      expect(await appViewFailure(mcp.appView({ ...call, arguments: {} }))).toEqual([502, 'upstream_failed']);
    }
  } finally { relay.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('appView refuses a bad tool name or an unlisted target before anything is published', async () => {
  const { root, accounts, mcp } = setup();
  try {
    for (const tool of ['', 'a b', 'x'.repeat(129), 'tool;rm', 'é', 7]) {
      expect(await appViewFailure(mcp.appView({ service: 'notes', project: 'alpha', tool: tool as string }))).toEqual([400, 'invalid_request']);
    }
    for (const target of [{ service: 'notes', project: 'beta' }, { service: 'nope', project: 'alpha' }, { service: '__proto__', project: 'alpha' }]) {
      expect(await appViewFailure(mcp.appView({ ...target, tool: 'show' }))).toEqual([404, 'unknown_target']);
    }
    expect(fs.existsSync(path.join(accounts, 'mcp', 'app-views'))).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('appView maps the relay answer to fixed codes; unknown or malformed answers are upstream_failed and never carry upstream text', async () => {
  const { root, accounts, mcp } = setup();
  let answer: unknown = { view: null };
  const relay = fakeRelay(accounts, () => answer);
  try {
    const ask = () => mcp.appView({ service: 'notes', project: 'alpha', tool: 'show' });
    expect(await ask()).toEqual({ view: null });
    const cases: Array<[string, Array<string | number>]> = [['not_connected', [409, 'not_connected']], ['unknown_target', [404, 'unknown_target']], ['busy', [429, 'busy']],
      ['timeout', [504, 'timeout']], ['upstream_failed', [502, 'upstream_failed']], ['Bearer secret-token said no', [502, 'upstream_failed']], ['__proto__', [502, 'upstream_failed']]];
    for (const [error, expected] of cases) {
      answer = { error };
      expect(await appViewFailure(ask())).toEqual(expected);
    }
    for (const bad of [{}, { view: 'x' }, { view: { ...VIEW, mimeType: 'text/html' } }, { view: { ...VIEW, resourceUri: 'https://evil.example.com' } },
      { view: { ...VIEW, html: 5 } }, { view: { ...VIEW, prefersBorder: 'yes' } }]) {
      answer = bad;
      expect(await appViewFailure(ask())).toEqual([502, 'upstream_failed']);
    }
    // An answer above 4 MiB (a 2 MiB view and a 2 MiB tool result) is not read.
    answer = { view: { ...VIEW, html: 'x'.repeat(4 * 1024 * 1024 + 64 * 1024) } };
    expect(await appViewFailure(ask())).toEqual([502, 'upstream_failed']);
  } finally { relay.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('appView times out without a result, removes its directory, and answers busy for a fifth request in flight', async () => {
  const { root, accounts } = setup();
  const mcp = new McpConnections({ directory: accounts, clientsDirectory: path.join(root, 'clients'), appViewTimeoutMs: 300 });
  try {
    const ask = () => appViewFailure(mcp.appView({ service: 'notes', project: 'alpha', tool: 'show' }));
    const first = Array.from({ length: 4 }, ask);
    expect(await ask()).toEqual([429, 'busy']);
    expect(await Promise.all(first)).toEqual(Array.from({ length: 4 }, () => [504, 'timeout']));
    expect(fs.readdirSync(path.join(accounts, 'mcp', 'app-views'))).toEqual([]);
    // The slots are free again.
    expect(await ask()).toEqual([504, 'timeout']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const TOOL_CALL = { service: 'notes', project: 'alpha', viewTool: 'show', tool: 'save', arguments: { text: 'hello' } };

test('appToolCall publishes only the target, names and arguments, and returns just content, structuredContent and isError', async () => {
  const { root, accounts, mcp } = setup();
  const relay = fakeRelay(accounts, () => ({ result: { content: [{ type: 'text', text: 'saved' }], structuredContent: { id: 1 }, isError: false, _meta: { x: 1 }, resultType: 'complete' } }), 'app-tool-calls');
  try {
    expect(await mcp.appToolCall({ ...TOOL_CALL, service: 'notes', project: 'alpha' })).toEqual({ result: { content: [{ type: 'text', text: 'saved' }], structuredContent: { id: 1 }, isError: false } });
    expect(relay.requests).toEqual([TOOL_CALL]);
    expect(fs.readdirSync(path.join(accounts, 'mcp', 'app-tool-calls'))).toEqual([]);
  } finally { relay.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('appToolCall refuses bad names and arguments before publishing, and an unlisted target as unknown_service', async () => {
  const { root, accounts, mcp } = setup();
  try {
    const bad: Array<Record<string, unknown>> = [{ tool: 'a b' }, { viewTool: '' }, { tool: 7 }, { arguments: [] }, { arguments: 'x' }, { arguments: null },
      { arguments: { big: 'x'.repeat(64 * 1024) } }];
    for (const change of bad) expect(await appViewFailure(mcp.appToolCall({ ...TOOL_CALL, ...change } as typeof TOOL_CALL))).toEqual([400, 'invalid_request']);
    for (const target of [{ project: 'beta' }, { service: 'nope' }, { service: '__proto__' }]) {
      expect(await appViewFailure(mcp.appToolCall({ ...TOOL_CALL, ...target }))).toEqual([404, 'unknown_service']);
    }
    expect(fs.existsSync(path.join(accounts, 'mcp', 'app-tool-calls'))).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('appToolCall maps the relay answer to fixed codes; unknown or malformed answers are upstream_failed', async () => {
  const { root, accounts, mcp } = setup();
  let answer: unknown = { result: {} };
  const relay = fakeRelay(accounts, () => answer, 'app-tool-calls');
  try {
    const ask = () => mcp.appToolCall(TOOL_CALL);
    expect(await ask()).toEqual({ result: {} });
    const cases: Array<[string, Array<string | number>]> = [['not_connected', [409, 'not_connected']], ['unknown_target', [404, 'unknown_service']], ['busy', [429, 'busy']],
      ['timeout', [504, 'timeout']], ['no_view', [404, 'no_view']], ['tool_not_allowed', [403, 'tool_not_allowed']], ['result_too_large', [502, 'result_too_large']],
      ['upstream_failed', [502, 'upstream_failed']], ['Bearer secret-token said no', [502, 'upstream_failed']], ['__proto__', [502, 'upstream_failed']]];
    for (const [error, expected] of cases) {
      answer = { error };
      expect(await appViewFailure(ask())).toEqual(expected);
    }
    for (const bad of [{}, { result: 'x' }, { result: [] }, { result: { content: 'x' } }, { result: { isError: 'no' } }, { result: { structuredContent: [] } }]) {
      answer = bad;
      expect(await appViewFailure(ask())).toEqual([502, 'upstream_failed']);
    }
  } finally { relay.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('appToolCall and appView share the cap of four in flight; a tool call waits up to the longer limit', async () => {
  const { root, accounts } = setup();
  const mcp = new McpConnections({ directory: accounts, clientsDirectory: path.join(root, 'clients'), appViewTimeoutMs: 300, appToolCallTimeoutMs: 300 });
  try {
    const first = [appViewFailure(mcp.appView({ service: 'notes', project: 'alpha', tool: 'show' })), ...Array.from({ length: 3 }, () => appViewFailure(mcp.appToolCall(TOOL_CALL)))];
    expect(await appViewFailure(mcp.appToolCall(TOOL_CALL))).toEqual([429, 'busy']);
    expect(await Promise.all(first)).toEqual(Array.from({ length: 4 }, () => [504, 'timeout']));
    expect(fs.readdirSync(path.join(accounts, 'mcp', 'app-tool-calls'))).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
