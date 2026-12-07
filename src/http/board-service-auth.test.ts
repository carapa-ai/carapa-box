import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Board API credential manages relay tokens without granting general admin access', () => {
  // The real token store resolves its persistent path at import time. Keep this
  // round trip in a child with a private cwd, away from controller state.
  const root = mkdtempSync(join(tmpdir(), 'box-relay-auth-'));
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const { handleBunRequest } = await import(process.env.HTTP_HANDLER);
      const api = 'test-board-api';
      const admin = 'test-operator-admin';
      process.env.CARAPA_BOX_API_TOKEN = api;
      delete process.env.CARAPA_BOX_ADMIN_TOKEN;
      const endpoint = '/api/admin/relay-token/carapa-bot-test-agent-1';
      const call = (method, path, token, body) => handleBunRequest(new Request('http://localhost' + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }));
      for (const configuredAdmin of [undefined, admin]) {
        if (configuredAdmin) process.env.CARAPA_BOX_ADMIN_TOKEN = configuredAdmin;
        for (const suffix of ['', '?service=carapa-mail']) {
          const path = endpoint + suffix;
          assert.equal((await call('POST', path, api, { token: 'old-scoped-token' })).status, 200);
          assert.deepEqual(await (await call('GET', path, api)).json(), { token: 'old-scoped-token' });
          assert.equal((await call('PUT', path, api, { token: 'fresh-scoped-token' })).status, 200);
          assert.deepEqual(await (await call('GET', path, api)).json(), { token: 'fresh-scoped-token' });
          if (configuredAdmin) {
            assert.deepEqual(await (await call('GET', path, admin)).json(), { token: 'fresh-scoped-token' });
          }
          assert.equal((await call('DELETE', path, api)).status, 200);
          assert.equal((await call('GET', path, api)).status, 404);
        }
      }
      for (const token of [undefined, 'wrong-token']) {
        for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
          assert.equal((await call(method, endpoint, token, method === 'POST' || method === 'PUT' ? { token: 'rejected' } : undefined)).status, 401);
        }
      }
      for (const path of ['/api/admin/config', '/api/admin/stacks', '/api/admin/logs',
        '/api/admin/relay-token', '/api/admin/relay-token/test/extra', '/api/admin/relay-token-other/test']) {
        assert.equal((await call('GET', path, api)).status, 401);
      }
      assert.equal((await call('PATCH', endpoint, api)).status, 401);
      assert.equal((await call('GET', '/api/tools', admin)).status, 401);
      delete process.env.CARAPA_BOX_API_TOKEN;
      assert.equal((await call('GET', endpoint)).status, 401);
      // The production module owns maintenance timers; this disposable peer
      // has finished all requests and must not wait for those timers.
      process.exit(0);
    `], {
      cwd: root,
      env: {
        PATH: process.env.PATH || '',
        SECRETS_DIR: root,
        LOG_LEVEL: 'silent',
        HTTP_HANDLER: new URL('./server.ts', import.meta.url).href,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('relay-identity resolves a registered compose project and accepts the API token only on GET of that exact path', () => {
  const root = mkdtempSync(join(tmpdir(), 'box-relay-identity-'));
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const { handleBunRequest } = await import(process.env.HTTP_HANDLER);
      const { registerStackProject } = await import(process.env.POLICY);
      process.env.CARAPA_BOX_API_TOKEN = 'api';
      process.env.CARAPA_BOX_ADMIN_TOKEN = 'admin';
      registerStackProject('carapa-projects-carapa', 'carapa-projects');
      registerStackProject('carapa-projects', 'carapa-projects');
      registerStackProject('other', 'carapa-projects');
      const call = (method, path, token) => handleBunRequest(new Request('http://localhost' + path, {
        method, headers: token ? { Authorization: 'Bearer ' + token } : {} }));
      const base = '/api/admin/relay-identity/';
      for (const token of ['api', 'admin']) {
        const ok = await call('GET', base + 'carapa-projects-carapa', token);
        assert.equal(ok.status, 200);
        assert.deepEqual(await ok.json(), { stack: 'carapa-projects', instance: 'carapa' });
        for (const name of ['unknown', 'carapa-projects', 'other']) assert.equal((await call('GET', base + name, token)).status, 404);
        for (const name of ['bad.name', 'a%20b', 'x'.repeat(129)]) assert.equal((await call('GET', base + name, token)).status, 400);
      }
      for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await call(method, base + 'carapa-projects-carapa', 'api')).status, 401);
      for (const path of [base.slice(0, -1), base + 'a/b']) assert.equal((await call('GET', path, 'api')).status, 401);
      assert.equal((await call('GET', base + 'carapa-projects-carapa')).status, 401);
      process.exit(0);
    `], {
      cwd: root,
      env: {
        PATH: process.env.PATH || '',
        SECRETS_DIR: root,
        LOG_LEVEL: 'silent',
        HTTP_HANDLER: new URL('./server.ts', import.meta.url).href,
        POLICY: new URL('../network-policy.ts', import.meta.url).href,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the MCP app-tool-call route accepts the API token on exactly POST /api/admin/mcp-connections/app-tool-call, answers with the documented codes and audits names only', () => {
  const root = mkdtempSync(join(tmpdir(), 'box-mcp-app-tool-call-'));
  try {
    const clients = join(root, 'clients');
    mkdirSync(clients);
    writeFileSync(join(clients, 'default.json'), JSON.stringify({ services: {
      notes: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['alpha'] } } }));
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const { handleBunRequest } = await import(process.env.HTTP_HANDLER);
      process.env.CARAPA_BOX_API_TOKEN = 'api';
      process.env.CARAPA_BOX_ADMIN_TOKEN = 'admin';
      const route = '/api/admin/mcp-connections/app-tool-call';
      const call = (method, p, token, body) => handleBunRequest(new Request('http://localhost' + p, { method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }));
      const ok = { service: 'notes', project: 'alpha', viewTool: 'show', tool: 'save', arguments: { text: 'argument-secret' } };
      for (const [m, p] of [['GET', route], ['PUT', route], ['DELETE', route], ['POST', route + '/'], ['POST', route + '/x'], ['POST', route + 's']]) {
        assert.equal((await call(m, p, 'api', ok)).status, 401, m + ' ' + p);
      }
      assert.equal((await call('POST', route, undefined, ok)).status, 401);
      assert.equal((await call('GET', route, 'admin')).status, 405);

      const expectError = async (response, status, error) => {
        assert.equal(response.status, status);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await response.json(), { error });
      };
      delete process.env.PROVIDER_ACCOUNTS_DIR;
      await expectError(await call('POST', route, 'api', ok), 503, 'unavailable');
      process.env.PROVIDER_ACCOUNTS_DIR = process.env.ACCOUNTS;
      process.env.PROVIDER_RELAY_CLIENTS_DIR = process.env.CLIENTS;
      const { arguments: _arguments, ...withoutArguments } = ok;
      for (const body of ['not json', '[]', '{}', { ...ok, extra: 1 }, withoutArguments, { ...ok, arguments: [] }, { ...ok, arguments: 'x' }, { ...ok, arguments: null },
        { ...ok, viewTool: 5 }, { ...ok, tool: 'a b' }, { ...ok, arguments: { text: 'x'.repeat(97 * 1024) } },
        { ...ok, arguments: { text: 'x'.repeat(65 * 1024) } }]) await expectError(await call('POST', route, 'api', body), 400, 'invalid_request');
      await expectError(await call('POST', route, 'api', { ...ok, project: 'beta' }), 404, 'unknown_service');
      let answer = { error: 'tool_not_allowed' };
      setInterval(() => {
        const dir = path.join(process.env.ACCOUNTS, 'mcp', 'app-tool-calls');
        for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
          if (!fs.existsSync(path.join(dir, id, 'request.json')) || fs.existsSync(path.join(dir, id, 'result.json'))) continue;
          fs.writeFileSync(path.join(dir, id, '.result.tmp'), JSON.stringify(answer));
          fs.renameSync(path.join(dir, id, '.result.tmp'), path.join(dir, id, 'result.json'));
        }
      }, 10);
      await expectError(await call('POST', route, 'api', ok), 403, 'tool_not_allowed');
      answer = { error: 'no_view' };
      await expectError(await call('POST', route, 'api', ok), 404, 'no_view');
      answer = { error: 'text from upstream' };
      await expectError(await call('POST', route, 'admin', ok), 502, 'upstream_failed');
      answer = { result: { content: [{ type: 'text', text: 'saved' }], isError: false } };
      const done = await call('POST', route, 'api', ok);
      assert.equal(done.status, 200);
      assert.equal(done.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await done.json(), { result: { content: [{ type: 'text', text: 'saved' }], isError: false } });
      await (await import(process.env.AUDIT_MODULE)).flushAudit();
      const text = fs.readFileSync(process.env.AUDIT_LOG_PATH, 'utf8');
      const audit = text.trim().split('\\n').map(line => JSON.parse(line)).filter(entry => entry.command === 'app-tool-call');
      assert.equal(audit.length, 18);
      assert.deepEqual({ tool: audit.at(-1).tool, service: audit.at(-1).service, projectName: audit.at(-1).projectName, allowed: audit.at(-1).allowed, details: audit.at(-1).details },
        { tool: 'mcp-connections', service: 'notes', projectName: 'alpha', allowed: true, details: { viewTool: 'show', tool: 'save' } });
      // Names only: neither the arguments nor the result reach the audit log.
      assert.ok(!text.includes('argument-secret') && !text.includes('saved'));
      process.exit(0);
    `], {
      cwd: root,
      env: {
        PATH: process.env.PATH || '',
        SECRETS_DIR: root,
        LOG_LEVEL: 'silent',
        ACCOUNTS: join(root, 'accounts'),
        CLIENTS: clients,
        AUDIT_LOG_PATH: join(root, 'audit.jsonl'),
        AUDIT_MODULE: new URL('../audit.ts', import.meta.url).href,
        HTTP_HANDLER: new URL('./server.ts', import.meta.url).href,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the MCP app-view route accepts the API token on exactly POST /api/admin/mcp-connections/app-view and answers with the documented codes', () => {
  const root = mkdtempSync(join(tmpdir(), 'box-mcp-app-view-'));
  try {
    const clients = join(root, 'clients');
    mkdirSync(clients);
    writeFileSync(join(clients, 'default.json'), JSON.stringify({ services: {
      notes: { auth: 'mcp-oauth', url: 'https://mcp.example.com/mcp', projects: ['alpha'] } } }));
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const { handleBunRequest } = await import(process.env.HTTP_HANDLER);
      process.env.CARAPA_BOX_API_TOKEN = 'api';
      process.env.CARAPA_BOX_ADMIN_TOKEN = 'admin';
      const route = '/api/admin/mcp-connections/app-view';
      const call = (method, p, token, body) => handleBunRequest(new Request('http://localhost' + p, { method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }));
      const ok = { service: 'notes', project: 'alpha', tool: 'show' };
      // Not exactly this method and path: the API token is refused, as is anything without a token.
      for (const [m, p] of [['GET', route], ['PUT', route], ['DELETE', route], ['POST', route + '/'], ['POST', route + '/x'], ['POST', route + 's'],
        ['POST', '/api/admin/mcp-connections/app-view/login']]) assert.equal((await call(m, p, 'api', ok)).status, 401, m + ' ' + p);
      assert.equal((await call('POST', route, undefined, ok)).status, 401);
      assert.equal((await call('POST', route, 'wrong', ok)).status, 401);
      // The operator token reaches the same handler; other methods on the path are 405 there.
      assert.equal((await call('GET', route, 'admin')).status, 405);

      const expectError = async (response, status, error) => {
        assert.equal(response.status, status);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await response.json(), { error });
      };
      // Not configured: fixed 503.
      delete process.env.PROVIDER_ACCOUNTS_DIR;
      await expectError(await call('POST', route, 'api', ok), 503, 'unavailable');
      process.env.PROVIDER_ACCOUNTS_DIR = process.env.ACCOUNTS;
      process.env.PROVIDER_RELAY_CLIENTS_DIR = process.env.CLIENTS;
      // Bad bodies.
      for (const body of ['not json', '[]', '{}', { ...ok, extra: 1 }, { service: 'notes', project: 'alpha' }, { ...ok, tool: 'a b' }, { ...ok, tool: 5 },
        { ...ok, service: 7 }, { ...ok, tool: 'x'.repeat(17000) }, { ...ok, arguments: [] }, { ...ok, arguments: null }, { ...ok, arguments: 'x' },
        { ...ok, arguments: { text: 'x'.repeat(65 * 1024) } }]) await expectError(await call('POST', route, 'api', body), 400, 'invalid_request');
      await expectError(await call('POST', route, 'api', { ...ok, project: 'beta' }), 404, 'unknown_target');
      // A fake relay answers every request directory.
      let answer = { error: 'not_connected' };
      setInterval(() => {
        const dir = path.join(process.env.ACCOUNTS, 'mcp', 'app-views');
        for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
          if (!fs.existsSync(path.join(dir, id, 'request.json')) || fs.existsSync(path.join(dir, id, 'result.json'))) continue;
          // Like the relay: write, then rename, so Box never reads half a file.
          fs.writeFileSync(path.join(dir, id, '.result.tmp'), JSON.stringify(answer));
          fs.renameSync(path.join(dir, id, '.result.tmp'), path.join(dir, id, 'result.json'));
        }
      }, 10);
      await expectError(await call('POST', route, 'api', ok), 409, 'not_connected');
      // The call arguments (up to 64 KiB of body) are accepted and reach the relay in the request file.
      await expectError(await call('POST', route, 'api', { ...ok, arguments: { text: 'x'.repeat(40 * 1024) } }), 409, 'not_connected');
      answer = { error: 'text from upstream' };
      await expectError(await call('POST', route, 'admin', ok), 502, 'upstream_failed');
      answer = { view: null };
      const empty = await call('POST', route, 'api', ok);
      assert.equal(empty.status, 200);
      assert.equal(empty.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await empty.json(), { view: null });
      // One audit entry per request, with service and project. Appends are queued, so wait for them.
      await (await import(process.env.AUDIT_MODULE)).flushAudit();
      const audit = fs.readFileSync(process.env.AUDIT_LOG_PATH, 'utf8').trim().split('\\n').map(line => JSON.parse(line)).filter(entry => entry.command === 'app-view');
      assert.equal(audit.length, 19);
      assert.deepEqual(audit.at(-1) && { tool: audit.at(-1).tool, service: audit.at(-1).service, projectName: audit.at(-1).projectName, allowed: audit.at(-1).allowed },
        { tool: 'mcp-connections', service: 'notes', projectName: 'alpha', allowed: true });
      process.exit(0);
    `], {
      cwd: root,
      env: {
        PATH: process.env.PATH || '',
        SECRETS_DIR: root,
        LOG_LEVEL: 'silent',
        ACCOUNTS: join(root, 'accounts'),
        CLIENTS: clients,
        AUDIT_LOG_PATH: join(root, 'audit.jsonl'),
        AUDIT_MODULE: new URL('../audit.ts', import.meta.url).href,
        HTTP_HANDLER: new URL('./server.ts', import.meta.url).href,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
