# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The `egress-proxy-squid` image contains only the shared libraries Squid and its helpers link against (32.5 MB → 23 MB); unused ones such as `readline`, `ncurses` and the package manager's library are no longer copied in.

### Fixed

- The `egress-proxy-squid` image now carries Squid's GPL license text, its third-party notices and a source notice under `/usr/share/licenses/squid/`.

## [0.2.0] - 2026-12-07

### Added
- Published images on Docker Hub: `scripts/publish-images.sh` tags the locally built Box, OPA, egress-proxy and CarapaBot images as `<namespace>/<image>:<version>` and pushes them; `bin/quick-install.sh --images prebuilt` pulls them instead of building
- `bin/quick-install.sh`: stand-alone installer for CarapaBox without CarapaBoard (controller, egress proxy, carapa-bot image and harnesses; idempotent; runs from a checkout or via `curl | bash`)
- `sandbox_code_host` (off by default) lets CarapaBoard comment on and close GitLab/GitHub issues, open a merge or pull request and read its state and comments, report the token's own user, and check a forge user's write access (`author_permission`). It uses the project's GitLab/GitHub integration for the calls that integration allows
- `sandbox_start` accepts a list of project folders and mounts each read-only at `/workspace/projects/<name>`
- `sandbox_branch merge` returns the merge commit SHA and runs an optional project hook `.agent/after-merge.sh` in the default checkout; on strict stacks it refuses a branch that changes the worktree hooks when the setup hook fails on a fresh worktree of the merge result
- `sandbox_worktree`: the setup hook can read the worktree's preview URL, and a failed setup of a new worktree leaves no worktree or branch behind
- Remote MCP services: admins add, change and remove them through the admin API; a service can use a pasted bearer token instead of OAuth; OAuth sign-in can return to the Board page that started it; every agent run gets the remote MCP services its project may use (Pi and OpenCode included)
- MCP Apps: Board can fetch a connected service's app view and run app-visible tool calls through Box; api-relay keeps recent app tool results for the view
- api-relay answers a remote MCP server's form request with the user's own answer from Board (opt-in per OAuth service), so a sandbox agent cannot confirm on the user's behalf
- MCP 2026-07-28: Box's HTTP MCP endpoint answers stateless 2026 clients next to the unchanged 2025 session lane; the relay forwards the 2026 request headers and fetches app views with the 2026 handshake first
- Question forms: Antigravity and Cursor questions wait for the user's answer in a Board form and continue in the same turn; multi-select and numbered multi-question forms
- Provider accounts: model lists for Anthropic API, OpenAI and Mistral key accounts, Claude reasoning levels, Gemini API key models for Direct, Pi and Oh My Pi, and a report of which sign-in CLIs are installed
- `relay_private_hosts` network option lets the api-relay reach a private host without opening it to other sources
- `all_published_hosts_projects` in network policies
- Generated nginx routes can inject the CarapaBoard App tab bridge (`NGINX_PROXY_APP_BRIDGE_ORIGIN`)
- `sandbox_ps` and sandbox restarts report why a container died (OOM, exit code)
- `buildCgroupParent` puts image builds under a memory-limited cgroup
- CarapaBot: `pdftoppm` (poppler-utils) for rendering PDF pages; builds take the newest Bun release and a daily OS refresh date so cached layers cannot hold back updates
- CarapaBot: layered `.agent/rules` reach Antigravity runs through `GEMINI.md`; Claude runs keep a tool result's `structuredContent` and `_meta`; an agent idly waiting on background tasks gets a reminder

### Changed
- CarapaBot's default image name and every bundled image reference follow `stacks/carapa-bot/VERSION`
- Stopping or recreating the api-relay refuses new requests for about a minute at most instead of up to 15, and Box recreates a stale relay promptly
- The CarapaBot CVE scan only reports findings; a scan that could not run is called out
- The CarapaBot image no longer ships the Pi, Prime and OMP model lists
- CarapaBot's browser runtime uses Playwright CLI 0.1.25 (`playwright-core` 1.66.0-alpha-2026-11-18); after moving to this image, run `harness.py update playwright` so the live browser viewer finds the matching version

### Fixed
- Security: a sandbox refuses to start when its group folder was replaced by a symlink, and project mounts skip folders reached through a symlink
- `sandbox_branch commit` never records another branch's tree after a half-failed checkout
- The Docker events watcher runs a catch-up sweep with backoff after it restarts
- A damaged ingress port reservation no longer affects other ports; nginx route changes are serialized, and a republished app keeps its earlier hostname
- The controller container health check probes `/health`
- ACP runs cancel the turn a reloaded session still holds after a sandbox restart
- Antigravity: sign-in works with Antigravity CLI 1.5, Board MCP tools load lazily so none are dropped, and runs start in folders that have their own `GEMINI.md`
- A Pi run whose last reply hit the output limit fails instead of completing
- quick-install: the audit log folder belongs to the deploy user, Codex is routed through the relay, and the relay learns Box's port
- `build.sh` stops with a clear message when the `.env` Compose needs is missing
- Generated nginx proxy routes accept uploads up to 50 MB
- Controller image: OpenSSL 3.5.10 (CVE-2026-107494, CVE-2026-124709) and cross-spawn 7.1.2 (CVE-2026-137197, CVE-2026-137198, CVE-2026-137199)

### Known Issues
- Controller image: the 3 HIGH findings of 0.1.0 remain; neither Buildx nor a Compose release ships the fixes yet
- CarapaBot image: npm bundles tar 7.5.21 (16 HIGH); the fixes need tar 8, which breaks npm. The Debian packages have no findings with a fixed version

## [0.1.0] - 2026-11-22

First public release.

### Added
- MCP server over stdio and Streamable HTTP, an HTTP API mode (`bun run start:http`) and a REST adapter that exposes every MCP tool on `POST /api/tools/:name`
- Docker Compose stack lifecycle (start, stop, restart, build) with before-start, after-start, before-stop and after-stop hooks, health check polling and a `:rollback` image tag before each deploy
- File read, write and edit within allowlisted mount paths; stack-declared mounts (`stack-mounts.yaml`)
- Git worktrees and branches: `sandbox_worktree`, the `sandbox_branch` lifecycle (`commit`, `prepare_review`, `inspect`, `merge`; enabled by `ENABLE_SANDBOX_GIT=true`) and project `.agent/worktree-{setup,teardown}.sh` and `after-start.sh` hooks
- `sandbox_issues` reads GitLab and GitHub issues with the project's provider account
- OPA/Rego policies compiled to WASM validate commands against per-stack allowlists for commands, arguments and environment variables (`sandbox_policy_check`); YAML network policies reload without a restart (`sandbox_network_policy_reload`)
- Per-instance bridge networks with no inter-container communication
- Ingress proxy for publishing project apps, and inbound SSH routes the operator enables per sandbox
- Admin API (`/api/admin/*`) and an admin dashboard at `/admin/`
- Bearer-token authentication with two tiers: `CARAPA_BOX_API_TOKEN` and the admin `CARAPA_BOX_ADMIN_TOKEN`
- `/health` reports the running build (version, git commit, build time, start time)
- Graceful shutdown: on SIGTERM the box refuses new tool calls and waits for in-flight ones (up to `CARAPA_BOX_SHUTDOWN_DRAIN_MS`, default 120000)
- Egress stack: Squid as the only outbound path, an api-relay that injects credentials so sandboxes never hold provider keys, and llama-proxy for local model engines. Box starts the egress services when they are not running
- Sign-in provider accounts (Claude, Codex, Antigravity, Muse, Grok, Cursor), several per provider: the relay keeps a session on one account and moves it only when that account's quota is used up. See `docs/provider-accounts.md`
- API-key provider accounts: Mistral Vibe, Mistral API, OpenRouter, Anthropic API, OpenAI API, Google Gemini API, NVIDIA API, Typesafe / Jev, GitLab and GitHub. Keys are checked on save and every 24 hours, and their expiry is reported
- Usage and spend reporting: subscription usage windows and resets, Mistral allowances, OpenRouter credit and month-to-date Anthropic API spend
- Project integrations: a token saved for one project is served only to that project's containers and only for the method and path pairs on its `allow` list. GitLab and GitHub are presets; custom HTTPS integrations use bearer, header, basic or query auth. See `egress-proxy/README.md`
- Remote MCP servers with OAuth: the relay logs in to operator-allowlisted servers, holds the tokens and serves them to the listed projects. See `docs/mcp-connections.md`
- Read-only git over HTTPS through the relay (`/gitlab-git/`, `/github-git/`) with a per-client repository allowlist, for sandboxes where SSH is blocked; there is no push
- Per-provider request pacing (`requestsPerSecond` in `relay-clients/`)
- Optional encryption at rest for the provider account store (`CARAPA_CREDENTIALS_KEY_FILE`, AES-256-GCM)
- CarapaBot agent stack with installable harnesses: Claude Code, Codex, Pi, Oh My Pi, OpenCode, Cursor, Antigravity, Grok Build, Muse Code, Mistral Vibe, Prime Agent and Hermes, all reaching their providers through the relay
- Shared browser for agents and Board's browser tab; `CARAPA_BROWSER_HEADED=1` runs it headed on a virtual display so a person can pass Cloudflare Turnstile checks
- `carapa-delegate` for one-shot subagents (`--tier fast|balanced|frontier`) and `restart-hold` to keep a sandbox from restarting during a long job
- Hub mode: a box connects to a CarapaBoard hub and uses the hub's provider accounts. See `docs/multi-host.md`
- Mac native runner: agents run in a per-project Seatbelt sandbox, with Board's shell tab (needs `tmux`) and live browser viewer; `bun run runner` updates its own checkout
- Linux runner with OpenShell sandboxes (experimental), including CarapaBrain services and libkrun microVMs (`openshell.driver: "vm"`). See `docs/multi-host.md`
- Agent-guided setup: CarapaBoard's setup skill for Box and Board together, or this repository's skill (`/setup` in Claude Code) and Codex plugin for CarapaBox alone
- `uninstall.sh` (in `.agent/skills/setup/scripts/`) removes the controller, egress proxy, controller-started stacks and the host-mode systemd user service. Images, install state and secrets are removed only on request; group directories, agent homes and CarapaBoard data are never removed. It prints the plan unless `--yes`
- CVE scanning of built images and before a stack starts (report-only)

### Security
- Hardened containers: non-root, read-only root filesystem, all capabilities dropped, `no-new-privileges`, and role-based seccomp and AppArmor profiles. The bundled agent stack runs under gVisor (`runtime: runsc`)
- Docker Hardened Images (DHI) base images, pinned by digest
- Policies fail closed: a missing or unloadable `base.wasm` denies
- Squid blocks private, loopback and link-local destinations after DNS resolution, allows CONNECT only to ports 80 and 443, and denies the Board and Box control-plane ports
- llama-proxy refuses Ollama and Docker Model Runner model-management endpoints from sandboxes, so model pulls cannot bypass Squid
- Sandbox mount sources are pinned through Docker volume subpaths, and IPC and group file operations never follow swapped symlinks
- Keyed git never takes its remote URL or helper programs from agent-writable repository config
- A sandbox's requests are accepted only for its own project's egress hostname, and its inbound SSH route is published only when the operator enables it
- A controller on loopback without a token rejects cross-origin browser requests
- Secrets are kept out of agent-editable worktrees and admin config responses; path traversal in stack and instance names is rejected; environment variables are filtered per policy

### Known Issues
- Controller image: 3 HIGH findings without a fixed release: CVE-2026-41567 and CVE-2026-42306 (`github.com/docker/docker`, vendored by Buildx) and CVE-2026-78661 (`golang.org/x/net` in Compose; fixed in 0.62.0, not yet in a Compose release)
- CarapaBot Debian runtime: 792 HIGH/CRITICAL findings, none with a fixed version (see `stacks/carapa-bot/SECURITY-SCAN.md`). The optional Alpine runtime (`./build.sh --alpine`) scans with 0 HIGH/CRITICAL, but its Chromium 149 is older than the Debian runtime's 156
- OpenShell runner: the browser viewer and per-task worktrees are not supported yet
- Mac native runner: Mac-local app previews are not supported yet
