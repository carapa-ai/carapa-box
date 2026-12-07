import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as z from 'zod';
import { getEgressProxyDir } from './config.js';
// @ts-ignore -- plain Node module shared with the standalone relay
import { configuredMcpOAuthServices, usesBoardCallback, validateMcpOAuthConfig, validReturnOrigin } from '../egress-proxy/api-relay/mcp-oauth.mjs';
// @ts-ignore -- plain Node module shared with the standalone relay
import { APP_VIEW_MIME, APP_VIEW_TOOL, sanitizeCsp } from '../egress-proxy/api-relay/mcp-app-view.mjs';
// @ts-ignore -- shared with the standalone relay
import { MCP_SERVICE_LIMIT, integrationRoute, readAccountRegistry, readMcpServiceRegistry, routeDefined, validateMcpServiceEntry } from '../egress-proxy/api-relay/provider-account-config.mjs';
// @ts-ignore -- plain Node module shared with the standalone relay
import { readRelayConfigs } from '../egress-proxy/api-relay/api-relay.mjs';

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

type LoginMode = 'oauth' | 'token';
type ServiceConfig = { url: string; projects: string[]; login?: LoginMode; authHosts?: string[]; clientId?: string; scopes?: string[]; mediateElicitation?: boolean; explicitRedirectUri?: boolean };
type NormalisedServiceConfig = ServiceConfig & { login: LoginMode };
type Target = { service: string; project: string };

const loginStartSchema = z.object({
  service: z.string(),
  project: z.string(),
  returnOrigin: z.string().refine((value): boolean => Boolean(validReturnOrigin(value)), 'Invalid returnOrigin').optional(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_VALUE_BYTES = 16 * 1024;
const MAX_PENDING = 16;
const ATTEMPT_TTL_MS = 15 * 60_000;
const IN_FLIGHT_STATES = ['starting', 'awaitingCallback'];
const PUBLIC_ATTEMPT_STATES = [...IN_FLIGHT_STATES, 'failed'];
const ERROR_CODE = /^[a-z_]{1,64}$/;
const PROJECT_STATES = ['connected', 'loginRequired', 'refreshFailed'];
const MAX_APP_VIEWS = 4;
const APP_VIEW_TIMEOUT_MS = 25_000;
const APP_VIEW_POLL_MS = 50;
// The relay holds the view to 2 MiB and a kept tool result to 2 MiB.
const APP_VIEW_RESULT_BYTES = 4 * 1024 * 1024 + 64 * 1024;
const APP_VIEW_ERRORS: Record<string, AppViewStatus> = { not_connected: 409, unknown_target: 404, busy: 429, timeout: 504 };
const APP_TOOL_CALL_TIMEOUT_MS = 65_000;
const APP_TOOL_CALL_ARGUMENTS_BYTES = 64 * 1024;
const APP_TOOL_CALL_RESULT_BYTES = 2 * 1024 * 1024 + 1024;
const APP_TOOL_CALL_ERRORS: Record<string, AppViewStatus> = { not_connected: 409, unknown_target: 404, busy: 429, timeout: 504,
  no_view: 404, tool_not_allowed: 403, result_too_large: 502 };

type AppViewStatus = 400 | 403 | 404 | 409 | 429 | 502 | 504;
type AppToolCallResult = { content?: unknown[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type AppView = { resourceUri: string; mimeType: string; html: string; csp: unknown; prefersBorder: boolean | null };
type AppViewResult = { view: AppView | null; toolResult?: Record<string, unknown> };

/** A refusal of a service change; its message is fixed text and safe to show the admin. */
export class McpServiceError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 412) { super(message); }
}

/** A refused app-view request; `code` is one of the fixed codes of the route and safe to return. */
export class McpAppViewError extends Error {
  constructor(readonly code: string, readonly status: AppViewStatus) { super(code); }
}

function writePrivate(file: string, value: unknown) {
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); } finally { fs.rmSync(temporary, { force: true }); }
}

function readPrivate(file: string, maxBytes = 1024 * 1024): Record<string, unknown> | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/**
 * Box side of the relay's MCP OAuth file protocol under <PROVIDER_ACCOUNTS_DIR>/mcp.
 * Box only writes request.json / callback.json / revoke.json inside attempts and
 * never reads credentials, so tokens cannot reach Board.
 */
export class McpConnections {
  constructor(private options: { directory: string; clientsDirectory: string; appViewTimeoutMs?: number; appToolCallTimeoutMs?: number }) {}

  private appViewsInFlight = 0;

  private root() {
    if (!path.isAbsolute(this.options.directory)) throw new Error('MCP connections are not configured');
    for (const child of ['', 'mcp', 'mcp/attempts', 'mcp/app-views', 'mcp/app-tool-calls']) {
      const target = path.join(this.options.directory, child);
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(target).isSymbolicLink()) throw new Error('MCP connection directory cannot be a symlink');
      fs.chmodSync(target, 0o700);
    }
    return path.join(this.options.directory, 'mcp');
  }

  /** The registry's services, or none when it is missing or invalid (the relay ignores it as a whole too). */
  private registry(): Record<string, ServiceConfig> {
    try { return readMcpServiceRegistry(this.options.directory); } catch { return {}; }
  }

  /** Relay-clients services plus the registry's; a name a relay-clients file defines is the operator's, as in the relay. */
  private load(): { services: Map<string, NormalisedServiceConfig>; admin: Set<string> } {
    const relay = readRelayConfigs(this.options.clientsDirectory);
    const services: Map<string, NormalisedServiceConfig> = configuredMcpOAuthServices(relay.defaults, relay.clients);
    const admin = new Set<string>();
    for (const [name, entry] of Object.entries(this.registry())) {
      if (routeDefined(relay, name)) continue;
      services.set(name, validateMcpOAuthConfig(name, entry));
      admin.add(name);
    }
    return { services, admin };
  }

  private services() { return this.load().services; }

  /** Creates or replaces an admin-managed service; `clientSecretEnv`, `redirectUri` and unknown keys are refused. `createOnly` refuses an existing name (412). */
  putService(name: string, input: unknown, options: { createOnly?: boolean } = {}): ServiceConfig {
    let entry: ServiceConfig;
    try { entry = validateMcpServiceEntry(name, input); } catch { throw new McpServiceError('Invalid MCP service', 400); }
    const root = this.root();
    if (routeDefined(readRelayConfigs(this.options.clientsDirectory), name)) throw new McpServiceError('MCP service name is defined by the relay configuration', 409);
    let integrationRoutes: string[];
    try {
      integrationRoutes = (readAccountRegistry(this.options.directory) as Array<Record<string, unknown>>)
        .filter(a => a.scope === 'project').map(a => integrationRoute(a).route);
    } catch { throw new Error('Provider accounts are unreadable'); }
    if (integrationRoutes.includes(name)) throw new McpServiceError('MCP service name is used by a project integration', 409);
    const services = readMcpServiceRegistry(this.options.directory);
    if (options.createOnly && Object.hasOwn(services, name)) throw new McpServiceError('MCP service already exists', 412);
    if (!Object.hasOwn(services, name) && Object.keys(services).length >= MCP_SERVICE_LIMIT) throw new McpServiceError('Too many MCP services', 409);
    writePrivate(path.join(root, 'services.json'), { services: { ...services, [name]: entry } });
    return entry;
  }

  /** Removes an admin-managed service; its stored credentials stay on disk. */
  deleteService(name: string) {
    const root = this.root();
    if (routeDefined(readRelayConfigs(this.options.clientsDirectory), name)) throw new McpServiceError('MCP service is defined by the relay configuration', 409);
    const services = readMcpServiceRegistry(this.options.directory);
    if (!Object.hasOwn(services, name)) throw new McpServiceError('Unknown MCP service', 404);
    delete services[name];
    writePrivate(path.join(root, 'services.json'), { services });
    return { ok: true };
  }

  private lookup(input: unknown): Target | undefined {
    const { service, project } = (input && typeof input === 'object' ? input : {}) as Partial<Target>;
    const config = typeof service === 'string' ? this.services().get(service) : undefined;
    return config && typeof project === 'string' && config.projects.includes(project) ? { service: service as string, project } : undefined;
  }

  private target(input: unknown): Target {
    const target = this.lookup(input);
    if (!target) throw new Error('Unknown MCP service or project');
    return target;
  }

  private attemptDirectory(id: unknown, root: string) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid login ID');
    const dir = path.join(root, 'attempts', id);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Unknown login');
    return dir;
  }

  private attemptIds(root: string) {
    return fs.readdirSync(path.join(root, 'attempts')).filter(id => UUID.test(id));
  }

  /** Login attempts Board can see (not revoke intents), with their relay-reported state. */
  private attempts(root: string) {
    const attempts = [];
    for (const id of this.attemptIds(root)) {
      const dir = path.join(root, 'attempts', id);
      const request = readPrivate(path.join(dir, 'request.json'));
      if (!request || fs.existsSync(path.join(dir, 'revoke.json'))) continue;
      const status = readPrivate(path.join(dir, 'status.json'));
      const state = status ? status.state : 'starting';
      if (typeof state !== 'string' || !PUBLIC_ATTEMPT_STATES.includes(state)) continue;
      attempts.push({ id, dir, request, status, state });
    }
    return attempts;
  }

  list() {
    const root = this.root();
    const { services: configured, admin } = this.load();
    const services = [...configured].map(([service, config]) => ({
      service, host: new URL(config.url).hostname, login: config.login,
      ...(admin.has(service) ? { source: 'admin' as const, url: config.url, authHosts: config.authHosts, clientId: config.clientId, scopes: config.scopes,
          mediateElicitation: config.mediateElicitation }
        : { source: 'operator' as const }),
      projects: config.projects.map(project => {
        const status = readPrivate(path.join(root, 'status', `${service}--${project}.json`));
        const state = status?.state;
        const statusLogin: LoginMode = status?.login === 'token' ? 'token' : 'oauth';
        return { project, state: PROJECT_STATES.includes(state as string) && statusLogin === config.login ? state : 'loginRequired' };
      }),
    }));
    const logins = this.attempts(root).map(({ id, dir, request, status, state }) => {
      // Whitelist public fields; the relay's attempt files never export secrets here.
      let authorizationUrl: string | undefined;
      if (typeof status?.authorizationUrl === 'string') {
        try { authorizationUrl = new URL(status.authorizationUrl).protocol === 'https:' ? status.authorizationUrl : undefined; } catch { /* Not a URL. */ }
      }
      const expiresAt = typeof status?.expiresAt === 'number' ? status.expiresAt : fs.lstatSync(dir).mtimeMs + ATTEMPT_TTL_MS;
      // Only the relay's short error codes are public; anything else could carry upstream text.
      const error = state === 'failed' && typeof status?.error === 'string' && ERROR_CODE.test(status.error) ? status.error : undefined;
      const serviceConfig = typeof request.service === 'string' ? configured.get(request.service) : undefined;
      const callback: 'board' | 'paste' = status
        ? (status.callback === 'board' ? 'board' : 'paste')
        : (usesBoardCallback(serviceConfig, request.returnOrigin) ? 'board' : 'paste');
      return { id, service: request.service, project: request.project, state, authorizationUrl, expiresAt, error, callback };
    });
    return { services, logins };
  }

  start(input: unknown) {
    const parsed = loginStartSchema.safeParse(input);
    if (!parsed.success) throw new Error('Invalid MCP login request');
    const target = this.target(parsed.data);
    const { returnOrigin } = parsed.data;
    const root = this.root();
    // Finished, failed or revoked attempts linger for the relay's TTL; only in-flight ones block.
    const inFlight = this.attempts(root).filter(a => IN_FLIGHT_STATES.includes(a.state));
    if (inFlight.length >= MAX_PENDING) throw new Error('Too many pending logins');
    if (inFlight.some(a => a.request.service === target.service && a.request.project === target.project)) {
      throw new Error('Cancel the existing login before starting another');
    }
    const request = returnOrigin !== undefined ? { ...target, returnOrigin } : target;
    return { id: this.publish(root, { 'request.json': request }) };
  }

  /** Builds the attempt privately, then renames it in so the relay never sees a partial one. */
  private publish(root: string, files: Record<string, unknown>, parent = 'attempts') {
    const id = crypto.randomUUID();
    const staging = path.join(root, parent, '.new-' + id);
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      for (const [name, value] of Object.entries(files)) writePrivate(path.join(staging, name), value);
      fs.renameSync(staging, path.join(root, parent, id));
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    return id;
  }

  complete(id: string, value: unknown) {
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > MAX_VALUE_BYTES) throw new Error('Invalid callback value');
    const dir = this.attemptDirectory(id, this.root());
    if (fs.existsSync(path.join(dir, 'revoke.json')) || fs.existsSync(path.join(dir, 'callback.json')) ||
        readPrivate(path.join(dir, 'status.json'))?.state !== 'awaitingCallback') throw new Error('Login is not waiting for input');
    writePrivate(path.join(dir, 'callback.json'), { value });
    return { ok: true };
  }

  cancel(id: string) {
    fs.rmSync(this.attemptDirectory(id, this.root()), { recursive: true, force: true });
    return { ok: true };
  }

  /**
   * Publishes one relay request under `mcp/<parent>/<uuid>/request.json`, waits for its `result.json` and removes the
   * directory. Shares the in-flight cap of 4 between app views and app tool calls; throws McpAppViewError('busy' | 'timeout').
   */
  private async askRelay(parent: 'app-views' | 'app-tool-calls', request: Record<string, unknown>, timeoutMs: number, maxBytes: number) {
    if (this.appViewsInFlight >= MAX_APP_VIEWS) throw new McpAppViewError('busy', 429);
    this.appViewsInFlight++;
    let dir: string | undefined;
    try {
      const root = this.root();
      const id = this.publish(root, { 'request.json': request }, parent);
      dir = path.join(root, parent, id);
      const file = path.join(dir, 'result.json');
      const deadline = Date.now() + timeoutMs;
      while (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        if (Date.now() >= deadline) throw new McpAppViewError('timeout', 504);
        await new Promise(resolve => setTimeout(resolve, APP_VIEW_POLL_MS));
      }
      return readPrivate(file, maxBytes);
    } finally {
      this.appViewsInFlight--;
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The MCP App view of one tool of a connected service, fetched by the relay with the project's token
   * (`mcp/app-views/<uuid>/{request,result}.json`). Resolves `{ view: null }` when the tool has none;
   * throws McpAppViewError with the route's fixed codes. With `arguments` the answer also carries `toolResult`
   * when the relay kept the result of that call (same tool, same arguments).
   */
  async appView(input: { service: string; project: string; tool: string; arguments?: Record<string, unknown> }): Promise<AppViewResult> {
    if (typeof input.tool !== 'string' || !APP_VIEW_TOOL.test(input.tool)) throw new McpAppViewError('invalid_request', 400);
    if (input.arguments !== undefined && !isRecord(input.arguments)) throw new McpAppViewError('invalid_request', 400);
    const target = this.lookup(input);
    if (!target) throw new McpAppViewError('unknown_target', 404);
    const request = { ...target, tool: input.tool, ...(input.arguments !== undefined && { arguments: input.arguments }) };
    return this.appViewResult(await this.askRelay('app-views', request, this.options.appViewTimeoutMs ?? APP_VIEW_TIMEOUT_MS, APP_VIEW_RESULT_BYTES));
  }

  /**
   * One `tools/call` of an app-visible tool of a service, made by the relay for a view of `viewTool`
   * (`mcp/app-tool-calls/<uuid>/{request,result}.json`). Only `service` and `project` pick the target; the relay
   * checks both tools against the service's `tools/list`. Throws McpAppViewError with the route's fixed codes.
   */
  async appToolCall(input: { service: string; project: string; viewTool: string; tool: string; arguments: Record<string, unknown> }): Promise<{ result: AppToolCallResult }> {
    const args: unknown = input.arguments;
    if (typeof input.tool !== 'string' || !APP_VIEW_TOOL.test(input.tool) || typeof input.viewTool !== 'string' || !APP_VIEW_TOOL.test(input.viewTool) ||
        !args || typeof args !== 'object' || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > APP_TOOL_CALL_ARGUMENTS_BYTES) {
      throw new McpAppViewError('invalid_request', 400);
    }
    const target = this.lookup(input);
    if (!target) throw new McpAppViewError('unknown_service', 404);
    const request = { ...target, viewTool: input.viewTool, tool: input.tool, arguments: input.arguments };
    return this.appToolCallResult(await this.askRelay('app-tool-calls', request, this.options.appToolCallTimeoutMs ?? APP_TOOL_CALL_TIMEOUT_MS, APP_TOOL_CALL_RESULT_BYTES));
  }

  /** Re-checks the relay's answer and keeps only `content`, `structuredContent` and `isError`; anything else is an upstream failure. */
  private appToolCallResult(result: Record<string, unknown> | undefined): { result: AppToolCallResult } {
    const failed = new McpAppViewError('upstream_failed', 502);
    if (!result) throw failed;
    if (typeof result.error === 'string') {
      // The relay's `unknown_target` is this route's `unknown_service`.
      if (result.error === 'unknown_target') throw new McpAppViewError('unknown_service', 404);
      const status = Object.hasOwn(APP_TOOL_CALL_ERRORS, result.error) ? APP_TOOL_CALL_ERRORS[result.error] : undefined;
      throw status ? new McpAppViewError(result.error, status) : failed;
    }
    const call = (result.result && typeof result.result === 'object' && !Array.isArray(result.result) ? result.result : undefined) as Record<string, unknown> | undefined;
    if (!call) throw failed;
    const { content, structuredContent, isError } = call;
    if ((content !== undefined && !Array.isArray(content)) || (isError !== undefined && typeof isError !== 'boolean') ||
        (structuredContent !== undefined && (!structuredContent || typeof structuredContent !== 'object' || Array.isArray(structuredContent)))) throw failed;
    return { result: { ...(content !== undefined && { content }), ...(structuredContent !== undefined && { structuredContent: structuredContent as Record<string, unknown> }),
      ...(isError !== undefined && { isError }) } };
  }

  /** Re-checks the relay's answer and keeps only the documented fields; anything else is an upstream failure. */
  private appViewResult(result: Record<string, unknown> | undefined): AppViewResult {
    const failed = new McpAppViewError('upstream_failed', 502);
    if (!result) throw failed;
    if (typeof result.error === 'string') {
      const status = Object.hasOwn(APP_VIEW_ERRORS, result.error) ? APP_VIEW_ERRORS[result.error] : undefined;
      throw status ? new McpAppViewError(result.error, status) : failed;
    }
    if (result.view === null) return { view: null };
    const view = (result.view && typeof result.view === 'object' ? result.view : {}) as Record<string, unknown>;
    const { resourceUri, html, prefersBorder } = view;
    if (typeof resourceUri !== 'string' || !resourceUri.startsWith('ui://') || view.mimeType !== APP_VIEW_MIME || typeof html !== 'string' ||
        (prefersBorder !== null && typeof prefersBorder !== 'boolean')) throw failed;
    if (result.toolResult !== undefined && !isRecord(result.toolResult)) throw failed;
    return { view: { resourceUri, mimeType: APP_VIEW_MIME, html, csp: sanitizeCsp(view.csp), prefersBorder },
      ...(result.toolResult !== undefined && { toolResult: result.toolResult }) };
  }

  revoke(input: unknown) {
    const target = this.target(input);
    this.publish(this.root(), { 'request.json': target, 'revoke.json': {} });
    return { ok: true };
  }
}

let instance: McpConnections | undefined;
export function configuredMcpConnections() {
  const directory = process.env.PROVIDER_ACCOUNTS_DIR;
  if (!directory) throw new Error('MCP connections are not configured in CarapaBox');
  return instance ||= new McpConnections({ directory,
    clientsDirectory: process.env.PROVIDER_RELAY_CLIENTS_DIR || path.join(getEgressProxyDir(), 'relay-clients') });
}
