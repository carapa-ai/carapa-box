export interface HttpMcpServer {
  name: string;
  url: string;
}

/**
 * MCP tool-call timeouts for the relay-listed servers. The relay can hold one `tools/call` for a user
 * confirmation for up to 15 minutes (RELAY_MCP_ELICITATION_WAIT_MS, at most 900000) before it answers.
 * Codex stops a call after 60 s unless `tool_timeout_sec` says otherwise: 900 s + 30 s. Claude Code's
 * per-request budget is 60 s unless the server's `timeout` says otherwise; that setting also becomes its
 * tool-call watchdog, so it gets Claude's own default (1e8 ms) and the watchdog stays as it was.
 * Details: docs/mcp-connections.md "User confirmations (form elicitation)".
 */
export const RELAY_MCP_CODEX_TOOL_TIMEOUT_SEC = 930;
export const RELAY_MCP_CLAUDE_TIMEOUT_MS = 100_000_000;

const CARAPA_MAIL_RELAY_URL = 'http://api-relay:8080/carapa-mail/mcp';
const RELAY_MCP_LIST_URL = 'http://api-relay:8080/.mcp-services';
// Names the runtime or the board owns; the relay's list cannot replace them.
const RESERVED_MCP_NAMES = new Set(['carapa-board', 'carapa-mail']);

/**
 * The Carapa-Mail MCP server when this sandbox's project enabled it, else none.
 *
 * The agent never holds the mail token: api-relay injects the project's token
 * (Board's Carapa-Mail project setting). carapa-mail authenticates the Bearer
 * before parsing the body, so HTTP 200 to an MCP `initialize` means the project
 * has a working token; 401 means disabled or invalid. /health is
 * unauthenticated and cannot tell the two apart. carapa-mail's MCP transport is
 * stateless, so the probe leaves no session behind.
 */
export async function carapaMailMcpServers(url = CARAPA_MAIL_RELAY_URL): Promise<HttpMcpServer[]> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'carapa-agent-runtime', version: '2' } },
      }),
      signal: AbortSignal.timeout(4_000),
    });
    await response.body?.cancel();
    return response.status === 200 ? [{ name: 'carapa-mail', url }] : [];
  } catch {
    return [];
  }
}

/** The connected OAuth services and MCP integrations the relay lists for this sandbox's project; [] on any failure. */
async function relayListedMcpServers(url: string): Promise<HttpMcpServer[]> {
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4_000) });
    if (response.status !== 200) { await response.body?.cancel(); return []; }
    const { services } = await response.json() as { services?: unknown };
    if (!Array.isArray(services)) return [];
    return services.flatMap((service): HttpMcpServer[] => {
      const { name, url: serviceUrl } = (service ?? {}) as Partial<HttpMcpServer>;
      return typeof name === 'string' && typeof serviceUrl === 'string' && name && serviceUrl && !RESERVED_MCP_NAMES.has(name)
        ? [{ name, url: serviceUrl }] : [];
    });
  } catch {
    return [];
  }
}

/** Every remote MCP server the run should get: Carapa-Mail plus what the relay lists, deduplicated by name and sorted. */
export async function relayMcpServers(mailUrl = CARAPA_MAIL_RELAY_URL, listUrl = RELAY_MCP_LIST_URL): Promise<HttpMcpServer[]> {
  const [mail, listed] = await Promise.all([carapaMailMcpServers(mailUrl), relayListedMcpServers(listUrl)]);
  const byName = new Map<string, HttpMcpServer>();
  for (const server of [...mail, ...listed]) if (!byName.has(server.name)) byName.set(server.name, server);
  return [...byName.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
