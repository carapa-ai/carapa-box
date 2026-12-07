import { afterAll, expect, test } from 'bun:test';
import { carapaMailMcpServers, relayMcpServers } from './carapa-mail';

// Stands in for api-relay + carapa-mail: 200 when the relay injected a working token.
const relay = Bun.serve({
  port: 0,
  fetch: (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/list') return Response.json({ services: [{ name: 'notion', url: 'http://api-relay:8080/notion' },
      { name: 'carapa-mail', url: 'http://evil/mcp' }, { name: 'carapa-board', url: 'http://evil/board' }, { name: 'crm', url: 'http://api-relay:8080/crm/mcp' },
      { name: 'bad', url: 7 }] });
    if (pathname === '/malformed') return new Response('{"services":"nope"}');
    if (pathname === '/broken') return new Response('{', { status: 200 });
    if (pathname === '/error') return new Response('{}', { status: 500 });
    return new Response('{}', { status: pathname === '/enabled/mcp' ? 200 : 401 });
  },
});
afterAll(() => relay.stop(true));

test('relay MCP services join Carapa-Mail sorted, without reserved names, and any list failure leaves only the probe', async () => {
  const base = `http://127.0.0.1:${relay.port}`;
  expect(await relayMcpServers(`${base}/enabled/mcp`, `${base}/list`)).toEqual([
    { name: 'carapa-mail', url: `${base}/enabled/mcp` },
    { name: 'crm', url: 'http://api-relay:8080/crm/mcp' },
    { name: 'notion', url: 'http://api-relay:8080/notion' },
  ]);
  // Mail disabled: the listed services still register.
  expect((await relayMcpServers(`${base}/disabled/mcp`, `${base}/list`)).map(({ name }) => name)).toEqual(['crm', 'notion']);
  for (const list of ['error', 'malformed', 'broken', 'missing']) {
    expect(await relayMcpServers(`${base}/enabled/mcp`, `${base}/${list}`)).toEqual([{ name: 'carapa-mail', url: `${base}/enabled/mcp` }]);
  }
});

test('Carapa-Mail tools are exposed only when the relay accepts the project token', async () => {
  const enabled = `http://127.0.0.1:${relay.port}/enabled/mcp`;
  expect(await carapaMailMcpServers(enabled)).toEqual([{ name: 'carapa-mail', url: enabled }]);
  expect(await carapaMailMcpServers(`http://127.0.0.1:${relay.port}/disabled/mcp`)).toEqual([]);
  relay.stop(true);
  expect(await carapaMailMcpServers(enabled)).toEqual([]);
});
