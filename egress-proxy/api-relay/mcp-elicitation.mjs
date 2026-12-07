/**
 * User confirmations for remote MCP services (MCP 2026-07-28 form elicitation), mediated by the relay.
 *
 * A service with `mediateElicitation: true` (and a configured CARAPA_RELAY_HUB_SECRET) never lets the
 * sandbox answer an `input_required` result: the relay reads the `tools/call` response, asks the Board
 * for the user's answer, and retries the call upstream with that answer. Nothing the sandbox sends as
 * `inputResponses` or `requestState` reaches the server, and no `input_required` result or `requestState`
 * reaches the sandbox. The caller (api-relay.mjs) supplies the upstream exchange (token injection, one
 * refresh on 401); this file holds the rewriting, the Board round trip and the at-most-once rule.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { MODERN_VERSION, headerValue } from './mcp-app-view.mjs';

export const WAIT_DEFAULT_MS = 300_000;
const WAIT_MIN_MS = 10_000;
const WAIT_MAX_MS = 900_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_BOARD_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 2000;
const POLL_WAIT_MS = 25_000;
const POLL_FAST_MS = 500;
const DISCOVER_TTL_MS = 10 * 60_000;
const MAX_DISCOVERED = 50;
const BOARD_PATH = '/api/relay/mcp-elicitations';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_INFO = 'io.modelcontextprotocol/clientInfo';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const RELAY_INFO = { name: 'carapa-relay', version: '1' };
const UNSUPPORTED = 'This tool asked for input the relay cannot collect. Nothing was done.';
const NOT_COMPLETED = 'The confirmation was not completed. Nothing was done.';
const UNKNOWN_OUTCOME = 'The outcome is unknown. Check it in the application before trying again.';
const TOO_LARGE = 'The tool response was too large for the relay.';
// Response headers that describe the upstream body or connection, not the (re-buffered) one the sandbox gets.
const DROPPED_RESPONSE_HEADERS = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'content-encoding', 'www-authenticate']);

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isToolsCall = message => isObject(message) && message.method === 'tools/call';
// Besides tools/call, these methods may answer `input_required` (MCP 2026-07-28); the relay never mediates them.
const isGuardedCall = message => isObject(message) && (message.method === 'prompts/get' || message.method === 'resources/read');
const carriesInputState = message => isObject(message?.params) && ('inputResponses' in message.params || 'requestState' in message.params);
const needsInput = message => isObject(message?.result) && message.result.resultType === 'input_required';

/** `RELAY_MCP_ELICITATION_WAIT_MS`: the default when unset or not a positive integer, else clamped to 10000–900000. */
export function elicitationWaitMs(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return WAIT_DEFAULT_MS;
  return Math.min(WAIT_MAX_MS, Math.max(WAIT_MIN_MS, parsed));
}

/** Mediation runs only for an opted-in service and a hub secret of at least 16 characters. */
export const mediationActive = (config, hubSecret) => config?.mediateElicitation === true && typeof hubSecret === 'string' && hubSecret.length >= 16;

/**
 * True when an object at the top level of the JSON text (or one inside a top-level array) repeats a key.
 * Parsers disagree on which duplicate wins, so such a body could look like one method to the relay and
 * another to the server. The text must already be valid JSON.
 */
export function repeatsKey(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const keys = stack.at(-1);
      // The top-level object, or an element of a top-level array.
      if (keys && (stack.length === 1 || (stack.length === 2 && stack[0] === null))) {
        let next = end + 1;
        while (next < text.length && /\s/.test(text[next])) next++;
        if (text[next] === ':') {
          const key = JSON.parse(text.slice(i, end + 1));
          if (keys.has(key)) return true;
          keys.add(key);
        }
      }
      i = end;
    } else if (char === '{') stack.push(new Set());
    else if (char === '[') stack.push(null);
    else if (char === '}' || char === ']') stack.pop();
  }
  return false;
}

/**
 * What the relay does with a request body of an active service:
 * `other` (forward unchanged), `stripped` (forward `body`, the request without `inputResponses`/`requestState`),
 * `guarded` (`prompts/get`/`resources/read`, see `passGuardedCall`), `refuse` (answer a JSON-RPC error, see `error`) or `call` (a single `tools/call`).
 */
export function classifyRequest(body) {
  let parsed;
  const text = body.toString('utf8');
  const refuse = (code, message) => ({ kind: 'refuse', error: { code, message } });
  // A body this parser rejects (a BOM, NaN, UTF-16 …) could still be accepted by the server's, so it is not forwarded.
  try { parsed = JSON.parse(text); } catch { return body.length ? refuse(-32700, 'Parse error') : { kind: 'other' }; }
  if (Array.isArray(parsed)) {
    if (parsed.some(item => isToolsCall(item) || isGuardedCall(item) || carriesInputState(item))) return refuse(-32600, 'This batch is not supported');
    return repeatsKey(text) ? refuse(-32600, 'Repeated keys are not supported') : { kind: 'other' };
  }
  if (!isToolsCall(parsed)) {
    if (!isObject(parsed)) return { kind: 'other' };
    if (repeatsKey(text)) return refuse(-32600, 'Repeated keys are not supported');
    if (isGuardedCall(parsed)) {
      if (typeof parsed.id !== 'string' && typeof parsed.id !== 'number') return refuse(-32600, `${parsed.method} needs an id`);
      return isObject(parsed.params) ? { kind: 'guarded', rpc: parsed } : refuse(-32602, 'Invalid params');
    }
    if (!carriesInputState(parsed)) return { kind: 'other' };
    // Any other method: only the sandbox's inputResponses and requestState are dropped.
    const { inputResponses: _responses, requestState: _state, ...params } = parsed.params;
    return { kind: 'stripped', body: Buffer.from(JSON.stringify({ ...parsed, params })) };
  }
  if (typeof parsed.id !== 'string' && typeof parsed.id !== 'number') return refuse(-32600, 'tools/call needs an id');
  if (!isObject(parsed.params) || typeof parsed.params.name !== 'string' || !parsed.params.name) return refuse(-32602, 'Invalid params');
  return { kind: 'call', rpc: parsed };
}

const modernMeta = () => ({ [META_VERSION]: MODERN_VERSION, [META_INFO]: RELAY_INFO, [META_CAPABILITIES]: { elicitation: { form: {} } } });

/** A request without the 2026-07-28 `_meta` envelope. */
export const isLegacyCall = rpc => rpc.params?._meta?.[META_VERSION] !== MODERN_VERSION;

/**
 * The upstream request for a `tools/call`: the sandbox's `inputResponses` and `requestState` are removed
 * and form elicitation is announced. A request without the 2026-07-28 `_meta` is a legacy one; it is
 * upgraded only when `modernSupported` is true. Returns `{ params, headers, legacy, upgraded }`, where
 * `headers` are the sandbox's passthrough headers adjusted for an upgraded request.
 */
export function prepareCall(rpc, headers, modernSupported) {
  const { inputResponses: _responses, requestState: _state, ...params } = rpc.params;
  const meta = isObject(params._meta) ? params._meta : {};
  const legacy = isLegacyCall(rpc);
  if (!legacy) {
    const capabilities = isObject(meta[META_CAPABILITIES]) ? meta[META_CAPABILITIES] : {};
    params._meta = { ...meta, [META_CAPABILITIES]: { ...capabilities, elicitation: { form: {} } } };
    return { params, headers: { ...headers }, legacy, upgraded: false };
  }
  if (!modernSupported) return { params, headers: { ...headers }, legacy, upgraded: false };
  const { 'mcp-session-id': _session, ...rest } = headers;
  params._meta = { ...meta, ...modernMeta() };
  return { params, headers: { ...rest, 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/call', 'mcp-name': headerValue(params.name) },
    legacy, upgraded: true };
}

const requestBody = (id, method, params) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
const matches = (message, id) => isObject(message) && message.id === id && ('result' in message || 'error' in message);
const sseData = event => event.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');

/**
 * Reads the JSON-RPC response with `id` from a JSON or text/event-stream upstream response, at most `cap`
 * bytes. Resolves { status, headers, raw, message, tooLarge }; `message` is null when none matched.
 * For SSE the read stops at the matching event.
 */
export async function readResponse(upstream, id, cap = MAX_RESPONSE_BYTES) {
  const sse = String(upstream.headers?.['content-type'] || '').toLowerCase().includes('text/event-stream');
  const decoder = new TextDecoder('utf-8');
  const chunks = [];
  let size = 0;
  let tail = '';
  let message = null;
  const scan = text => {
    for (const event of text.split(/\r\n\r\n|\n\n|\r\r/)) {
      let parsed;
      try { parsed = JSON.parse(sseData(event)); } catch { continue; }
      if (matches(parsed, id)) return parsed;
    }
    return null;
  };
  for await (const chunk of upstream) {
    size += chunk.length;
    if (size > cap) { upstream.destroy?.(); return { status: upstream.statusCode, headers: upstream.headers, raw: Buffer.alloc(0), message: null, tooLarge: true }; }
    chunks.push(chunk);
    if (!sse) continue;
    const parts = (tail + decoder.decode(chunk, { stream: true })).split(/\r\n\r\n|\n\n|\r\r/);
    tail = parts.pop();
    message = scan(parts.join('\n\n'));
    if (message) { upstream.destroy?.(); break; }
  }
  const raw = Buffer.concat(chunks);
  if (!message) {
    if (sse) message = scan(tail);
    else {
      let parsed;
      try { parsed = JSON.parse(raw.toString('utf8')); } catch { parsed = null; }
      message = (Array.isArray(parsed) ? parsed : [parsed]).find(item => matches(item, id)) ?? null;
    }
  }
  return { status: upstream.statusCode, headers: upstream.headers, raw, message, tooLarge: false };
}

/** A tool result the sandbox's MCP client shows to the model; modern clients also expect `resultType`. */
const toolError = (text, legacy) => ({ ...(legacy ? {} : { resultType: 'complete' }), content: [{ type: 'text', text }], isError: true });
const withoutResultType = ({ resultType: _type, ...rest }) => rest;
const jsonReply = message => ({ status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: Buffer.from(JSON.stringify(message)) });
const rawReply = response => ({ status: response.status || 502,
  headers: Object.fromEntries(Object.entries(response.headers || {}).filter(([name]) => !DROPPED_RESPONSE_HEADERS.has(name))), body: response.raw });

/** The JSON-RPC error reply the relay itself gives (HTTP 200, id null as the request had no usable id). */
export const rpcErrorReply = (id, error) => jsonReply({ jsonrpc: '2.0', id: id ?? null, error });

/**
 * `prompts/get` and `resources/read` on an active service: the sandbox's `inputResponses` and `requestState` are removed
 * and an `input_required` answer (with its `requestState`) becomes a JSON-RPC error. Same reply shape as `mediateToolCall`.
 */
export async function passGuardedCall({ rpc, headers, exchange, readCap = MAX_RESPONSE_BYTES }) {
  const { inputResponses: _responses, requestState: _state, ...params } = rpc.params;
  const response = await readResponse(await exchange(headers, requestBody(rpc.id, rpc.method, params)), rpc.id, readCap);
  if (response.tooLarge) return rpcErrorReply(rpc.id, { code: -32603, message: 'The response was too large for the relay.' });
  if (!response.message) {
    if (response.status >= 300) return rawReply(response);
    throw new Error('unusable upstream response');
  }
  return needsInput(response.message) ? rpcErrorReply(rpc.id, { code: -32603, message: 'The server asked for input the relay cannot collect. Nothing was done.' }) : rawReply(response);
}

/** The one form elicitation of an `input_required` result, else null. */
function formRequest(inputRequests) {
  const entries = isObject(inputRequests) ? Object.entries(inputRequests) : [];
  if (entries.length !== 1) return null;
  const [key, request] = entries[0];
  const params = request?.params;
  if (!isObject(request) || request.method !== 'elicitation/create' || !isObject(params) || (params.mode !== undefined && params.mode !== 'form')) return null;
  if (typeof params.message !== 'string' || !params.message || params.message.length > MAX_MESSAGE_CHARS || !isObject(params.requestedSchema)) return null;
  return { key, message: params.message, requestedSchema: params.requestedSchema };
}

const pause = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
});

/**
 * The relay's client of the Board's `/api/relay/mcp-elicitations`. `baseUrl()` returns a URL; every request
 * carries the hub secret. `create` resolves the new id and throws on anything but `201 {id}`; `poll` resolves
 * `{status, content?}` and throws on anything but a `200`; `cancel` is best effort.
 */
export function createBoardClient({ baseUrl, secret }) {
  const request = (method, pathname, { body, signal, timeoutMs = 10_000 } = {}) => new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl());
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const secure = url.protocol === 'https:';
    const req = (secure ? https : http).request(url, {
      method, signal, timeout: timeoutMs,
      headers: { authorization: `Bearer ${secret}`, ...(payload && { 'content-type': 'application/json', 'content-length': String(payload.length) }) },
      // The Board is reached on the hub's internal network, as for the forwarder policy lookup.
      ...(secure ? { rejectUnauthorized: false, checkServerIdentity: () => undefined } : {}),
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size <= MAX_BOARD_BYTES) chunks.push(chunk); else res.destroy(new Error('Board response too large')); });
      res.on('error', reject);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* no body */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Board request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
  return {
    async create(payload) {
      const { status, body } = await request('POST', BOARD_PATH, { body: payload });
      if (status !== 201 || typeof body?.id !== 'string' || !body.id) throw new Error(`Board refused the elicitation (HTTP ${status})`);
      return body.id;
    },
    async poll(id, waitMs, signal) {
      const { status, body } = await request('GET', `${BOARD_PATH}/${encodeURIComponent(id)}?waitMs=${waitMs}`, { signal, timeoutMs: waitMs + 10_000 });
      if (status !== 200 || typeof body?.status !== 'string') throw new Error(`Board poll failed (HTTP ${status})`);
      return body;
    },
    cancel: id => request('DELETE', `${BOARD_PATH}/${encodeURIComponent(id)}`, { timeoutMs: 5000 }).catch(() => {}),
  };
}

/** Whether the service answers MCP 2026-07-28, cached per service for ten minutes; a failed probe is not cached. */
export function createModernSupportCache({ now = Date.now } = {}) {
  const entries = new Map();
  return async (service, probe) => {
    const hit = entries.get(service);
    if (hit && hit.until > now()) return hit.value;
    let value;
    try { value = await probe(); } catch { return false; }
    entries.delete(service);
    while (entries.size >= MAX_DISCOVERED) entries.delete(entries.keys().next().value);
    entries.set(service, { value, until: now() + DISCOVER_TTL_MS });
    return value;
  };
}

/** A `server/discover` probe through `exchange(headers, body)`; true when 2026-07-28 is among the supported versions. */
export async function probeModernSupport(exchange) {
  const id = `carapa-relay-${crypto.randomUUID()}`;
  const response = await readResponse(await exchange({ accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'server/discover' }, requestBody(id, 'server/discover', { _meta: modernMeta() })), id);
  if (!response.message && (response.tooLarge || response.status >= 500)) throw new Error('discover probe failed');
  const versions = response.message?.result?.supportedVersions;
  return Array.isArray(versions) && versions.includes(MODERN_VERSION);
}

/**
 * Sends the prepared `tools/call` upstream and answers it. Resolves `{ status, headers, body }` for the
 * sandbox, or `null` when the sandbox disconnected (there is nobody to answer). A first response over the
 * size cap, or a retry response over it, is answered as a tool error and also flagged `tooLarge: true` for callers that need the distinction. Throws when the first
 * upstream exchange fails or its response is unusable; the caller answers that like any upstream failure.
 *
 * `exchange(headers, body)` resolves the upstream response stream (token injection, one refresh on 401);
 * `disconnected` is an AbortSignal for the sandbox's connection; `board` is a `createBoardClient` result.
 */
export async function mediateToolCall({ rpc, prepared, service, project, exchange, board, disconnected, log = line => console.log(line), waitMs,
  pollPauseMs = 1000, now = Date.now, readCap = MAX_RESPONSE_BYTES }) {
  const { params, headers, legacy } = prepared;
  const post = async (id, callParams) => readResponse(await exchange(headers, requestBody(id, 'tools/call', callParams)), id, readCap);
  const failure = text => jsonReply({ jsonrpc: '2.0', id: rpc.id, result: toolError(text, legacy) });
  const answer = message => jsonReply({ jsonrpc: '2.0', id: rpc.id, ...('error' in message ? { error: message.error } : { result: legacy ? withoutResultType(message.result) : message.result }) });

  const first = await post(rpc.id, params);
  if (first.tooLarge) return { ...failure(TOO_LARGE), tooLarge: true };
  if (!first.message) {
    if (first.status >= 300) return rawReply(first);
    throw new Error('unusable upstream response');
  }
  if (!needsInput(first.message)) return legacy && 'result' in first.message ? answer(first.message) : rawReply(first);

  const { result } = first.message;
  const form = formRequest(result.inputRequests);
  if (!form) return failure(UNSUPPORTED);

  // The user's answer from the Board; every way of not getting one is a cancel.
  const started = now();
  let id = null;
  let outcome = disconnected.aborted ? 'disconnected' : 'board_error';
  let content;
  try {
    if (!disconnected.aborted) {
      id = await board.create({ instance: project, service, tool: params.name, message: form.message, requestedSchema: form.requestedSchema, ttlMs: waitMs });
      const deadline = started + waitMs;
      outcome = 'pending';
      while (outcome === 'pending') {
        if (disconnected.aborted) outcome = 'disconnected';
        else if (deadline - now() <= 0) outcome = 'window_ended';
        else {
          const polled = now();
          const state = await board.poll(id, Math.min(POLL_WAIT_MS, deadline - now()), disconnected);
          if (state.status === 'accepted') {
            outcome = isObject(state.content) ? 'accepted' : 'board_error';
            content = state.content;
          } else if (['declined', 'cancelled', 'expired'].includes(state.status)) outcome = state.status;
          else if (state.status !== 'pending') outcome = 'board_error';
          else if (now() - polled < POLL_FAST_MS) await pause(Math.min(pollPauseMs, Math.max(0, deadline - now())), disconnected);
        }
      }
    }
  } catch { outcome = disconnected.aborted ? 'disconnected' : 'board_error'; }
  // Only a final status closes the form by itself.
  if (id && !['accepted', 'declined', 'cancelled', 'expired'].includes(outcome)) await board.cancel(id);
  log('[relay] MCP elicitation ' + JSON.stringify({ service, tool: params.name, id, outcome, duration_ms: now() - started }));
  const accepted = outcome === 'accepted';
  const elicitResult = accepted ? { action: 'accept', content } : { action: outcome === 'declined' ? 'decline' : 'cancel' };

  // One retry with the answer. It is also sent after a disconnect so the server can close its pending state.
  // After a retry carrying an accept, nothing is ever sent again: a failure is an unknown outcome.
  let retry = null;
  try {
    retry = await post(`carapa-relay-${crypto.randomUUID()}`, { ...params, inputResponses: { [form.key]: elicitResult },
      ...(result.requestState !== undefined && { requestState: result.requestState }) });
  } catch (error) {
    if (error?.notConnected || error?.code === 'not_connected') throw error;
  }
  if (disconnected.aborted) return null;
  const unfinished = failure(accepted ? UNKNOWN_OUTCOME : NOT_COMPLETED);
  if (retry?.tooLarge) return { ...unfinished, tooLarge: true };
  if (!retry?.message) return unfinished;
  return needsInput(retry.message) ? failure(NOT_COMPLETED) : answer(retry.message);
}
