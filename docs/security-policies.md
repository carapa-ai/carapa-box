# Security Policies

CarapaBox uses two policy systems for security enforcement:

1. **OPA/Rego trusted-tool policies** — authorize normalized stack-supplied control-plane tools (`sandbox_exec`)
2. **YAML network policies** — control which domains containers can reach (Squid ACLs)

## Prerequisites

| Component | Needs `opa` CLI? | When? |
|-----------|-----------------|-------|
| CarapaBox runtime | No | Loads pre-compiled `.wasm` files at runtime |
| Editing command policies (`.rego`) | Yes | After editing, run `scripts/compile-policies.sh` |
| Editing network policies (`.yaml`) | No | Changes detected and applied automatically |
| CI/CD pipeline | Optional | Only if you validate `.rego` files in CI |

### Installing OPA CLI

**Linux (amd64):**
```bash
curl -L -o ~/.local/bin/opa https://openpolicyagent.org/downloads/v1.14.0/opa_linux_amd64_static
chmod +x ~/.local/bin/opa
```

**Linux (arm64):**
```bash
curl -L -o ~/.local/bin/opa https://openpolicyagent.org/downloads/v1.14.0/opa_linux_arm64_static
chmod +x ~/.local/bin/opa
```

**macOS:**
```bash
brew install opa
```

**Verify:**
```bash
opa version
```

## Command Policies (OPA/Rego)

Trusted-tool policies authorize normalized `sandbox_exec` invocations by service via OPA/Rego compiled to WASM.

### File layout

```
config/policies/
  base.rego          # shared deny rules (injection, interpreters, length limits)
  base.wasm          # compiled

stacks/carapa-bot/
  policy.rego        # service rules for normalized trusted-tool invocations
  policy.wasm        # compiled (run scripts/compile-policies.sh)
```

### How it works

1. CarapaBox parses a single invocation and reads the stack's declared command source
2. Stacks declaring `x-carapa-command-source: image` in their base Compose file resolve bare names to `/usr/local/ai-cli-bin/<name>`. Other stacks retain override lookup. A valid immediate-child override is normalized to `/usr/local/stack-cli-bin/<name>`; if absent, resolution falls back to image-owned `/usr/local/ai-cli-bin/<name>`. Present but invalid overrides fail closed
3. It loads `policy.wasm` and evaluates the normalized command (base deny rules + stack allow rules)
4. It executes the parsed argv directly, without `sh -c`; stacks without `policy.wasm` remain denied

### Editing command policies

1. Edit the `.rego` file (e.g., `stacks/carapa-bot/policy.rego`)
2. Compile:
   ```bash
   bash scripts/compile-policies.sh
   ```
3. Test:
   ```bash
   # Rego unit tests
   opa test config/policies/ stacks/*/policy.rego -v

   # Or use the MCP tool
   sandbox_policy_check name=carapa-bot service=agent command="/usr/local/stack-cli-bin/run-agent.sh --help"
   ```
4. Commit both `.rego` and `.wasm` files

### Policy structure

**Base policy** (`config/policies/base.rego`) — deny rules that apply to all stacks:
- Command length > 8192 bytes
- Shell injection: backticks, `$()`, `$VAR`
- Inline env var assignments (`VAR=val command`)
- Dangerous interpreters + eval flags (`bash -c`, `python -e`, etc.)

**Stack policy** (e.g., `stacks/carapa-bot/policy.rego`) — allow rules:
- Allowlist patterns: specific commands permitted per service
- Inherits all base deny rules

### MCP tools

| Tool | Description |
|------|-------------|
| `sandbox_policy_check` | Dry-run a command — returns allow/deny + matched rule |

## Network Policies (YAML)

Network policies control which domains agent containers can reach via the Squid egress proxy. They are plain YAML files — no compilation needed.

### File layout

```
config/policies/
  network-base.yaml       # domains allowed for all stacks

stacks/carapa-bot/
  network-policy.yaml     # additional domains for this stack (optional)
```

### How it works

1. CarapaBox watches all `network-policy.yaml` and `network-base.yaml` files
2. On change (2s debounce): collects all domains → generates squid.conf → applies via `squid -k reconfigure`
3. On startup: squid entrypoint checks for a generated config and uses it if present

Every allow rule for an allowed domain also carries `!private_dst`, so Squid refuses to connect when the domain resolves to a private, loopback, link-local or cloud-metadata address: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `fc00::/7` and `fe80::/10`. The check runs after DNS resolution and only on requests whose domain and source already matched, so Squid does not resolve arbitrary names. A name that resolves to both public and private addresses is denied. Every `dstdomain` ACL uses `-n`, so IP-literal requests (`CONNECT 1.2.3.4:443`, `GET http://1.2.3.4/`) are denied without reverse DNS lookups and never match a domain ACL. `host.docker.internal` stays reachable through the separate `host_services` rule: it first denies `host_deny_ports` (default `3000, 3100`: Board and carapa-box, which sandboxes reach only through api-relay), then allows `host_ports` (default `3000-9999, 11434`). Both are optional lists in `network-base.yaml`; entries are an integer port or a `low-high` range (1-65535), invalid entries are skipped with a warning, and a list with no valid entry falls back to its default.

> **Admin note — non-default Board or carapa-box ports.** `host_deny_ports` is not auto-detected. The root `docker-compose.yml` publishes carapa-box as `${MCP_SANDBOX_PORT:-3100}` on the host (the container itself is pinned to 3100), and `CARAPA_BOARD_URL` is only set in the egress-proxy env and is often empty. If Board or carapa-box listen on other host ports, set `host_deny_ports` in `network-base.yaml` to those ports. Otherwise they fall inside the `host_ports` range and sandboxes reach them directly through Squid. The other routes from sandboxes to the host (api-relay and llama-proxy) are listed in the [egress-proxy README](../egress-proxy/README.md#network-topology-and-sandbox-to-host-paths).

### Web tools

Board web tools are the intended way for sandboxes to reach the open web. The points below describe **Board behaviour** (verified in the Board repository), not CarapaBox code.

- **URL guard.** Board blocks non-http(s) schemes and loopback, private, container-network and cloud-metadata targets, and re-checks every redirect. `web_view`, `web_fetch_image`, the Board proxy, x-post and grounded search all use it. Residual risks Board names: DNS rebinding, and DNS lookups done by an upstream proxy.
- **Routing through squid.** The guard leaves `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` to the runtime, so an admin can send Board's fetches through an egress proxy. Two CarapaBox requirements apply. Squid has no published host port today (the `squid` service in `egress-proxy/docker-compose.yml` has no `ports:`), so one must be published, bound to a host-only address. Squid also needs a source rule for Board; without it only the sandbox base allowlist (`config/policies/network-base.yaml`) applies to Board's fetches.
- **Per project.** Web tools are the `web` toolset in Board; a project can be configured without them.
- **Browser.** In Docker sandboxes `browser-open` launches a local Chromium inside the sandbox (`stacks/carapa-bot/bin/browser-open`, `localLaunch` in `stacks/carapa-bot/bin/browser-xvfb.cjs`), whose only network exit is squid. A CDP endpoint (`PLAYWRIGHT_MCP_CDP_ENDPOINT`) is used only for native Mac projects, which drive the hub's browser sidecar through the relay (`browser-open`; [multi-host](multi-host.md)).

### Editing network policies

Just edit the YAML file and save. Changes are applied within ~2 seconds.

```yaml
# stacks/carapa-bot/network-policy.yaml
allowed_domains:
  - .example.com
  - api.myservice.io
```

The base policy (`config/policies/network-base.yaml`) contains domains shared across all stacks: AI providers, package managers, dev docs, etc. Per-stack files add to this list.

The base policy may also define `relay_domains`: hosts (e.g. remote MCP / OAuth authorization servers) that only the api-relay container can reach via `CONNECT`. They are removed from the base and per-stack ACLs, and an `http_access deny` for them is placed before every base/stack allow, so wildcard entries such as `.googleapis.com` cannot admit sandboxes. If the relay container IP is unknown the allow rule is omitted and the hosts are denied for everyone. The api-relay SNI bridge on :443 (which reaches squid from the relay's own IP) refuses SNI hosts that match a `relay_domains` entry. It reads the list from `generated/squid-generated.conf`, mounted read-only into the api-relay container (`RELAY_SQUID_CONF`, default `/app/squid-generated.conf`), and fails closed: if it cannot read that file it refuses every SNI tunnel.

The base policy may also define `relay_private_hosts`, for a host the api-relay must reach although it resolves to a private address (e.g. a GitLab that is only reachable over the operator's VPN):

```yaml
relay_private_hosts:
  - host: gitlab.ex.test
    dst: 10.44.0.1/32
```

`host` must be an exact hostname (no wildcard, no leading dot, no IP literal). `dst` must be a single IPv4/IPv6 address or CIDR inside the private ranges that squid otherwise blocks; the name must resolve inside it. Invalid entries are skipped with a warning and never widen into a broader rule. Squid then allows only `CONNECT` on port 443 from the api-relay IPs to that host when it resolves inside `dst`, and denies the host for every other source before any base/stack allow (so a wildcard such as `.ex.test` cannot admit sandboxes). The host is removed from the base and per-stack ACLs. Without known relay IPs only the deny is emitted.

An entry may set `exclusive: false` (boolean, default `true`) when other sources must keep the access they already have, e.g. a develop host that sandboxes reach through their own published-host rules:

```yaml
relay_private_hosts:
  - host: app.dev.ex.test
    dst: 10.44.0.5/32
    exclusive: false
```

A non-exclusive entry emits only the relay allow (still ahead of the `relay_domains` deny). It adds no deny line and does not remove the host from the base/per-stack ACLs, so every other source is treated as if the entry did not exist (`!private_dst` blocking, own published hosts, `all_published_hosts_projects`). Without known relay IPs it grants nothing. A non-boolean `exclusive` makes the entry invalid (skipped with a warning). If one host is listed with both values, all its entries are exclusive. The SNI bridge refuses non-exclusive hosts as well. Every other private destination stays blocked by `!private_dst`. The api-relay SNI bridge refuses these hosts too, exactly like `relay_domains`, so a sandbox cannot open a raw TLS tunnel from the relay's IP.

Each running project's sandbox containers (by their address on the project network or on the shared `agent_egress` network) may `CONNECT` on port 443 to the exact hostnames the host nginx serves for that project (its project route and its enabled app publications), although they resolve to a private address; loopback, link-local and metadata destinations stay blocked. Other projects' names are denied. The base policy may widen this for named projects with `all_published_hosts_projects` (compose project names, e.g. the main agent's sandbox):

```yaml
all_published_hosts_projects:
  - carapa-brain-main
```

The sandboxes of a listed project may then open every running project's published hostnames under the same restrictions. Invalid names are skipped with a warning.

### MCP tool

| Tool | Description |
|------|-------------|
| `sandbox_network_policy_reload` | Force reload all network policies and reconfigure squid |

### Verifying

Check the generated config:
```bash
cat egress-proxy/squid-generated.conf
```

Check squid is using it:
```bash
# From the stack administrator's host shell (sandbox_exec has no general PATH surface)
docker compose -f egress-proxy/docker-compose.yml exec squid squid -k check
```

## Environment Passthrough (YAML)

When starting a stack via `sandbox_start`, callers can pass environment variables. The `env-passthrough.yaml` file controls which env var keys are allowed through — all others are silently dropped.

### File location

```
stacks/carapa-bot/env-passthrough.yaml
```

### Format

```yaml
# Environment variables that callers can inject via sandbox_start
allowed_keys:
  - LOCAL_REPO
  - GIT_REPO
  - DEFAULT_BRANCH
  - GROUP_DIR
  - WORKSPACE_PATH
  - COMPOSE_FILE
```

Only keys listed here will be passed to `docker compose up`. This prevents callers from injecting arbitrary env vars that might override security-sensitive settings inside the stack.

### Behavior

- If the file is missing: no env vars pass through (empty object returned)
- If the file exists but `allowed_keys` is empty: same — nothing passes through
- Keys not present in the caller's env are silently skipped
- No compilation or restart needed — read on every `sandbox_start` call

### Keys `sandbox_start` refuses

Caller `env` is also merged into the environment of the controller-side lifecycle hooks (`before-start.sh`, `before-stop.sh`, ...), which run with the controller's own environment. A `sandbox_start` call whose `env` contains a key that makes bash, the dynamic loader or an interpreter load caller-chosen code or config is rejected with a `[SECURITY] sandbox_start env rejected: ...` error and nothing is started. Refused keys: `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `IFS`, `PATH`, `CDPATH`, `GLOBIGNORE`, `PROMPT_COMMAND`, names that are not valid shell identifiers, and (case-insensitive) the prefixes `LD_`, `DYLD_`, `GLIBC_`, `BUN_`, `NODE_`, `NPM_`, `DENO_`, `PYTHON`, `PERL`, `RUBY`, `DOCKER_`, `GIT_` (except `GIT_REPO`), `XDG_`, `JAVA_`, `_JAVA_`, `JDK_JAVA_`, plus `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE`, `SSH_AUTH_SOCK`, `HOME`, `TMPDIR`, `GCONV_PATH`, `NLSPATH`, `LOCPATH`, `HOSTALIASES`, `GOFLAGS`. The same keys are dropped from stack `.env` values before a hook runs.

### Migration

To verify the contents:

```bash
cat stacks/carapa-bot/env-passthrough.yaml
```

## Security model

Mount allowlists compare resolved filesystem paths, including existing symlinks
in both the requested path and the configured roots. New directories beneath
approved roots are allowed; dangling or looping links, inaccessible paths, and
non-directory parents are rejected. Symlinks are resolved before `..` traversal
is evaluated. Provider credential directories and their ancestors remain blocked,
including through aliases or when the credential directory has not been created.
These checks validate the filesystem visible to the controller at check time;
operators must keep mount paths under trusted control until Docker mounts them.

Both systems follow the same principle: **deny by default, allow explicitly**.

```
sandbox_exec request
  │
  ├─ Resolve one stack-supplied executable and parse argv (no shell)
  │    ↓ (invalid path/operator/symlink → reject)
  ├─ OPA base policy: deny injection, interpreters, length
  │    ↓ (if any deny → reject)
  ├─ OPA stack policy: authorize normalized trusted tool for service
  │    ↓ (if no allow → reject)
  └─ Execute trusted-tool argv
       │
       └─ Network request from container
            │
            ├─ Squid ACL: domain in allowed list?
            │    ↓ (if no → block)
            └─ Forward via proxy
```

Command policies are evaluated per-request (WASM, microseconds). Network policies are applied once when the config changes (squid reconfigure). Both produce audit log entries.

### Trust boundary: shared volumes on the host

Sandbox isolation ends at the volumes a sandbox shares with the host. Whatever an agent writes there is still on the host afterwards, and it runs if anything on the host executes it, outside every sandbox.

**The rule: every path a sandbox can write is untrusted input on the host.** Reading and copying from it is fine. Executing from it is not, and the sandbox does not cover that.

A standard stack (`stacks/carapa-bot/docker-compose.yml`, see [mount-allowlist.md](./mount-allowlist.md)) lets the sandbox write:

- `LOCAL_REPO`, mounted at `WORKSPACE_PATH`: the repository, including `.git`, `.agent/` and any worktrees. In `GIT_REPO` mode (`docker-compose.git.yml`) this is a named Docker volume, with the same rule for anything you copy out of it;
- `GROUP_DIR`, mounted at `/workspace/group`;
- `IPC_MOUNT`, mounted at `/workspace/ipc`;
- `AGENT_HOME`, mounted at `/home/ubuntu`. The read-only copy at `/opt/carapa/agent-home` is the same files;
- any further mount a stack declares in `stack-mounts.yaml` without `read_only`.

`EXTRA_MOUNT_1` and `EXTRA_MOUNT_2` are mounted read-only, but their content is whatever the host folder holds.

#### What counts as executing

Much of it is implicit. On the host, none of these may run against a writable path:

- **Git** in that directory: hooks (`.git/hooks`, or a directory named by `core.hooksPath` in `.git/config`) and programs named in config (`core.fsmonitor`, filters, diff and merge drivers, `core.sshCommand`, aliases).
- **An editor or IDE** opening the folder: task files, workspace settings, extensions recommended by the folder, and linters or formatters whose configuration is code.
- **Package managers and build tools**: install scripts, build scripts, `Makefile`s and plugins.
- **Shell integrations**: a prompt that shows Git status (it runs `git status`), and per-directory environment loaders.
- **`docker compose`** or other tooling fed with a compose file, env file or Dockerfile from there.
- **The project's own scripts and binaries**, and shell rc files or tool settings under an agent home.

#### How CarapaBox keeps to this

- **Repo-owned hooks run in the container.** `.agent/worktree-*.sh` hooks run through `runWorktreeHook` in `src/tools/register.ts` (`docker compose exec` in the sandbox service, see [git-worktrees.md](./git-worktrees.md#worktree-hooks)), and `.agent/after-start.sh` runs through `docker exec` in `src/compose/project-startup.ts`. Neither runs on the controller.
- **Controller-side hooks come from the stack folder.** `before-start.sh`, `before-stop.sh` and the others are read from the admin-managed stack folder by `src/compose/hooks.ts`, not from the repository (see [Environment Passthrough](#keys-sandbox_start-refuses)).
- **Remote Git is forced to safe settings.** `REMOTE_GIT_CONFIG_OVERRIDES` in `src/tools/register.ts` sets `core.hooksPath=/dev/null`, `core.fsmonitor=false`, an empty `core.alternateRefsCommand`, no submodule recursion, `push.gpgSign=false` and no automatic `gc` or maintenance. `gitHardeningEnvArgs` in `src/tools/pinned-git.ts` passes them as `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, together with `GIT_CONFIG_NOSYSTEM=1`. Such Git runs in an ephemeral `carapa/git-ssh` container, not on the host.

#### What an operator should do

- Do host work in a **clone outside every mount**, and take agent work in by fetching it over a `file://` URL (`git clone --no-local file:///srv/project/repo`, or `git fetch file:///srv/project/repo`) or from the shared remote. Never run `git`, an editor, a build or a prompt integration inside the shared directory itself. Git's own documentation says `upload-pack` tries to avoid dangerous configuration and hooks of the repository it serves, which makes cloning an untrusted repository supported, and it also suggests running it as another user for extra safety (`git-upload-pack(1)`, section SECURITY). Treat it as reduced risk, not none.
- **Partial stopgap, Git only.** If you must run Git in a shared directory, force the settings through the environment. This is a blocklist: it covers only Git, only programs that inherit this environment, and only the two settings named. It also disables your own hooks there.

  ```bash
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_COUNT=2 \
    GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null \
    GIT_CONFIG_KEY_1=core.fsmonitor GIT_CONFIG_VALUE_1=false
  ```

#### Worked example: Git

Measured with git 2.47.3 in a throwaway repository whose `.git/config` sets `core.hooksPath` to a directory holding a `pre-commit` hook and `core.fsmonitor` to a program (both only write a marker file):

| Command | Result |
|---|---|
| plain `git status` | the `core.fsmonitor` program ran |
| plain `git commit` | the planted hook ran too |
| same, with `core.hooksPath=/dev/null` in the global config | both still ran: repository config overrides global config |
| same, with `core.hooksPath=/dev/null` and `core.fsmonitor=false` forced through `GIT_CONFIG_COUNT` environment variables | nothing ran |
| `git clone --no-local file://<repo>` into a new directory | nothing ran; the files arrived |

#### macOS Seatbelt runner

The macOS runner (see [multi-host.md](./multi-host.md)) denies sandbox writes to part of the repository, listed in `repoWriteDenies` in `src/runner/os-sandbox.ts`: `.git/hooks`, `.git/config`, `.git/config.worktree`, `.git/modules`, `.gitmodules`, `.mcp.json`, `.claude/settings*.json`, `.claude/commands`, `.claude/agents`, `.vscode`, `.idea` and nested `.git` directories. It applies to the repository and extra mounts only. Container boxes have no such deny list. This narrows the problem and does not replace the rule: the group, IPC and agent-home directories stay writable, and so does everything in the repository that is not listed (build files, scripts, other tool configuration).
