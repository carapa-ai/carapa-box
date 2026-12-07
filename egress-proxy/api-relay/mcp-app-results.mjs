/**
 * In-memory store of the latest successful `tools/call` results of view-declaring tools of `mcp-oauth`
 * services, so Box can hand them to Board next to the app view (the harness may not have kept
 * `structuredContent` or `_meta`). Memory only: results are never written to disk or logged.
 *
 * Also the reply capture that finds the result in a JSON or text/event-stream reply while it streams
 * through the relay. Nothing here may throw into, delay or alter the stream to the sandbox.
 */
import crypto from 'node:crypto';

export const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_WAITING_BYTES = 4 * 1024 * 1024;
const MAX_KEPT_BYTES = 32 * 1024 * 1024 - MAX_WAITING_BYTES;
const RESULT_TTL_MS = 24 * 60 * 60_000;
const MAX_DEPTH = 100;
// The compact JSON-RPC reply (no formatting whitespace) holding a result of at most MAX_RESULT_BYTES stays below this.
const MAX_REPLY_BYTES = MAX_RESULT_BYTES + 64 * 1024;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The arguments as JSON with object keys sorted recursively; throws when they are deeper than 100 levels.
 * Built as text, so a key such as `__proto__` stays an ordinary key.
 */
export function canonicalArguments(value, depth = 0) {
  if (depth > MAX_DEPTH) throw new RangeError('arguments are nested too deeply');
  if (Array.isArray(value)) return `[${value.map(item => canonicalArguments(item, depth + 1)).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalArguments(value[key], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** `tools/call` arguments: absent means `{}`; only an object has a canonical form (`null` when it has none). */
export function toolCallKey(service, project, tool, toolArguments) {
  if (toolArguments !== undefined && !isObject(toolArguments)) return null;
  try {
    return crypto.createHash('sha256').update(JSON.stringify([service, project, tool, canonicalArguments(toolArguments ?? {})])).digest('hex');
  } catch { return null; }
}

/**
 * At most 32 MiB of results (2 MiB each) for 24 h: up to 28 MiB of kept results, the oldest dropped first, and up to 4 MiB of
 * results that wait for the relay to check that their tool declares a view. A newer result with the same key replaces the older.
 * A waiting result is counted and never returned; it has its own pool, so it never pushes a kept result out before it is known
 * to be one, and it always has room (a result is at most 2 MiB). Confirming it drops the oldest kept results to fit.
 */
export function createAppResultStore({ now = Date.now } = {}) {
  /** key -> { text, size, at, confirmed }; insertion order is age order. */
  const entries = new Map();
  const used = { kept: 0, waiting: 0 };

  const pool = entry => entry.confirmed ? 'kept' : 'waiting';
  // A dropped entry gives up its text: handles of waiting callers still point at the entry, not at the payload.
  const drop = key => {
    const entry = entries.get(key);
    used[pool(entry)] -= entry.size;
    entry.text = '';
    entries.delete(key);
  };
  const makeRoom = (confirmed, size) => {
    const limit = confirmed ? MAX_KEPT_BYTES : MAX_WAITING_BYTES;
    for (const [key, entry] of entries) {
      if (used[confirmed ? 'kept' : 'waiting'] + size <= limit) break;
      if (entry.confirmed === confirmed) drop(key);
    }
  };
  const expire = () => {
    for (const [key, entry] of entries) {
      if (now() - entry.at < RESULT_TTL_MS) break;
      drop(key);
    }
  };

  return {
    /**
     * Holds `result` (an object) under the call's key, replacing what the key held; with `confirmed` (the tool is
     * known to declare a view) it is findable at once. Returns `null` when it cannot be held (not an object, or over
     * 2 MiB), else `{ confirm, discard }`: `confirm()` makes it findable and returns whether it still is the key's
     * entry (a newer result replaced it, or it was dropped); `discard()` removes it if it still is.
     */
    hold(service, project, tool, toolArguments, result, { confirmed = false } = {}) {
      const key = toolCallKey(service, project, tool, toolArguments);
      if (!key || !isObject(result)) return null;
      const text = JSON.stringify(result);
      const size = Buffer.byteLength(text);
      if (size > MAX_RESULT_BYTES) return null;
      if (entries.has(key)) drop(key);
      expire();
      makeRoom(confirmed, size);
      const entry = { text, size, at: now(), confirmed };
      entries.set(key, entry);
      used[pool(entry)] += size;
      const current = () => entries.get(key) === entry;
      return {
        confirm() {
          if (current() && !entry.confirmed) {
            makeRoom(true, size);
            used.waiting -= size;
            entry.confirmed = true;
            used.kept += size;
          }
          return current();
        },
        discard() { if (current()) drop(key); },
      };
    },
    /** A copy of the kept result, or `undefined`. */
    find(service, project, tool, toolArguments) {
      expire();
      const key = toolCallKey(service, project, tool, toolArguments);
      const entry = key ? entries.get(key) : undefined;
      return entry?.confirmed ? JSON.parse(entry.text) : undefined;
    },
  };
}

/** The `result` of a final, successful reply, or `undefined` (an error, `isError: true` or an `input_required` result are not kept). */
function keptResult(message, id) {
  if (!isObject(message) || message.id !== id || !isObject(message.result)) return undefined;
  const { result } = message;
  return result.isError === true || result.resultType === 'input_required' ? undefined : result;
}

const TOKEN_CHAR = /[0-9A-Za-z+\-.]/;
// A number token is held whole until it ends; longer ones are not numbers a result needs, so the capture is given up.
const MAX_NUMBER_CHARS = 512;
const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;
const SIMPLE_ESCAPES = { '"': 34, '\\': 92, '/': 47, b: 8, f: 12, n: 10, r: 13, t: 9 };
const unitText = units => JSON.stringify(String.fromCharCode(...units)).slice(1, -1);

/**
 * Rewrites JSON text, fed in pieces, into the form `JSON.stringify` gives its parsed value: no whitespace outside
 * strings, string escapes as `JSON.stringify` writes them (`A` is `A`, `😀` the emoji itself) and numbers as
 * `String(Number(...))`. A reply is then measured by the size of the result it carries, not by its wire form.
 * Text that is not valid JSON stays invalid. `feed` returns the rewritten piece; `separate` marks a break between two
 * data lines and `finish` flushes what is still held. `feed` throws when a number token is over 512 characters, so the
 * state held outside the caller's byte count stays small.
 */
function createCompactor() {
  let inString = false;
  let escape = '';
  let high = null;
  let number = '';
  let last = '';
  const emit = out => { if (out) last = out[out.length - 1]; return out; };
  const flushNumber = () => {
    if (!number) return '';
    const token = number;
    number = '';
    if (!NUMBER.test(token)) return token;
    const value = Number(token);
    return Number.isFinite(value) ? String(value) : 'null';
  };
  const flushHigh = () => {
    if (high === null) return '';
    const out = unitText([high]);
    high = null;
    return out;
  };
  /** One UTF-16 code unit written as an escape (or the literal pair of a surrogate pair). */
  const unit = code => {
    if (high !== null) {
      if (code >= 0xdc00 && code <= 0xdfff) { const out = unitText([high, code]); high = null; return out; }
      const lone = flushHigh();
      return lone + unit(code);
    }
    if (code >= 0xd800 && code <= 0xdbff) { high = code; return ''; }
    return unitText([code]);
  };
  const escaped = () => {
    const text = escape;
    if (text.length === 2 && text[1] !== 'u') {
      escape = '';
      return Object.hasOwn(SIMPLE_ESCAPES, text[1]) ? unit(SIMPLE_ESCAPES[text[1]]) : flushHigh() + text;
    }
    if (text.length < 6) return null;
    escape = '';
    return /^\\u[0-9a-fA-F]{4}$/.test(text) ? unit(parseInt(text.slice(2), 16)) : flushHigh() + text;
  };
  return {
    feed(text) {
      let out = '';
      let index = 0;
      while (index < text.length) {
        if (inString) {
          if (escape) {
            escape += text[index++];
            const done = escaped();
            if (done !== null) out += done;
            continue;
          }
          const start = index;
          while (index < text.length && text[index] !== '"' && text[index] !== '\\') index++;
          if (index > start) out += flushHigh() + text.slice(start, index);
          if (index >= text.length) break;
          if (text[index++] === '\\') escape = '\\';
          else { out += flushHigh() + '"'; inString = false; }
          continue;
        }
        const c = text[index];
        if (number) {
          if (/[0-9+\-.eE]/.test(c)) {
            if (number.length >= MAX_NUMBER_CHARS) throw new RangeError('number token too long');
            number += c;
            index++;
            continue;
          }
          out += flushNumber();
        }
        index++;
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
        if (c === '"') { inString = true; out += c; } else if (c === '-' || (c >= '0' && c <= '9')) number = c;
        else out += c;
      }
      return emit(out);
    },
    separate() {
      const out = flushNumber();
      return emit(inString || TOKEN_CHAR.test(out.slice(-1) || last) ? out + '\n' : out);
    },
    finish() { return emit(flushHigh() + flushNumber() + escape); },
  };
}

/**
 * Finds the result of the reply with JSON-RPC id `id` in a stream of chunks. `write` and `end` return the
 * result as soon as it is complete, else `undefined`; they never throw. The reply is held in the compact form of
 * createCompactor (no formatting whitespace, escapes as `JSON.stringify` writes them), and is given up on only
 * when that is over ~2 MiB (one document, or one event of an event stream, which then is skipped). A reply that is
 * not JSON or text/event-stream, or is encoded, is given up on at once.
 */
export function createReplyCapture(headers, id) {
  const type = String(headers?.['content-type'] || '').toLowerCase();
  const sse = type.includes('text/event-stream');
  const encoded = !!headers?.['content-encoding'] && headers['content-encoding'] !== 'identity';
  let usable = id !== undefined && id !== null && !encoded && (sse || type.includes('application/json'));
  let decoder = usable ? new TextDecoder('utf-8') : null;
  // The compact JSON of the document, or of the data of the current event.
  let compact = usable ? createCompactor() : null;
  let text = '';
  let bytes = 0;
  let oversize = false;
  let found;
  // Event stream line state.
  let head = '';
  let kind = 'unknown';
  let skipSpace = false;
  let lineEmpty = true;
  let afterCR = false;
  let pendingBreak = false;
  const release = () => {
    const result = found;
    usable = false;
    found = undefined;
    text = '';
    bytes = 0;
    head = '';
    compact = null;
    decoder = null;
    return result;
  };
  const give = () => { release(); return undefined; };

  const addData = piece => {
    if (oversize) return;
    // Data lines of one event are joined with a newline: keep it where it separates two tokens.
    const out = (pendingBreak ? compact.separate() : '') + compact.feed(piece);
    pendingBreak = false;
    text += out;
    bytes += Buffer.byteLength(out);
    if (bytes > MAX_REPLY_BYTES) { oversize = true; text = ''; }
  };

  const endEvent = () => {
    const data = text + compact.finish();
    const skipped = oversize;
    compact = createCompactor();
    text = '';
    bytes = 0;
    oversize = false;
    pendingBreak = false;
    if (skipped || !data) return;
    try { found ??= keptResult(JSON.parse(data), id); } catch { /* not a reply */ }
  };

  const endLine = () => {
    if (lineEmpty) endEvent();
    else if (kind === 'data') pendingBreak = true;
    head = '';
    kind = 'unknown';
    skipSpace = false;
    lineEmpty = true;
  };

  const linePart = part => {
    if (!part) return;
    lineEmpty = false;
    while (part && kind === 'unknown') {
      head += part[0];
      part = part.slice(1);
      if (head === 'data:') { kind = 'data'; skipSpace = true; } else if (!'data:'.startsWith(head)) kind = 'other';
    }
    if (kind !== 'data' || !part) return;
    if (skipSpace) { skipSpace = false; if (part[0] === ' ') part = part.slice(1); }
    addData(part);
  };

  /** Reads event stream text; line breaks are CRLF, LF or CR, a blank line ends an event. */
  const streamText = chunk => {
    let from = 0;
    for (let index = 0; index < chunk.length && !found; index++) {
      const c = chunk[index];
      if (c !== '\n' && c !== '\r') continue;
      if (c === '\n' && afterCR && index === from) { afterCR = false; from = index + 1; continue; }
      linePart(chunk.slice(from, index));
      afterCR = c === '\r';
      endLine();
      from = index + 1;
    }
    if (!found) { linePart(chunk.slice(from)); afterCR = afterCR && from === chunk.length; }
  };

  return {
    get done() { return !usable; },
    write(chunk) {
      if (!usable) return undefined;
      try {
        const decoded = decoder.decode(chunk, { stream: true });
        if (sse) {
          streamText(decoded);
          return found ? release() : undefined;
        }
        const out = compact.feed(decoded);
        text += out;
        bytes += Buffer.byteLength(out);
        return bytes > MAX_REPLY_BYTES ? give() : undefined;
      } catch { return give(); }
    },
    end() {
      if (!usable) return undefined;
      try {
        const rest = decoder.decode();
        if (sse) {
          streamText(rest);
          if (!found) { if (!lineEmpty) endLine(); endEvent(); }
          return release();
        }
        const raw = text + compact.feed(rest) + compact.finish();
        release();
        const parsed = JSON.parse(raw);
        for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
          const result = keptResult(message, id);
          if (result) return result;
        }
      } catch { /* not JSON: nothing to keep */ }
      finally { release(); }
      return undefined;
    },
  };
}

/**
 * Tees an upstream response that is piped to the sandbox: `onResult(result)` gets the final result of the
 * reply with `id`. Only passive listeners are added, and they detach as soon as the capture completes or gives
 * up (or the stream ends/closes), without affecting forwarding; an error in here only means nothing is kept.
 */
export function teeReplyResult(upstream, id, onResult) {
  if (upstream.statusCode !== 200) return;
  const capture = createReplyCapture(upstream.headers, id);
  if (capture.done) return;
  const deliver = result => { if (result) { try { onResult(result); } catch { /* nothing is kept */ } } };
  const detach = () => {
    upstream.removeListener('data', onData);
    upstream.removeListener('end', onEnd);
    upstream.removeListener('close', detach);
  };
  const onData = chunk => {
    const result = capture.write(chunk);
    if (capture.done) detach();
    deliver(result);
  };
  const onEnd = () => {
    detach();
    deliver(capture.end());
  };
  upstream.on('data', onData);
  upstream.once('end', onEnd);
  upstream.once('close', detach);
}

/** The final result of a complete mediated reply `{ status, headers, body }`, or `undefined`. */
export function replyResult(reply, id) {
  if (reply.status !== 200) return undefined;
  const capture = createReplyCapture(reply.headers, id);
  return capture.write(reply.body) ?? capture.end();
}
