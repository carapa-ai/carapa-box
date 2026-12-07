/**
 * MCP App views for Board, with the project's token on an `mcp-oauth` service. Two request kinds, both
 * file intents (no HTTP route): Box writes <accountsDir>/mcp/<directory>/<uuid>/request.json and reads result.json.
 *
 * `app-views`: fetches the view address (`_meta.ui.resourceUri` from `tools/list`) and the view HTML
 * (`resources/read` of that `ui://` address) of one tool. The only JSON-RPC methods sent upstream are
 * `tools/list` and `resources/read` (modern path), and `initialize`, `notifications/initialized`,
 * `tools/list` and `resources/read` (legacy path); the request file picks only the tool name used for the
 * lookup, never a method, URL or resource address. This kind never sends `tools/call`. The relay also keeps
 * recent `tools/call` results of view tools in memory (mcp-app-results.mjs) and returns the one the request's
 * optional `arguments` select next to the view; `arguments` only selects it and is never sent upstream.
 *
 * `app-tool-calls`: one `tools/call` of an app-visible tool of the same service, made for a tool that has a
 * view. Upstream methods: `tools/list` and `tools/call` (modern path), and `initialize`,
 * `notifications/initialized`, `tools/list` and `tools/call` (legacy path), plus the session `DELETE`.
 * The request names the tool and its arguments, never a method, URL or another service. An elicitation
 * answer of a `mediateElicitation` service is handled by `mediateToolCall`, as for a sandbox call.
 *
 * The client is dual-era: it first sends `tools/list` as an MCP 2026-07-28 request (no handshake) and falls
 * back once to the legacy handshake when the server is not modern. Both kinds share one in-flight cap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { readJson, writeJson } from './mcp-oauth.mjs';
import { mediateToolCall, mediationActive, prepareCall } from './mcp-elicitation.mjs';
import { MAX_RESULT_BYTES, createAppResultStore, toolCallKey } from './mcp-app-results.mjs';

export const APP_VIEW_MIME = 'text/html;profile=mcp-app';
export const APP_VIEW_TOOL = /^[A-Za-z0-9_.\-/]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME_LIMIT = 128;
const MAX_IN_FLIGHT = 4;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_ARGUMENTS_BYTES = 64 * 1024;
const MAX_TOOL_CALL_REQUEST_BYTES = MAX_ARGUMENTS_BYTES + 4096;
const MAX_LISTINGS = 4;
const MAX_QUEUED_LISTINGS = 32;
const MAX_DECLARED = 500;
const FAILED_CHECK_TTL_MS = 10_000;
const TOOL_CALL_TIMEOUT_MS = 60_000;
const MAX_URI_LENGTH = 1024;
const MAX_PAGES = 10;
const MAX_CSP_ENTRIES = 20;
const DIRECTORY_TTL_MS = 2 * 60_000;
const DECLARED_TTL_MS = 2 * 60_000;
const SESSION_CLOSE_MS = 3000;
const CSP_KEYS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'];
const CSP_ENTRY = /^(https?|wss?):\/\/[A-Za-z0-9.*-]{1,253}(:[0-9]{1,5})?$/;
const PROTOCOL_VERSION = '2025-06-18';
export const MODERN_VERSION = '2026-07-28';
const ERA_TTL_MS = 60 * 60_000;
const MAX_ERAS = 50;
// HeaderMismatch, MissingRequiredClientCapability, UnsupportedProtocolVersion: a modern server refusing the request.
const MODERN_ERROR_CODES = new Set([-32020, -32021, -32022]);
const PLAIN_HEADER_VALUE = /^[\x21-\x7e](?:[\x20\t\x21-\x7e]*[\x21-\x7e])?$/;
const BASE64_SENTINEL = /^=\?base64\?.*\?=$/i;
const VERSION_HEADER = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_HEADER = /^[\x21-\x7e]{1,256}$/;
const CLIENT_CAPABILITIES = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [APP_VIEW_MIME] } } };
const CLIENT_INFO = { name: 'carapa-board', version: '1' };
const MODERN_META = { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
  'io.modelcontextprotocol/clientCapabilities': CLIENT_CAPABILITIES };

/** A failure with a fixed outcome code; upstream text never reaches a code. */
class AppViewError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** The four CSP domain lists with at most 20 valid entries each; `null` when the server sent no CSP object. */
export function sanitizeCsp(csp) {
  if (!csp || typeof csp !== 'object' || Array.isArray(csp)) return null;
  return Object.fromEntries(CSP_KEYS.map(key => [key, (Array.isArray(csp[key]) ? csp[key] : [])
    .filter(entry => typeof entry === 'string' && CSP_ENTRY.test(entry)).slice(0, MAX_CSP_ENTRIES)]));
}

/** The modern server did not answer like one; the caller runs the legacy handshake instead. */
class EraFallback extends Error {}

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** An `Mcp-Name` value: plain header-safe ASCII as is, anything else as `=?base64?<base64 of the UTF-8 value>?=`. */
export const headerValue = value => PLAIN_HEADER_VALUE.test(value) && !BASE64_SENTINEL.test(value)
  ? value : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;

/** The JSON-RPC error code of an error response body, or `undefined` when the body is not one. */
async function readErrorCode(upstream) {
  let received = 0;
  const chunks = [];
  for await (const chunk of upstream) {
    received += chunk.length;
    if (received > MAX_RESPONSE_BYTES) throw new AppViewError('upstream_failed');
    chunks.push(chunk);
  }
  try {
    const code = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error?.code;
    return typeof code === 'number' ? code : undefined;
  } catch { return undefined; }
}

/** Reads the JSON-RPC response with id `id` from a JSON or text/event-stream body, within the size cap. */
async function readRpcResponse(upstream, id) {
  const stream = String(upstream.headers?.['content-type'] || '').toLowerCase().includes('text/event-stream');
  const decoder = new TextDecoder('utf-8');
  const matches = message => isObject(message) && message.id === id && ('result' in message || 'error' in message);
  let received = 0;
  let text = '';
  for await (const chunk of upstream) {
    received += chunk.length;
    if (received > MAX_RESPONSE_BYTES) throw new AppViewError('upstream_failed');
    text += decoder.decode(chunk, { stream: true });
    if (!stream) continue;
    // Events end at a blank line; stop reading once the matching response is complete.
    const events = text.split(/\r\n\r\n|\n\n|\r\r/);
    text = events.pop();
    for (const event of events) {
      const data = event.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      let message;
      try { message = JSON.parse(data); } catch { continue; }
      if (matches(message)) return message;
    }
  }
  text += decoder.decode();
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new AppViewError('upstream_failed'); }
  const message = (Array.isArray(parsed) ? parsed : [parsed]).find(matches);
  if (!message) throw new AppViewError('upstream_failed');
  return message;
}

function viewAddress(tool) {
  const meta = isObject(tool._meta) ? tool._meta : {};
  const address = typeof meta.ui?.resourceUri === 'string' ? meta.ui.resourceUri : meta['ui/resourceUri'];
  return typeof address === 'string' && address.startsWith('ui://') && address.length <= MAX_URI_LENGTH ? address : null;
}

/** `_meta.ui.visibility` absent, or a list that contains "app"; anything else (including a malformed value) is not callable by a view. */
function visibleToApps(tool) {
  const ui = isObject(tool._meta) ? tool._meta.ui : undefined;
  if (ui === undefined) return true;
  if (!isObject(ui)) return false;
  return ui.visibility === undefined || (Array.isArray(ui.visibility) && ui.visibility.includes('app'));
}

function viewContent(result, resourceUri) {
  const contents = result?.contents;
  const item = Array.isArray(contents) && contents.length === 1 ? contents[0] : null;
  if (!isObject(item) || item.mimeType !== APP_VIEW_MIME) throw new AppViewError('upstream_failed');
  let html;
  if (typeof item.text === 'string') html = item.text;
  else if (typeof item.blob === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(item.blob) && item.blob.length <= Math.ceil(MAX_HTML_BYTES / 3) * 4) {
    try { html = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(item.blob, 'base64')); } catch { throw new AppViewError('upstream_failed'); }
  } else throw new AppViewError('upstream_failed');
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) throw new AppViewError('upstream_failed');
  const ui = isObject(item._meta?.ui) ? item._meta.ui : {};
  return { resourceUri, mimeType: item.mimeType, html, csp: sanitizeCsp(ui.csp),
    prefersBorder: typeof ui.prefersBorder === 'boolean' ? ui.prefersBorder : null };
}

/**
 * Box side of this file protocol: `<accountsDir>/mcp/app-views/<uuid>/{request,result}.json`.
 * `send(host, targetPath, method, headers, body)` resolves an HTTP response stream (through Squid in the
 * relay); `getMcpAuth` is the OAuth processor's; `getMediation()` returns `{ board, hubSecret, waitMs }` for the
 * user confirmation of a `mediateElicitation` service (looked up per call, as the relay creates them later).
 */
export function createMcpAppViewProcessor({ accountsDir, getServices, getMcpAuth, send, timeoutMs = 20_000, toolCallTimeoutMs = TOOL_CALL_TIMEOUT_MS, pollMs = 250,
  now = Date.now, log = message => console.log(message), getMediation = () => ({}), results = createAppResultStore({ now }) }) {
  const directories = { view: path.join(accountsDir, 'mcp', 'app-views'), tool: path.join(accountsDir, 'mcp', 'app-tool-calls') };
  const claimed = { view: new Set(), tool: new Set() };
  /** service -> { era: 'modern' | 'legacy', at }; the era is a property of the server, kept for one hour. */
  const eras = new Map();
  const active = new Set();
  /** `service\0project\0tool` -> { view, until }: whether the tool declares a view, from the last `tools/list`. */
  const declared = new Map();
  /** `service\0project` -> running or queued `tools/list` of that project's tools, so a burst of calls asks upstream once. */
  const listings = new Map();
  const listingQueue = [];
  let listingsRunning = 0;
  let inFlight = 0;
  let timer;

  const allowed = (service, project) => {
    const config = getServices().get(service);
    return config && config.projects.includes(project) ? config : null;
  };

  const knownEra = service => {
    const entry = eras.get(service);
    if (entry && now() - entry.at >= ERA_TTL_MS) eras.delete(service);
    return eras.get(service)?.era;
  };

  const rememberEra = (service, era) => {
    if (knownEra(service) === era) return;
    eras.delete(service);
    while (eras.size >= MAX_ERAS) eras.delete(eras.keys().next().value);
    eras.set(service, { era, at: now() });
  };

  const declaredKey = (service, project, tool) => `${service}\0${project}\0${tool}`;

  const noteDeclared = (service, project, tool, view, ttl = DECLARED_TTL_MS) => {
    const key = declaredKey(service, project, tool);
    declared.delete(key);
    while (declared.size >= MAX_DECLARED) declared.delete(declared.keys().next().value);
    declared.set(key, { view, until: now() + ttl });
  };

  /**
   * The complete upstream exchange for one request (`kind` 'view' or 'tool'); resolves a result body or throws
   * AppViewError. `used.era` reports the era used. With `listOnly` (kind 'view') it reads every page of `tools/list`
   * (`tool` is not used), notes each tool with a view as declared and resolves `{ names }`, the Set of all tools with a view.
   */
  async function fetchUpstream(kind, { service, project, tool, viewTool, arguments: toolArguments }, config, used, listOnly = false) {
    const timeout = kind === 'tool' ? toolCallTimeoutMs : timeoutMs;
    const url = new URL(config.url);
    const targetPath = url.pathname + url.search;
    const open = new Set();
    let expired = false;
    let timer;
    const stopped = new AbortController();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; stopped.abort(); for (const response of open) response.destroy?.(); reject(new AppViewError('timeout')); }, timeout);
    });
    deadline.catch(() => {});
    const guard = promise => Promise.race([promise, deadline]);
    const initialLogin = config.login === 'token' ? 'token' : 'oauth';
    const isToken = initialLogin === 'token';
    const configChanged = () => {
      const current = allowed(service, project);
      return !current || (current.login === 'token' ? 'token' : 'oauth') !== initialLogin || current.url !== config.url;
    };
    let auth = isToken ? null : await guard(getMcpAuth(service, project, { expectedUrl: config.url }));
    if (!isToken && !auth) throw new AppViewError('not_connected');
    let refreshed = false;
    let tokenInvalidated = false;
    let session;
    let version;
    let nextId = 0;

    const post = async (body, extra) => {
      if (configChanged()) { tokenInvalidated = true; throw new AppViewError('not_connected'); }
      if (isToken) {
        auth = await guard(getMcpAuth(service, project, { expectedUrl: config.url }));
        if (!auth || configChanged()) { tokenInvalidated = true; throw new AppViewError('not_connected'); }
      }
      const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'accept-encoding': 'identity',
        host: url.hostname, ...auth.headers, ...(session && { 'mcp-session-id': session }), ...(version && { 'mcp-protocol-version': version }), ...extra };
      const response = await guard(Promise.resolve(send(url.hostname, targetPath, 'POST', headers, body))
        .then(late => { if (expired) late.destroy?.(); return late; }));
      open.add(response);
      return response;
    };

    /** POST with the one allowed forced refresh on 401; the caller owns (and must destroy) the response. */
    const exchangeRaw = async (body, extra) => {
      let response = await post(body, extra);
      if (response.statusCode === 401) {
        response.destroy?.();
        if (isToken) tokenInvalidated = true;
        if (refreshed) throw new AppViewError('not_connected');
        refreshed = true;
        const renewed = await guard(getMcpAuth(service, project, { force: true, rejected: auth, expectedUrl: config.url }));
        if (!renewed) throw new AppViewError('not_connected');
        auth = renewed;
        tokenInvalidated = false;
        response = await post(body, extra);
        if (response.statusCode === 401) {
          response.destroy?.();
          if (isToken) tokenInvalidated = true;
          throw new AppViewError('not_connected');
        }
      }
      return response;
    };
    const exchange = (payload, extra) => exchangeRaw(Buffer.from(JSON.stringify(payload)), extra);

    const request = async (method, params) => {
      const id = ++nextId;
      const response = await exchange({ jsonrpc: '2.0', id, method, params });
      try {
        if (response.statusCode !== 200) throw new AppViewError('upstream_failed');
        if (method === 'initialize' && typeof response.headers?.['mcp-session-id'] === 'string' && SESSION_HEADER.test(response.headers['mcp-session-id'])) {
          session = response.headers['mcp-session-id'];
        }
        const message = await guard(readRpcResponse(response, id));
        if (message.error !== undefined || !isObject(message.result)) throw new AppViewError('upstream_failed');
        return message.result;
      } finally { response.destroy?.(); }
    };

    /** An MCP 2026-07-28 request: no session, version and method (and resource address) in headers, `_meta` in the params. */
    let modernProven = false;
    const modernRequest = async (method, params, name) => {
      const id = ++nextId;
      const headers = { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': method, ...(name !== undefined && { 'mcp-name': headerValue(name) }) };
      const response = await exchange({ jsonrpc: '2.0', id, method, params: { ...params, _meta: MODERN_META } }, headers);
      try {
        // Only the first answer decides the era; once the server proved modern, any deviation is a failure.
        const probing = !modernProven;
        if (probing && response.statusCode >= 400 && response.statusCode < 500) {
          if (MODERN_ERROR_CODES.has(await guard(readErrorCode(response)))) throw new AppViewError('upstream_failed');
          throw new EraFallback();
        }
        if (response.statusCode !== 200) throw new AppViewError('upstream_failed');
        const message = await guard(readRpcResponse(response, id));
        if (message.error !== undefined || !isObject(message.result)) throw new AppViewError('upstream_failed');
        if (probing && message.result.resultType === undefined) throw new EraFallback();
        if (message.result.resultType !== 'complete') throw new AppViewError('upstream_failed');
        if (probing) rememberEra(service, 'modern');
        modernProven = true;
        return message.result;
      } finally { response.destroy?.(); }
    };

    /** Pages `tools/list` (at most 10 pages) until every name in `names` is found; resolves name -> tool (or undefined). */
    const findTools = async (call, names) => {
      const found = new Map();
      let cursor;
      for (let page = 0; page < MAX_PAGES; page++) {
        const listed = await call('tools/list', cursor === undefined ? {} : { cursor });
        if (!Array.isArray(listed.tools)) throw new AppViewError('upstream_failed');
        for (const candidate of listed.tools) if (isObject(candidate) && names.includes(candidate.name) && !found.has(candidate.name)) found.set(candidate.name, candidate);
        cursor = typeof listed.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : undefined;
        if (cursor === undefined || names.every(name => found.has(name))) break;
      }
      return found;
    };

    /** Every tool with a view of the whole listing (at most 10 pages); notes each as declared. */
    const listViewTools = async call => {
      const names = new Set();
      let cursor;
      for (let page = 0; page < MAX_PAGES; page++) {
        const listed = await call('tools/list', cursor === undefined ? {} : { cursor });
        if (!Array.isArray(listed.tools)) throw new AppViewError('upstream_failed');
        for (const candidate of listed.tools) {
          if (!isObject(candidate) || typeof candidate.name !== 'string' || !APP_VIEW_TOOL.test(candidate.name) || !viewAddress(candidate)) continue;
          names.add(candidate.name);
          noteDeclared(service, project, candidate.name, true);
        }
        cursor = typeof listed.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : undefined;
        if (cursor === undefined) break;
      }
      return { names };
    };

    /** Finds the tool and reads its view; `call(method, params, name)` is the era's request function. */
    const lookupView = async call => {
      if (listOnly) return listViewTools(call);
      const found = (await findTools(call, [tool])).get(tool);
      const resourceUri = found ? viewAddress(found) : null;
      noteDeclared(service, project, tool, !!resourceUri);
      if (!resourceUri) return { view: null };
      return { view: viewContent(await call('resources/read', { uri: resourceUri }, resourceUri), resourceUri) };
    };

    /** The one `tools/call` on the modern path of a `mediateElicitation` service: Board confirms an elicitation, as for a sandbox call. */
    const mediatedCall = async (board, waitMs) => {
      const rpc = { jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name: tool, arguments: toolArguments, _meta: MODERN_META } };
      const prepared = prepareCall(rpc, { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/call', 'mcp-name': headerValue(tool) }, false);
      const answer = await guard(mediateToolCall({ rpc, prepared, service, project, exchange: (headers, body) => exchangeRaw(body, headers),
        board, disconnected: stopped.signal, waitMs: Math.min(waitMs, toolCallTimeoutMs), log: () => {} }));
      // An oversize upstream answer is a failure here, not the synthetic tool error the sandbox gets.
      if (!answer || answer.status !== 200 || answer.tooLarge) throw new AppViewError('upstream_failed');
      // The answer is JSON, or the upstream's own body (possibly an event stream) passed through.
      const message = await guard(readRpcResponse(Object.assign(Readable.from([answer.body]), { headers: answer.headers }), rpc.id));
      if (message.error !== undefined || !isObject(message.result) || message.result.resultType !== 'complete') throw new AppViewError('upstream_failed');
      return message.result;
    };

    /** Checks the view tool and the tool, then sends the one `tools/call`; `era` is the era `call` speaks. */
    const lookupToolCall = async (call, era) => {
      const found = await findTools(call, [viewTool, tool]);
      const viewing = found.get(viewTool);
      if (!viewing || !viewAddress(viewing)) throw new AppViewError('no_view');
      const target = found.get(tool);
      if (!target || !visibleToApps(target)) throw new AppViewError('tool_not_allowed');
      const { board, hubSecret, waitMs } = getMediation();
      const mediated = era === 'modern' && board && mediationActive(config, hubSecret);
      const result = mediated ? await mediatedCall(board, waitMs) : await call('tools/call', { name: tool, arguments: toolArguments }, tool);
      const answer = Object.fromEntries(['content', 'structuredContent', 'isError'].filter(key => result[key] !== undefined).map(key => [key, result[key]]));
      const body = { result: answer };
      if (Buffer.byteLength(JSON.stringify(body)) > MAX_RESULT_BYTES) throw new AppViewError('result_too_large');
      return body;
    };

    const lookup = (call, era) => kind === 'tool' ? lookupToolCall(call, era) : lookupView(call);

    const legacyLookup = async fromCache => {
      let initialized;
      try {
        initialized = await request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: CLIENT_CAPABILITIES, clientInfo: CLIENT_INFO });
      } catch (error) {
        // The server may have changed era since it was cached: classify it again on the next request.
        if (fromCache && error instanceof AppViewError && error.code === 'upstream_failed') eras.delete(service);
        throw error;
      }
      rememberEra(service, 'legacy');
      if (typeof initialized.protocolVersion === 'string' && VERSION_HEADER.test(initialized.protocolVersion)) version = initialized.protocolVersion;
      const notified = await exchange({ jsonrpc: '2.0', method: 'notifications/initialized' });
      notified.destroy?.();
      if (notified.statusCode < 200 || notified.statusCode >= 300) throw new AppViewError('upstream_failed');
      return lookup(request, 'legacy');
    };

    try {
      const cachedLegacy = knownEra(service) === 'legacy';
      used.era = cachedLegacy ? 'legacy' : 'modern';
      if (!cachedLegacy) {
        try { return await lookup(modernRequest, 'modern'); }
        catch (error) {
          if (!(error instanceof EraFallback)) throw error;
          // At most one fallback per request; a cached `modern` that is no longer modern is dropped.
          eras.delete(service);
          used.era = 'legacy';
        }
      }
      return await legacyLookup(cachedLegacy);
    } catch (error) {
      if (error instanceof AppViewError) throw error;
      throw new AppViewError(expired ? 'timeout' : 'upstream_failed');
    } finally {
      if (session && !tokenInvalidated && !configChanged()) {
        // Best effort, bounded, and never part of the outcome.
        const closeSession = async () => {
          if (configChanged()) return;
          const closeAuth = isToken ? await getMcpAuth(service, project, { expectedUrl: config.url }) : auth;
          if (!closeAuth || configChanged()) return;
          const response = await send(url.hostname, targetPath, 'DELETE', { host: url.hostname, ...closeAuth.headers, 'mcp-session-id': session,
            ...(version && { 'mcp-protocol-version': version }), 'accept-encoding': 'identity' }, undefined);
          response.destroy?.();
          if (isToken && response.statusCode === 401) {
            await getMcpAuth(service, project, { force: true, rejected: closeAuth, expectedUrl: config.url });
          }
        };
        const closing = closeSession().catch(() => {});
        await Promise.race([closing, new Promise(resolve => setTimeout(resolve, SESSION_CLOSE_MS).unref?.())]);
      }
      clearTimeout(timer);
      for (const response of open) response.destroy?.();
    }
  }

  const resultFile = dir => path.join(dir, 'result.json');

  function writeResult(dir, body, compact) {
    let payload = body;
    // The kept tool result was already held to MAX_RESULT_BYTES; the cap is for the rest.
    const { toolResult: _kept, ...rest } = body;
    if (Buffer.byteLength(JSON.stringify(rest)) > MAX_RESULT_BYTES) payload = { error: 'upstream_failed' };
    // A tool result (and a view with a kept result) is written compact, so the file is as large as the serialized result that was checked against the limit.
    try { writeJson(resultFile(dir), payload, { compact: compact || body.toolResult !== undefined }); }
    catch { log('[relay] MCP app view result not written'); }
  }

  const validName = value => typeof value === 'string' && value.length > 0 && value.length <= NAME_LIMIT;
  const validTool = value => typeof value === 'string' && APP_VIEW_TOOL.test(value);
  const isPlainArguments = value => isObject(value) && Buffer.byteLength(JSON.stringify(value)) <= MAX_ARGUMENTS_BYTES;
  const validRequest = {
    view: request => isObject(request) && ['project,service,tool', 'arguments,project,service,tool'].includes(Object.keys(request).sort().join()) &&
      validName(request.service) && validName(request.project) && validTool(request.tool) &&
      (request.arguments === undefined || (isPlainArguments(request.arguments) && toolCallKey(request.service, request.project, request.tool, request.arguments) !== null)),
    tool: request => isObject(request) && Object.keys(request).sort().join() === 'arguments,project,service,tool,viewTool' &&
      validName(request.service) && validName(request.project) && validTool(request.tool) && validTool(request.viewTool) && isPlainArguments(request.arguments),
  };

  async function handle(kind, dir, request) {
    const startedAt = now();
    const valid = validRequest[kind](request);
    const config = valid ? allowed(request.service, request.project) : null;
    const used = { era: null };
    let body;
    let outcome;
    if (!valid) { outcome = 'invalid_request'; body = { error: outcome }; }
    else if (!config) { outcome = 'unknown_target'; body = { error: outcome }; }
    else if (inFlight >= MAX_IN_FLIGHT) { outcome = 'busy'; body = { error: outcome }; }
    else {
      inFlight++;
      try {
        body = await fetchUpstream(kind, request, config, used);
        outcome = 'ok';
        const toolResult = kind === 'view' && body.view && request.arguments !== undefined ? results.find(request.service, request.project, request.tool, request.arguments) : undefined;
        if (toolResult) body = { ...body, toolResult };
      } catch (error) {
        outcome = error instanceof AppViewError ? error.code : 'upstream_failed';
        body = { error: outcome };
      } finally { inFlight--; }
    }
    writeResult(dir, body, kind === 'tool');
    // Names and outcome only: never arguments, results, tokens or upstream text.
    log(`[relay] MCP app ${kind === 'tool' ? 'tool call' : 'view'} ` + JSON.stringify({ service: valid ? request.service : null, project: valid ? request.project : null,
      ...(kind === 'tool' && { viewTool: valid ? request.viewTool : null }), tool: valid ? request.tool : null, outcome, era: used.era, duration_ms: now() - startedAt }));
  }

  /** The last `tools/list` answer of the last 2 minutes on whether `tool` declares a view; `undefined` when unknown. */
  const knownDeclared = (service, project, tool) => {
    const known = declared.get(declaredKey(service, project, tool));
    return known && now() < known.until ? known.view : undefined;
  };

  /**
   * One listing of a project's tools (never `resources/read`) at a time per service and project, at most 4 listings
   * running and 32 more queued. Resolves the Set of the tools with a view, `null` when the listing failed and
   * `undefined` when the queue is full. The answer is the listing's own, not the declaration cache's.
   */
  function listTools(service, project, config) {
    const key = `${service}\0${project}`;
    const running = listings.get(key);
    if (running) return running;
    if (listings.size >= MAX_LISTINGS + MAX_QUEUED_LISTINGS) return Promise.resolve(undefined);
    const turn = listingsRunning < MAX_LISTINGS ? (listingsRunning++, Promise.resolve()) : new Promise(resolve => listingQueue.push(resolve));
    const listing = turn
      .then(() => fetchUpstream('view', { service, project, tool: '' }, config, { era: null }, true).then(answer => answer.names, () => null))
      .finally(() => {
        const next = listingQueue.shift();
        if (next) next(); else listingsRunning--;
        listings.delete(key);
      });
    listings.set(key, listing);
    return listing;
  }

  /** Whether `tool` declares a view: the cached answer, else what a listing of the project's tools says. */
  async function declaresView(service, project, tool) {
    const config = allowed(service, project);
    if (!config || !APP_VIEW_TOOL.test(tool)) return false;
    const known = knownDeclared(service, project, tool);
    if (known !== undefined) return known;
    const names = await listTools(service, project, config);
    if (names instanceof Set) {
      // Not in a listing that was read: no view.
      noteDeclared(service, project, tool, names.has(tool));
      return names.has(tool);
    }
    // A failed listing is not asked again for a few seconds.
    if (names === null) noteDeclared(service, project, tool, false, FAILED_CHECK_TTL_MS);
    return false;
  }

  /**
   * Keeps the result of a successful `tools/call` for the app view when the tool declares one. Resolves whether
   * it was kept; never rejects and never logs the result. A tool known to declare a view is kept at once, one known
   * not to is not held at all. For an unknown tool the result goes into the store unconfirmed (it counts toward the
   * byte limit in a pool of its own, never pushes out a kept result, and the order of replies is the order of calls here) and becomes
   * visible once the view check says yes (then it drops the oldest kept results to fit); this function holds no
   * reference to it while the check runs.
   */
  function keepResult({ service, project, tool, arguments: toolArguments, result }) {
    const known = knownDeclared(service, project, tool);
    if (known === false) return Promise.resolve(false);
    let held = null;
    try { held = results.hold(service, project, tool, toolArguments, result, { confirmed: known === true }); } catch { /* nothing is kept */ }
    if (known === true || !held) return Promise.resolve(!!held);
    return declaresView(service, project, tool).catch(() => false).then(declares => {
      if (declares && held.confirm()) return true;
      held.discard();
      return false;
    });
  }

  /** Picks up new requests, each exactly once, and removes directories older than two minutes. */
  async function scan() {
    for (const kind of Object.keys(directories)) scanKind(kind, directories[kind]);
  }

  function scanKind(kind, directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(directory).isSymbolicLink()) return;
    const ids = new Set();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const id = entry.name;
      if (!UUID.test(id)) continue;
      const dir = path.join(directory, id);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
      if (now() - stat.mtimeMs > DIRECTORY_TTL_MS && !active.has(id)) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
      ids.add(id);
      if (claimed[kind].has(id) || fs.existsSync(resultFile(dir))) continue;
      const file = path.join(dir, 'request.json');
      const request = readJson(file, MAX_TOOL_CALL_REQUEST_BYTES);
      if (!request) continue;
      // A request is read once: the file goes before the work starts, so a restart cannot repeat it.
      claimed[kind].add(id);
      fs.rmSync(file, { force: true });
      active.add(id);
      void handle(kind, dir, request).catch(() => log('[relay] MCP app view failed'))
        .finally(() => active.delete(id));
    }
    for (const id of claimed[kind]) if (!ids.has(id)) claimed[kind].delete(id);
  }

  return {
    scan,
    /** Resolves once every request picked up so far has its result written and every view check is done. */
    async idle() { while (active.size || listings.size) await new Promise(resolve => setTimeout(resolve, 5)); },
    keepResult,
    start() {
      if (timer) return;
      timer = setInterval(() => { void scan().catch(() => log('[relay] MCP app view scan failed')); }, pollMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = undefined; },
  };
}
