# MCP connections (remote MCP servers with OAuth or static bearer token)

Board can connect a project to an operator-allowlisted or admin-registered remote MCP server
through the admin API. The api-relay performs OAuth logins and holds all credentials;
CarapaBox passes file-based intents to it (including a pasted bearer token via `callback.json`
for `login: "token"` services) and never reads stored credentials or returns tokens,
authorization codes or secrets.

## Setup

1. Add the server to a relay-clients file (for example `relay-clients/default.json`):

   ```json
   { "services": { "notes": {
       "auth": "mcp-oauth",
       "url": "https://mcp.example.com/mcp",
       "projects": ["my-project"]
   } } }
   ```

   An optional `login` key selects the login mode: `"oauth"` (default when omitted) or `"token"`
   (for servers that accept only a pasted static bearer token). With `"login": "token"`, the
   OAuth-only keys `authHosts`, `clientId`, `scopes`, `clientSecretEnv` and `redirectUri` are
   refused as invalid.

   A query string in `url` (for example `?workspace=w`) is kept on every forwarded call,
   merged with the sandbox request's own query; the sandbox cannot override those parameters.

   Only the listed `projects` can log in to or use the service. `projects` are board
   project folders (sandbox instances such as `carapa`), not network names such as
   `carapa-projects-carapa`. The relay resolves a sandbox's network to its instance
   through Box (`GET /api/admin/relay-identity/<name>`) and fails closed with 403 if
   Box is unreachable or does not know it. Projects sharing one sandbox instance
   share its connections.

   **Migration:** replace entries like `carapa-projects-carapa` with `carapa`, then
   log in again for that project (credentials are keyed `<service>--<project>`).
2. Add the MCP server host (and any `authHosts` of its authorization server) to the
   relay-only Squid domain list so the relay, but not sandboxes, can reach them.

   **Alternative:** an admin can create the service through the admin API instead
   (`PUT /services/<name>`, see below). Neither a relay-clients edit nor a Squid edit
   is needed: Box stores the service in `PROVIDER_ACCOUNTS_DIR/mcp/services.json`, the
   relay picks it up within 5 s, and Box adds the URL host and `authHosts` to the
   relay-only egress allowlist. `clientSecretEnv` and `redirectUri` stay
   operator-only (relay-clients files). A name defined in a relay-clients file or used
   by a project integration route is refused, and an operator definition always wins
   over a registry entry. At most 50 services.
3. Set `PROVIDER_ACCOUNTS_DIR` on CarapaBox and the relay (same directory as
   [provider accounts](provider-accounts.md)). Without it every MCP connection
   call fails closed. Files live in `PROVIDER_ACCOUNTS_DIR/mcp`:
   `attempts/<uuid>/{request,callback,revoke}.json` (written by Box),
   `app-views/<uuid>/request.json` (written by Box; the relay writes `result.json` next to it) plus
   `credentials/` and `status/` (written only by the relay).

## Admin API

All routes are under `/api/admin/mcp-connections` and accept the Board API token.
Errors are generic.

| Route | Purpose |
| --- | --- |
| `GET /` | Services (`service`, `host`, `login`, `source`, per-project state) and pending logins (`id`, `service`, `project`, `state`, `authorizationUrl?`, `expiresAt`, `error`, `callback`). `login` is `"oauth"` or `"token"` on every service (admin and operator). `source` is `operator` (relay-clients file) or `admin` (API-created); `admin` entries also carry `url`, `authHosts`, `clientId`, `scopes` and `mediateElicitation` (the allowed projects are the `projects` entries; the registry holds no secrets). `callback` is `"board"` when the per-login Board redirect is in use, else `"paste"`. Token attempts omit `authorizationUrl` |
| `PUT /services/<name>` `{url, projects, login?, authHosts?, clientId?, scopes?, mediateElicitation?}` | Create or replace an admin service; returns the stored entry. `login` is `"oauth"` (default) or `"token"`; with `"token"`, `authHosts`, `clientId` and `scopes` are refused (`400`). With the header `If-None-Match: *` it only creates (any other value is ignored) and answers `412` `{error: 'MCP service already exists'}` without writing when the name is already an admin service. `400` for invalid input or unknown keys (body max 16 KB), `409` when a relay-clients file defines the name, a project integration uses it as its route, or 50 services exist |
| `DELETE /services/<name>` | Remove an admin service. `404` unknown, `409` defined in a relay-clients file. Stored credentials stay on disk; they are only used again for the same name with the same URL |
| `POST /login` `{service, project, returnOrigin?}` | Start a login; returns `{id}`. `returnOrigin`, when given, must be an `https:` origin of at most 255 characters (`new URL(x).origin === x`, no path, query, fragment or userinfo), else `400`. When given on an OAuth service that has neither a static `clientId` nor an operator-configured `redirectUri`, the login registers and uses `<returnOrigin>/mcp-oauth/callback/<id>` (`callback: "board"`); otherwise (including all `login: "token"` services) it uses `callback: "paste"` |
| `POST /login/<uuid>/complete` `{value}` | Submit the full OAuth callback URL — either the Board callback URL or the pasted loopback URL — or, for a `login: "token"` service, the pasted bearer token (max 16 KB) |
| `DELETE /login/<uuid>` | Cancel a login |
| `POST /revoke` `{service, project}` | Revoke the stored credential |
| `POST /app-view` `{service, project, tool, arguments?}` | The MCP App view of one tool, plus the kept result of a call when `arguments` is given, see [MCP App views for Board](#mcp-app-views-for-board). Body max 64 KB, unknown keys refused; `arguments` is an object; `tool` matches `^[A-Za-z0-9_.\-/]{1,128}$` |
| `POST /app-tool-call` `{service, project, viewTool, tool, arguments}` | One tool call made by an MCP App view, see [MCP App tool calls for Board](#mcp-app-tool-calls-for-board). Body max 96 KB, unknown keys refused; `viewTool` and `tool` match the same pattern, `arguments` is a JSON object of at most 64 KB |

## MCP App views for Board

Board shows third-party MCP App views (extension `io.modelcontextprotocol/ui`) inline.
It cannot use a service's token, so Box asks the relay for two things and returns them:
the tool's view address (`_meta.ui.resourceUri`, or the older flat `_meta["ui/resourceUri"]`, from
`tools/list`) and the view's HTML (`resources/read` of that `ui://` address).

`POST /api/admin/mcp-connections/app-view` `{service, project, tool, arguments?}` (Board API token, every
response `Cache-Control: no-store`):

| Status | Body | When |
| --- | --- | --- |
| 200 | `{"view": null}` | no tool with that exact name, or it has no `ui://` view (a non-`ui://` or over-1024-character address counts as none) |
| 200 | `{"view": {resourceUri, mimeType, html, csp, prefersBorder}}` | the view; `mimeType` is `text/html;profile=mcp-app`; `csp` is `null` or the four lists `connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains` (at most 20 `http(s)`/`ws(s)` origins each, others dropped); `prefersBorder` is a boolean or `null` |
| 200 | `{"view": {...}, "toolResult": {...}}` | the view, and the kept result of a call of this tool with these `arguments` (see [Kept tool results](#kept-tool-results)); `toolResult` is left out when none matches or the request has no `arguments` |
| 400 | `{"error":"invalid_request"}` | bad body, or `arguments` is not an object (or is nested deeper than 100 levels) |
| 404 | `{"error":"unknown_target"}` | unknown service, or the project is not listed for it |
| 409 | `{"error":"not_connected"}` | no usable credential |
| 429 | `{"error":"busy"}` | 4 app-view requests are already in flight |
| 502 | `{"error":"upstream_failed"}` | upstream error, invalid answer or a limit below exceeded |
| 504 | `{"error":"timeout"}` | no result within 25 s |
| 503 | `{"error":"unavailable"}` | MCP connections not configured |

Errors are these fixed codes only, never upstream text. There is no HTTP route on the relay: Box
publishes `app-views/<uuid>/request.json` (`{service, project, tool}`, plus `arguments` when given), the relay picks it up
within about 250 ms, validates it again (the service must be a configured `mcp-oauth` service that
lists the project), writes `result.json` and Box removes the directory (the relay sweeps
directories older than 2 minutes). A request file is read once.

The relay is a dual-era client (MCP 2026-07-28 has no `initialize` handshake). It sends exactly these
JSON-RPC methods, through Squid with the project's bearer token and the service URL with its pinned
query, with one forced token refresh on a 401:

| Era | Methods |
| --- | --- |
| modern (2026-07-28) | `tools/list` (at most 10 pages) and `resources/read` only: no `initialize`, no `notifications/initialized`, no session, no `DELETE`. Every POST carries `MCP-Protocol-Version: 2026-07-28` and `Mcp-Method`; `resources/read` also `Mcp-Name` (the `ui://` address, sent as `=?base64?<base64 of the UTF-8 value>?=` when it is not plain header-safe ASCII). `params._meta` holds the protocol version, `clientInfo` (`carapa-board`) and `clientCapabilities` (extension `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`) |
| legacy (`2025-06-18`) | `initialize` (same capabilities and client name), `notifications/initialized`, `tools/list` (at most 10 pages), `resources/read`, then an HTTP `DELETE` of the session if one was issued |

For `app-view` the relay never sends `tools/call` or `server/discover`; the request file picks only the
tool name used for the lookup (`arguments` only selects a kept result and is never sent upstream). (Tool calls
from a view are a separate request kind, see [MCP App tool calls for Board](#mcp-app-tool-calls-for-board).)

Era detection: unless the era cache says `legacy`, the first `tools/list` is sent as a modern request
and its answer decides:

- HTTP 200 with `resultType: "complete"`: modern server; the rest of the exchange stays modern.
  `resultType: "input_required"` (or any other value) is `upstream_failed`.
- HTTP 200 with a result without `resultType`: a legacy server answered without a handshake. The answer
  is discarded and the legacy path runs.
- HTTP 4xx (not 401) with a JSON-RPC error `-32020`, `-32021` or `-32022`: a modern server refused the
  request, `upstream_failed`, no fallback. Any other 4xx (400, 404, 405, other error bodies, an empty or
  non-JSON body): the legacy path runs.
- 401: the one forced refresh, then the retried answer is classified the same way.
- 5xx, network errors, an oversize answer or a timeout: the usual outcome codes, no fallback.

At most one fallback per request, and the whole exchange including the fallback stays within the 20 s.

Era cache: per service name, in memory, `modern` or `legacy` for one hour, at most 50 services (the
oldest entry goes first). `modern` is stored when a modern answer was accepted, `legacy` when the
legacy `initialize` succeeded; nothing is stored for a modern refusal or a 5xx. A cached `legacy`
starts directly with the legacy path (a failing `initialize` drops the entry); a cached `modern` that
gets a legacy answer is dropped and the request falls back once. The relay log line carries the era
used (`"era":"modern"` or `"legacy"`).

Limits: 20 s per operation in the relay (Box waits 25 s); each upstream response at most 4 MiB
(JSON or `text/event-stream`); exactly one content item with the mime type above, at most 512 KiB of
UTF-8 HTML (`text` or base64 `blob`); at most 4 requests in flight. The relay logs one line per
request (service, project, tool, outcome, `duration_ms`; never HTML, tokens or upstream text) and
Box writes an audit entry (`mcp-connections`, `app-view`, service, project). Only the era per service is cached; views and tokens are not.

### Kept tool results

Some harnesses do not store the whole `CallToolResult` (`structuredContent`, `_meta`), so the view would
open empty. The relay already sees every result of a sandbox call to an `mcp-oauth` service and keeps the
recent ones for the view:

- **What is kept.** The `result` of a successful `tools/call` reply (a JSON-RPC `result` without
  `isError: true`, and not an `input_required` result) of a tool that declares a view
  (`_meta.ui.resourceUri`). Results of other tools are not kept. Both the piped reply (JSON or SSE `message`
  events, matched by the request `id`; the sandbox gets the stream unchanged and undelayed) and the final
  reply of a mediated call (see [User confirmations](#user-confirmations-form-elicitation)) count. A capture
  error only means nothing is kept.
- **Whether a tool declares a view** comes from the same `tools/list` lookup as the view. After a successful
  call the relay answers it from a cache of 2 minutes (10 seconds after a failed lookup) or lists the
  project's tools once (all pages, at most 10, never `resources/read`): one listing serves every tool of a
  service and project, and calls that arrive meanwhile wait for it. At most 4 listings run at a time, up to
  32 more wait; beyond that a result is not kept.
- **Key.** Service, project instance, tool name and the canonical arguments: the call's `arguments` (`{}`
  when absent) as JSON with object keys sorted recursively. A newer result with the same key replaces the
  older one; when the same tool is called repeatedly with identical arguments, the newest result wins.
- **Limits.** In relay memory only: never written to disk or logged, and gone when the relay restarts. One
  result at most 2 MiB serialized (larger ones are not kept; the size is that of the result as `JSON.stringify` writes it, so whitespace, `\uXXXX` escapes and number spelling in the reply do not count), entries expire after 24 hours. At most 32 MiB in
  total: 28 MiB of kept results (the oldest is dropped first) and 4 MiB for results of a tool not yet known to
  declare a view, which wait there, unreadable, until the `tools/list` answer is in (the oldest waiting one is
  dropped first). A waiting result never pushes a kept result out; once its tool is confirmed it takes its place
  among the kept results and the oldest kept ones make room.
- **Returned** by `POST /app-view` when the body has `arguments` and the key matches: `{view, toolResult}`.
  Without `arguments`, or without a match, the answer is `{view}` as before.

## MCP App tool calls for Board

An interactive MCP App view (for example an editor that saves its edits) calls tools of its own service.
Board has no access to the service's token, so it asks Box (`POST /api/admin/mcp-connections/app-tool-call`
`{service, project, viewTool, tool, arguments}`, Board API token) and the relay makes the call, as for `app-view`.
Responses have `Cache-Control: no-store`. Board decides who may trigger calls; Box adds no per-call confirmation
beyond the service's `mediateElicitation` switch (below).

The relay lists the service's tools (at most 10 pages, same era logic as `app-view`) and checks, in this order:

1. `viewTool` has a `ui://` view in `tools/list` (same address rule as `app-view`), else `404 {"error":"no_view"}`.
2. `tool` is listed in the same service and is visible to apps: `_meta.ui.visibility` is absent or an array
   containing `"app"`. A tool with `["model"]` (or a malformed `visibility`) and an unlisted tool are
   `403 {"error":"tool_not_allowed"}`; nothing is sent upstream for them.

Only then it sends exactly one `tools/call` with `{name: tool, arguments}`. The call goes only to the service
named in the request, with that project's token, through Squid, with one forced refresh on a 401.

| Era | Methods |
| --- | --- |
| modern (2026-07-28) | `tools/list`, then `tools/call` (`Mcp-Method: tools/call`, `Mcp-Name: <tool>`); no handshake, no session |
| legacy (`2025-06-18`) | `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, then an HTTP `DELETE` of the session if one was issued |

On a service with `mediateElicitation` (and a hub secret), a modern answer that asks for input is handled
exactly as for a sandbox `tools/call`: the same code asks the user in Board and retries the call once with the
answer (see [User confirmations](#user-confirmations-form-elicitation)). Without it, such an answer is `upstream_failed`.
The whole call, including a confirmation, has to finish within 60 s.

| Status | Body | When |
| --- | --- | --- |
| 200 | `{"result": {content?, structuredContent?, isError?}}` | the tool's `CallToolResult`, reduced to these three fields (a tool that failed reports `isError: true` here) |
| 400 | `{"error":"invalid_request"}` | bad body, bad names, or `arguments` not an object / over 64 KB |
| 403 | `{"error":"tool_not_allowed"}` | `tool` is not listed or not visible to apps |
| 404 | `{"error":"no_view"}` | `viewTool` has no `ui://` view |
| 404 | `{"error":"unknown_service"}` | unknown service, or the project is not listed for it |
| 409 | `{"error":"not_connected"}` | no usable credential |
| 429 | `{"error":"busy"}` | 4 app-view or app-tool-call requests are already in flight (one shared cap) |
| 502 | `{"error":"result_too_large"}` | the serialized result is over 2 MiB |
| 502 | `{"error":"upstream_failed"}` | upstream error (including a JSON-RPC error), invalid answer, or a response over 4 MiB |
| 504 | `{"error":"timeout"}` | no result within 60 s |
| 503 | `{"error":"unavailable"}` | MCP connections not configured |

Errors are these fixed codes only: no upstream text, URL or token. Same file protocol as `app-view`, in
`app-tool-calls/<uuid>/` (`request.json` is `{service, project, viewTool, tool, arguments}`, read once, swept
after 2 minutes). The relay logs one line per request (service, project, viewTool, tool, outcome, era,
`duration_ms`) and Box writes an audit entry (`mcp-connections`, `app-tool-call`, service, project, `viewTool`,
`tool`). Neither contains the arguments or the result.

Accepted limits: a server that marks a write tool as app-visible is trusted, since the call only reaches that
server with that project's own token; there is no streaming or progress notification, only one request and one
answer.

## User confirmations (form elicitation)

A remote MCP server can ask the user to confirm an irreversible action: `tools/call` is answered with
`resultType: "input_required"` and one `elicitation/create` form (MCP 2026-07-28), and the client retries
with the user's answer. If the sandbox's MCP client answered, any sandbox process (an agent, a prompt
injection) could confirm for the user. With `mediateElicitation` the relay owns the round trip: it asks the
Board, the Board asks the user, and only that answer goes to the server.

Activation: the service's `mediateElicitation` is `true` (registry `PUT /services/<name>` or the service's
relay-clients entry; default `false`) **and** the relay has `CARAPA_RELAY_HUB_SECRET` of at least 16
characters (the same secret as the forwarder policy, see [multi-host](multi-host.md)). Otherwise every
request and response of the service is byte-for-byte unchanged. Key-based integrations are not covered.

On an active service, a single JSON-RPC `tools/call` is handled like this:

1. `params.inputResponses` and `params.requestState` from the sandbox are removed, and
   `clientCapabilities.elicitation` becomes `{"form": {}}`. A JSON batch containing a `tools/call`, a body
   that repeats a key at its top level, and a `tools/call` without an id are refused with JSON-RPC `-32600`
   (`-32602` for missing `params.name`).
2. A legacy request (no protocol version in `params._meta`) is sent upstream as a 2026-07-28 request when a
   `server/discover` probe lists that version (cached 10 minutes per service; a failed probe is not cached):
   `_meta` with the version, client info `carapa-relay` and form elicitation, the `MCP-Protocol-Version`,
   `Mcp-Method` and `Mcp-Name` headers, no `Mcp-Session-Id`. The result goes back without `resultType`.
   A service without 2026-07-28 gets the legacy request as is (minus the removals above).
3. The relay reads the response (JSON, or an SSE stream up to the one response; at most 4 MiB, a larger
   one is an `isError` result). Anything but `input_required` goes to the sandbox as the server sent it.
4. `input_required` never reaches the sandbox. Exactly one form elicitation (`mode` absent or `"form"`, a
   message of at most 2000 characters) is mediated; several requests, URL mode, sampling or roots give a
   tool result with `isError: true`: "This tool asked for input the relay cannot collect. Nothing was done."
5. Mediation creates the elicitation at the Board and polls it until its status is not `pending`, the wait
   window ends or the sandbox disconnects. `accepted` becomes `{"action":"accept","content":…}`, `declined`
   `{"action":"decline"}`; everything else (cancelled, expired, window ended, disconnect, any Board error)
   `{"action":"cancel"}`. When the window ends, the sandbox disconnects or polling fails, the elicitation is
   deleted at the Board.
6. The same call is sent once more with a new JSON-RPC id, `inputResponses` holding the server's key and the
   answer, and the `requestState` exactly as received. Its result goes to the sandbox under the sandbox's
   id. The retry is sent after a disconnect too, so the server can close its pending state. A second
   `input_required` gives `isError: true`: "The confirmation was not completed. Nothing was done."
7. At most once: after a retry carrying `accept` was written upstream it is never sent again. A network
   error, timeout or unusable answer gives `isError: true`: "The outcome is unknown. Check it in the
   application before trying again." The existing 401 refresh-and-resend stays (a 401 means the request was
   not processed).

Other methods. The sandbox's `params.inputResponses` and `params.requestState` are removed from every
single request, whatever its method; a batch carrying them, or a `prompts/get` or `resources/read`, is
refused with `-32600`. `prompts/get` and `resources/read` (the other methods that may answer
`input_required`) are read by the relay like a `tools/call` response: an `input_required` answer, with its
`requestState`, becomes a JSON-RPC error `-32603` ("The server asked for input the relay cannot collect.
Nothing was done.") and is never mediated; a larger answer than 4 MiB is an error too. Every other
request and response is unchanged.

The relay logs one line per mediation: service, tool, elicitation id, outcome (`accepted`, `declined`,
`cancelled`, `expired`, `window_ended`, `disconnected`, `board_error`) and duration; never the message,
schema, content, arguments or `requestState`.

Wait window: `RELAY_MCP_ELICITATION_WAIT_MS`, default `300000`, clamped to `10000`–`900000` (a value that
is not a positive integer uses the default). The relay holds the sandbox's HTTP request for that long.

Wire contract relay → Board (base URL as for the forwarder policy: `CARAPA_BOARD_URL` or host/port/protocol;
every request carries `Authorization: Bearer <CARAPA_RELAY_HUB_SECRET>`; the Board answers `401` for a wrong
secret and `503` when it has none):

| Request | Answer |
| --- | --- |
| `POST /api/relay/mcp-elicitations` `{instance, service, tool, message, requestedSchema, ttlMs}` (`instance` as returned by relay-identity, `message` at most 2000 characters, `ttlMs` the wait window, 10000–900000) | `201 {id, expiresAt}`; errors `400 {error: "invalid_request"}`, `404 {error: "unknown_instance"}` or `{error: "unknown_service"}`, `409 {error: "no_recipient"}`, `422 {error: "unsupported_schema"}` |
| `GET /api/relay/mcp-elicitations/<id>?waitMs=<0–25000>` | `200 {status: "pending"\|"accepted"\|"declined"\|"cancelled"\|"expired", content?}` (`content` only with `accepted`); while pending it answers after at most `waitMs`; `404` for an unknown id |
| `DELETE /api/relay/mcp-elicitations/<id>` | `204`; a pending elicitation becomes `cancelled` and its form disappears; repeating it is harmless |

Harness tool-call timeouts. The sandbox's MCP client waits for the relay's answer for as long as the user
decides, so its own limit must be above the wait window plus 30 s (930 s for the longest window). Read from
the installed harnesses (Claude 2.1.330, Codex 0.171.0; no run against a live model):

| Harness | Default | Setting | What the runtime sets for relay-listed servers |
| --- | --- | --- | --- |
| Claude | tool-call watchdog `MCP_TOOL_TIMEOUT` 1e8 ms; per-request first-byte budget 60 s | per-server `timeout` (ms) of an `http` server in `mcpServers` | `timeout: 100000000` (Claude's own watchdog default, so only the 60 s budget rises) |
| Codex | 60 s (documented, not readable from the binary) | per-server `tool_timeout_sec` | `-c mcp_servers.<name>.tool_timeout_sec=930` |
| ACP, OpenCode, Pi | not examined | none set | unchanged: a confirmation that outlasts their limit fails the tool call there, and the form stays at the Board until its TTL |

Accepted limits:

- A relay restart during a wait fails the sandbox's tool call; the Board form stays until its TTL and an
  answer given after that goes nowhere. Nothing is done on the server, because no accepted retry is sent.
- The user gets no confirmation of the outcome from the relay; the agent reports the tool result.
- Without run identity the Board cannot route the form to a conversation; it goes to the project's owner.
- A legacy call is upgraded to 2026-07-28 for opted-in services only; a server that keeps state in a 2025
  session may behave differently for that call. That is why the flag is off by default.
- On an active service, input requests other than one form elicitation are refused, also when a harness
  could have answered them. Responses over 4 MiB fail for every `tools/call`, `prompts/get` and `resources/read` of such a service.
- A legacy `tools/call` to a service without 2026-07-28 is forwarded as is (minus the removals above); such a
  server is not expected to answer `input_required`, and if it did the answer would reach the sandbox.

## Login failure codes

A failed login lists an `error` code next to `state: "failed"`:

- `untrusted_metadata_host`: a metadata URL points to a host that is not allowed.
- `protected_resource_metadata_unavailable`: the protected-resource metadata could not be fetched.
- `authorization_server_metadata_unavailable`: the authorization-server metadata could not be fetched.
- `issuer_mismatch`: the metadata issuer differs from the expected one.
- `resource_mismatch`: the metadata resource differs from the service URL.
- `invalid_metadata`: the metadata is malformed or lacks required fields.
- `client_registration_unavailable`: the server offers no dynamic client registration.
- `client_registration_failed`: dynamic client registration was rejected.
- `client_secret_missing`: the registered client requires a secret that was not issued.
- `token_request_rejected`: the token endpoint rejected the request.
- `callback_mismatch`: the pasted callback URL or state does not match the login.
- `invalid_token`: the pasted bearer token did not match `^[\x21-\x7e]{8,4096}$`.
- `project_not_allowed`: the project is not listed for the service.
- `unsafe_path`: a stored path was unsafe and was refused.
- `internal_error`: unexpected relay error.

## Login flow (Board redirect and paste-back)

1. Start a login (`POST /login` with `{service, project}` and, for Board-hosted
   sign-in, an `https:` `returnOrigin`) and poll `GET /` until the attempt has an
   `authorizationUrl`. Check `callback` (`"board"` or `"paste"`).
2. Open the authorization URL and sign in.
3. If `callback` is `"board"` (a valid `returnOrigin` was given and the service
   has no static `clientId` and no operator-configured `redirectUri`), the relay
   registered `<returnOrigin>/mcp-oauth/callback/<id>` as the per-login redirect
   URI; the browser returns to that Board page, which submits the full redirect
   URL to `POST /login/<id>/complete` as `value`.
   If `callback` is `"paste"` (no `returnOrigin`, a static `clientId`, or an
   operator-configured `redirectUri`), the browser is redirected to
   `http://127.0.0.1:33418/callback?...` (or the operator `redirectUri`), which
   will not load; copy the final URL from the address bar and submit it as
   `value`.
4. The relay validates the callback URL (origin, path and `state`), exchanges
   the code with the same redirect URI and marks the project `connected`.
   Attempts expire after 15 minutes.

## Token login (static bearer)

For a service with `"login": "token"` (an MCP server that accepts only a static
bearer token and offers no OAuth):

1. Start a login (`POST /login` with `{service, project}`). The relay moves the
   attempt to `awaitingCallback` without `authorizationUrl` and makes no upstream
   request.
2. Submit the token via `POST /login/<id>/complete` `{value}`. Values matching
   `^[\x21-\x7e]{8,4096}$` (8–4096 printable ASCII characters without spaces) are
   stored in `mcp/credentials/<service>--<project>.json` (`0600` secret file mode),
   and both the attempt and project become `connected`. Any other value fails the
   attempt with `invalid_token` and stores nothing. A later successful login
   replaces the stored token.
3. For a connected project, the relay sends `Authorization: Bearer <token>` on
   forwarded sandbox MCP requests, `app-view`, `app-tool-call` and elicitation
   mediation, and lists the service in `GET /.mcp-services`.
4. **Upstream 401:** there is no refresh. One upstream `401` answers with the
   same not-connected error as a failed OAuth refresh, deletes the stored token
   and sets the project to `loginRequired`; later calls answer not-connected
   without an upstream request until a new login.
5. **Revoke:** deletes the stored token and sets `loginRequired` without making
   an upstream request.
6. **Mode change:** a credential stored under the other login mode is never sent;
   changing `login` between `"oauth"` and `"token"` leaves projects `loginRequired`
   until they log in again.

## Sandbox-initiated login

A sandbox can run an OAuth login for its own project and only hand the sign-in
link to the human. The project always comes from the verified sandbox identity
(never from the body or query); the service must list that project. Responses are
`application/json` with `Cache-Control: no-store`, and these requests are never
forwarded upstream.

For a `login: "token"` service, `GET /<service>/.status` works as below (without
`authorizationUrl`), while `POST /<service>/.login` and
`POST /<service>/.login/<id>/complete` answer `403 {"error":"token_login_admin_only"}`
and create or change nothing, including for an attempt an admin started (unlike an
OAuth callback, a pasted token is not bound to a human sign-in).

| Route | Result |
| --- | --- |
| `GET /<service>/.status` | `{service, project, state, logins, relayCode}`; `logins` are this project's attempts `{id, state, authorizationUrl?, error?, expiresAt}`. `relayCode` is a 12-hex hash of the relay's `mcp-oauth.mjs` and `api-relay.mjs`, so a stale bind mount is visible. |
| `POST /<service>/.login` | `202 {id}`. At most 2 in-flight attempts per service and project, 4 per project across all services, and 12 in total (4 of the 16 global slots stay free for admin-started logins); beyond that `429 {error}` (`login_in_progress` for the per-service limit, `too_many_logins` for the others). |
| `POST /<service>/.login/<id>/complete` | Body `{"value": "<redirect URL>"}` (string, max 16 KB). `202`; `404` for an unknown attempt or another project's; `400` for an invalid value. |

```sh
curl -s -X POST http://api-relay:8080/notes/.login                       # {"id":"..."}
curl -s http://api-relay:8080/notes/.status                              # wait for logins[].authorizationUrl
# the human signs in and copies the final http://127.0.0.1:33418/callback?... URL
curl -s -X POST http://api-relay:8080/notes/.login/<id>/complete -d '{"value":"<url>"}'
curl -s http://api-relay:8080/notes/.status                              # state: connected
```

Who can do what: sandboxes can start, complete and read the status of their own
project. Admins (Box API) can additionally revoke and see all projects. Revoke is
not available to sandboxes. In forward mode these routes go to the hub, which
resolves the project from the forwarded sandbox identity.

## Using the connection in a sandbox

```json
{ "mcpServers": { "notes": { "type": "http", "url": "http://api-relay:8080/notes" } } }
```

The entry value is `{"type":"http","url":"http://api-relay:8080/<service>"}`. The
relay injects the project's bearer token and otherwise passes MCP requests and
responses unchanged, except `tools/call` on a service with `mediateElicitation`
(see [User confirmations](#user-confirmations-form-elicitation)). Streaming responses are subject to the
relay's 120 s idle timeout; an idle MCP stream is closed after 120 s and the
client must reconnect.

The relay forwards only these request headers to the remote service, and
every other client header is dropped: `Accept`, `Content-Type`,
`Mcp-Session-Id`, `MCP-Protocol-Version`, `Last-Event-ID`, `Mcp-Method`,
`Mcp-Name` and any `Mcp-Param-*` header (MCP 2026-07-28). Values are passed
unchanged and absent headers are not synthesized. Client auth headers are
always stripped; the relay adds the project's bearer token.

Claude, Codex and ACP runs add every service the project is connected to
automatically: before each run the runtime asks the relay
(`GET http://api-relay:8080/.mcp-services`, answered from the sandbox's verified
identity) and registers the connected services, so connecting or revoking one
takes effect on the next message. The manual entry above remains for other
clients.

## Accepted risks

- An agent can ask the human to sign in, but only for allowlisted services and
  projects, and the consent page is always the service's own.
- Any process inside an allowed project's sandbox can use the token through the
  relay within the scopes that were granted.
- Credentials are protected only by file modes (0600 files, 0700 directories); there
  is no at-rest encryption.
- A Board admin (with a fresh device signature on the Board side) can now open
  relay-only egress to any https MCP host it registers. Sandboxes still cannot reach
  that host directly; only the relay can.
- Client ID Metadata Documents (CIMD) are not supported. Servers must allow dynamic
  client registration or be given a static `clientId`.
- Whoever holds the Board API token can read the tool list (only to find one tool) and the view
  HTML of any connected service and project pair. They cannot call tools through this path.
- `tools/list` and `resources/read` run on the third-party server, which could have side effects there.
- The app-view HTML is third-party content. Box and the relay do not sanitise it; Board isolates it.
- A crash between request and result leaves a directory until the 2-minute sweep. A Box restart
  loses in-flight requests (the caller gets a connection error).
- On a forwarder box (`RELAY_MODE=forward`) the relay has no MCP OAuth processor, so the route
  answers 504 after the timeout. Hub support is out of scope.
- A server that paginates beyond 10 pages, or whose view is larger than 512 KiB, gives `view: null` or 502.
- For `login: "token"` services: the token is not verified when saved (a bad token stays `connected` until
  the first upstream `401`, which disconnects the project even if the server answered `401` by mistake),
  there is no expiry handling, only `Authorization: Bearer` placement is supported, and the pasted token
  sits in the attempt's `callback.json` until the relay consumes it on its poll interval.
