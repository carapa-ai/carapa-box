import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuredMcpOAuthServices } from './api-relay/mcp-oauth.mjs';
import { applyMcpServiceRegistry, readMcpServiceRegistry } from './api-relay/provider-account-config.mjs';

const notes = { url: 'https://mcp.example.com/mcp', projects: ['alpha'] };

function withRegistry(content, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-registry-'));
  try {
    if (content !== undefined) {
      fs.mkdirSync(path.join(dir, 'mcp'));
      fs.writeFileSync(path.join(dir, 'mcp', 'services.json'), typeof content === 'string' ? content : JSON.stringify(content));
    }
    return run(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the registry reader reads valid entries and rejects the whole file for an invalid entry or unknown key', () => {
  expect(withRegistry(undefined, readMcpServiceRegistry)).toEqual({});
  const valid = { url: 'https://mcp.example.com/mcp', projects: ['alpha'], authHosts: ['auth.example.com'], clientId: 'c', scopes: ['read'] };
  const validToken = { url: 'https://mcp.example.com/mcp', projects: ['alpha'], login: 'token', mediateElicitation: true };
  expect(withRegistry({ services: { notes: valid, brain: validToken } }, readMcpServiceRegistry)).toEqual({ notes: valid, brain: validToken });
  const invalid = [
    { services: { notes: { ...notes, extra: 1 } } },
    { services: { notes: { ...notes, clientSecretEnv: 'SECRET_ENV', clientId: 'c' } } },
    { services: { notes: { ...notes, redirectUri: 'https://x.example.com/cb' } } },
    { services: { notes: { ...notes, auth: 'mcp-oauth' } } },
    { services: { notes: { ...notes, login: 'bearer' } } },
    { services: { notes: { ...notes, login: 'token', authHosts: ['auth.example.com'] } } },
    { services: { notes: { ...notes, login: 'token', clientId: 'c' } } },
    { services: { notes: { ...notes, login: 'token', scopes: ['read'] } } },
    { services: { notes: { ...notes, url: 'http://mcp.example.com/mcp' } } },
    { services: { notes: { ...notes, projects: [] } } },
    { services: { 'bad--name': notes } },
    { services: { anthropic: notes } },
    { services: { notes: [] } },
    { services: Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['svc' + i, notes])) },
    { services: { notes }, other: true },
    { services: [] },
  ];
  for (const content of invalid) expect(() => withRegistry(content, readMcpServiceRegistry)).toThrow();
  expect(() => withRegistry('{"services":{"__proto__":{"url":"https://mcp.example.com/mcp","projects":["a"]}}}', readMcpServiceRegistry)).toThrow();
  expect(() => withRegistry('not json', readMcpServiceRegistry)).toThrow();
});

test('the relay merge adds registry services as mcp-oauth, lets operator definitions win and ignores an invalid registry', () => {
  const base = {
    defaults: { providers: { anthropic: { auth: 'none' } }, services: { fromfile: { auth: 'mcp-oauth', ...notes, url: 'https://file.example.com/mcp' } } },
    clients: [{ name: 'c1', patterns: ['c1-*'], providers: { github: { auth: 'none' } }, services: {}, isolation: 'shared' }],
    projectGrants: [{ name: 'crm' }],
  };
  const logs = [];
  const merged = withRegistry({ services: { fromfile: notes, github: notes, crm: notes, admin: notes } },
    dir => applyMcpServiceRegistry(dir, base, line => logs.push(line)));
  expect(Object.keys(merged.defaults.services).sort()).toEqual(['admin', 'fromfile']);
  expect(merged.defaults.services.admin).toEqual({ ...notes, auth: 'mcp-oauth' });
  expect(merged.defaults.services.fromfile.url).toBe('https://file.example.com/mcp');
  expect(logs).toHaveLength(3);
  // The merged result passes the relay's own conflict check.
  expect([...configuredMcpOAuthServices(merged.defaults, merged.clients).keys()].sort()).toEqual(['admin', 'fromfile']);

  const noDefaults = withRegistry({ services: { admin: notes } }, dir => applyMcpServiceRegistry(dir, { defaults: null, clients: [] }, () => {}));
  expect(Object.keys(noDefaults.defaults.services)).toEqual(['admin']);

  logs.length = 0;
  const unchanged = withRegistry({ services: { admin: { ...notes, extra: 1 } } }, dir => applyMcpServiceRegistry(dir, base, line => logs.push(line)));
  expect(unchanged).toBe(base);
  expect(logs).toHaveLength(1);
});
