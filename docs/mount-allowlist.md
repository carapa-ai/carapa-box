# Mount Path Allowlist

Prevents sandbox containers from bind-mounting arbitrary host directories.

## Problem

When CarapaBoard calls `sandbox_start`, it passes environment variables like
`LOCAL_REPO` and `GROUP_DIR` that become Docker bind mount sources in the
stack's `docker-compose.yml`:

```yaml
volumes:
  - ${LOCAL_REPO}:${WORKSPACE_PATH}
  - ${GROUP_DIR}:/workspace/group
```

Without validation, a compromised caller — or a rogue agent that modifies
project settings — could set `LOCAL_REPO` to any host path (e.g. `/etc`, `/root/.ssh`) and gain read/write access to it inside the next sandbox container.

## Solution

CarapaBox validates mount-path env var **values** against a read-only
allowlist before calling `docker compose up`.

### Flow

```
caller → sandbox_start(env: {LOCAL_REPO: "/home/user/project", ...})
       → filterEnvPassthrough()   ← filters which env KEYS pass through
       → validateMountPaths()     ← validates env VALUES against allowlist
       → validateProjectMounts()  ← validates PROJECT_MOUNTS (when the stack allows the key)
       → prepareSandboxDirectory() ← creates/checks workspace and IPC as controller UID/GID
       → startStack()             ← docker compose up (only if allowed)
```

### Enforcement point

`src/security.ts` → `validateMountPaths(env)`:

- Reads `config/mount-allowlist.yaml` (cached with mtime invalidation)
- Checks each path-type env key (`LOCAL_REPO`, `GROUP_DIR`, `IPC_MOUNT`, `AGENT_HOME`, `EXTRA_MOUNT_1`, `EXTRA_MOUNT_2`); the matching `EXTRA_MOUNT_N_NAME` folder names are also validated against the
  `allowed` base directories
- Returns an error string if any path is outside the allowlist, `null` if OK
- Called in `sandbox_start` (`src/tools/register.ts`) before workspace/IPC directory preparation and `startStack()`

### Board data directory (`CARAPA_DATA_DIR`)

The group folders and the sandbox IPC tree belong to the Board data directory
that this box serves (`CARAPA_DATA_DIR` in the Box `.env`) or, on a box that
hosts placed projects, to `CARAPA_BOX_GROUPS_ROOT` (the target of `@group/...`
references). They are mountable **without** an allowlist entry, but only
through the keys that carry them, so these folders can live outside every
allowlisted (agent-visible) folder. A groups root below is
`$CARAPA_DATA_DIR/groups` or `$CARAPA_BOX_GROUPS_ROOT`:

| Key | Box-owned root it may use |
| --- | --- |
| `GROUP_DIR` | a folder inside a groups root |
| `PROJECT_MOUNTS` entries | a folder inside a groups root |
| `IPC_MOUNT` | the IPC root: Box `IPC_MOUNT`, else `$CARAPA_DATA_DIR/data/ipc` |
| `LOCAL_REPO` | a folder inside a groups root only when it equals `GROUP_DIR` (Board's default workspace for a project without a repository) |
| `sandbox_git` `localRepo` (remote operations) | a folder inside a groups root only when it is the workspace the running sandbox mounts; git then gets that pinned volume subpath |
| `AGENT_HOME`, `EXTRA_MOUNT_N`, other `LOCAL_REPO` values, stack-declared mounts, linked-repository pushes (hook output, agent-written) | none: allowlist only |

A project setting (repository location, extra mounts) therefore cannot point a
sandbox at another project's group folder. `GROUP_DIR` and `PROJECT_MOUNTS`
get single group folders; the `groups` directory itself is refused unless an
allowlist entry covers it (see
[`GROUP_DIR`: own folder or parent `groups/`](#group_dir-own-folder-or-parent-groups)).
Symlink checks, the by-path bind guard and the provider-credentials exclusion
treat these roots like allowlist bases. A containerised Box should mount
the groups roots and the IPC root read-only at their host paths, like the
allowlisted workspaces, so it can see symlinks in them; a root it cannot see
is resolved lexically, as an unseen allowlist entry is.

### Project mounts (`PROJECT_MOUNTS`)

`PROJECT_MOUNTS` is a JSON array of `{ "name": string, "path": string }`. Each
entry is mounted read-only at `/workspace/projects/<name>` in the agent sandbox,
with no fixed number of entries. The key is honored only when the stack's
`env-passthrough.yaml` lists it (`stacks/carapa-bot` does). CarapaBox consumes
the value; it is not set in the container's environment, and `sandbox_exec`
drops it.

`validateProjectMounts(env)` in `src/security.ts` runs in `sandbox_start` next to
`validateMountPaths`, before any container is stopped or started, and returns a
`[SECURITY]` error when:

- the value is not a JSON array, or has more than 200 entries;
- an entry is not an object with string `name` and `path`;
- a `name` does not match `^[A-Za-z0-9][A-Za-z0-9._-]*$`, or is duplicated;
- a `path` contains a character matched by `UNSAFE_MOUNT_CHARS`, or is refused by `isMountPathAllowed`;
- `WORKSPACE_PATH` is `/workspace/projects` or below it (checked whenever the key is present, even with an empty list).

`projects` is a reserved extra-mount name (like `ipc` and `group`). Entries are
host paths; `@group/...` references are not resolved here.

An entry whose path does not exist, is a dangling link, or is not a directory
is **skipped, not fatal** (provided its nearest existing ancestor is allowed; a
missing path outside the allowlist is still refused): the start continues and the `sandbox_start` result lists the skipped
names, so one deleted project folder cannot block the sandbox. Every remaining
entry is pinned like the other mounts (`pinMountSource`, per-base bind volume,
`nocopy`, volume subpath, part of the returned pins) and never mounted by path.

An entry reached **through a symlink** is skipped too. The entry path is walked
like `resolveMountPath` does; a symlink whose containing directory (the
canonical path walked so far) is at or inside a resolved allowlist base makes
the entry a "linked entry", whatever its target. Reason: a sandbox that mounts a
parent folder read-write could replace a child's folder with a link to any
allowlisted directory (for example another user's group folder). A linked entry
is never pinned and its name is listed in the `sandbox_start` result (no
per-entry reason). It does not fail the start, so one sandbox cannot block other
users' mains. Links in a prefix outside every base (a groups root reached
through a linked data dir, an allowlist entry that is itself a link alias) keep
working. Entries with a `..` segment keep the checks above unchanged.

The chain is: `findLinkInsideAllowlist` (`src/security.ts`) in
`validateProjectMounts` (accepts a linked entry) and `pinSandboxMounts` (skips
it), then `pinMountSource(path, { refuseLinksInsideBase: true })` and
`verifyPinnedMounts` for `PROJECT_MOUNT_*` pins right before `up` (both throw a
`[SECURITY]` error for a link planted after the skip check, so the start fails
closed with nothing mounted), then Docker's volume subpath, opened without
following links on every container start. Other mount keys are unchanged.

Limit: if an allowlist base itself contains a link that leads to the groups root
(base `/home/u` with `/home/u/data -> /mnt/data`), every project mount below it
is skipped. Allowlist the canonical path (`/mnt/data`) and send canonical paths
instead.

`pinSandboxMounts` (`src/sandbox-mounts.ts`) writes the mounts to
`<state dir>/project-mounts/<project>.yml` (`CARAPA_BOX_STATE_DIR`, default
`generated/`), attached to the service that mounts `/workspace/group`.
`execCompose` adds that file to `COMPOSE_FILE`, so the ingress-migrated model
(rewritten from it on every start with ingress on) carries the mounts as well.
A start that does not rewrite the migrated model (ingress off) ignores an older
one when this start has project mounts (the migrated model would replace
`COMPOSE_FILE` and drop them) or when it still holds `/workspace/projects/`
mounts (it would bring back mounts this start dropped). The first check uses the
pins of this start, not a leftover file. Any other migrated model is used as
before. The file is outside the stacks directory (read-only to
CarapaBox) and the agent container, is rewritten on every `sandbox_start`, and is
deleted when the key is absent or the list is empty. A caller `COMPOSE_FILE`
cannot name it. Mounts change only on a container start. Runner-managed native
hosts (`src/runner/`) ignore the key.

## Configuration

### File location

```
carapa-box/config/mount-allowlist.yaml
```

Mounted into the container as `/app/config/mount-allowlist.yaml:ro`.

### Format

```yaml
# Host directories allowed as bind-mount sources.
# Empty list = no restriction (dev mode).
allowed:
  - /home/{user}/{your_repo}
```

Each entry is a base directory. Any path equal to or nested under an allowed
base is permitted. Path resolution uses `path.resolve()` to normalize before
comparison.

### Deny by default

When the `allowed` array is **empty** (or the file is missing), all mount paths
are **blocked**. You must explicitly list every allowed base directory.

## Editing the allowlist

The file is mounted read-only from the host. To update:

```bash
# Edit on the host
vim carapa-box/config/mount-allowlist.yaml

# No restart needed — the file is re-read on every sandbox_start call
# (cached with mtime check, so changes are picked up immediately)
```

No container rebuild is required.

## Security properties

1. **Read-only mount** — the config directory is `./config:/app/config:ro`,
   so even if the carapa-box process is compromised, the allowlist cannot be
   modified from inside the container.

2. **Deny by default** — if the file is unreadable or malformed, the
   fallback is `{ allowed: [] }`, which means no paths are permitted (once
   enforcement is active).

3. **No agent access** — agents run in separate sandbox containers and have
   no mount to the carapa-box config directory.

4. **Pre-Docker validation** — paths are checked before `docker compose up`
   is called, so an invalid path never reaches the Docker daemon.

## Isolation between projects

The allowlist decides which host directories a sandbox may mount. It does not
decide how many projects share one directory; that is an operator choice made
through `AGENT_HOME` and `GROUP_DIR`.

### `AGENT_HOME`: shared or per project

`stacks/carapa-bot/docker-compose.yml` mounts the same `AGENT_HOME` twice: read-write at
`/home/ubuntu` and read-only at `/opt/carapa/agent-home` (same
`AGENT_HOME_SUBPATH`). The read-only copy only protects the skill and rule views
that link to it. It does **not** stop the sandbox from writing the same files
through `/home/ubuntu`.

| | Shared `AGENT_HOME` (several projects, one directory) | Per-project `AGENT_HOME` |
| --- | --- | --- |
| What a sandbox can change | Any file under the shared home, which every other project runs or loads: `.claude/settings.json` (hooks), `.codex/config.toml`, shell rc files, `.agent/` skills and rules | Only that project's own home |
| Credentials and history | Shared (OAuth sessions, CLI history) | Separate |
| Effect of a compromised or careless project | Can alter what the other projects execute on their next start | Contained to the project |

The same applies to the host: what a sandbox writes under a shared directory
must never be executed there. See
[Trust boundary: shared volumes on the host](./security-policies.md#trust-boundary-shared-volumes-on-the-host).

### `GROUP_DIR`: own folder or parent `groups/`

- **Default, including main agents:** `GROUP_DIR` is the project's own group
  folder, mounted at `/workspace/group`. The sandbox can write that folder (its
  `CLAUDE.md`, memory, `.agent/rules`, `.agent/skills`) and nothing of other
  projects. Per-user main agents also mount only their own folder; the legacy
  global main agent that used the parent directory is retired in CarapaBoard.
- **Parent `groups/` directory (admin option):** if an admin points `GROUP_DIR`
  at the directory that contains all group folders, that sandbox gets write
  access to **every** project's group folder, including their `.agent/rules` and
  `.agent/skills`. It needs a mount-allowlist entry covering the parent (the
  [Board data directory](#board-data-directory-carapa_data_dir) grant covers
  single group folders only), so list the parent only on a host where that
  reach is intended.
- **`GROUP_DIR` must not be a symlink inside the allowlist.** A sandbox that
  mounts the parent folder can rename a child project's folder and put a link
  with that name in its place, which would make the child's sandbox mount the
  link target read-write. A start is therefore refused when the last component
  of `GROUP_DIR` is a symlink and the directory containing it is at or inside an
  allowlist base or the Box-owned groups root (value normalised first: trailing `/` and `.` segments do not
  hide it). A missing folder is fine (it is created at start). The refusal is
  returned by `sandbox_start` before anything is stopped or mounted:
  `[SECURITY] Mount path blocked: GROUP_DIR "<value>" is a symlink inside the mount allowlist (<linked path>). Replace the link with the real directory.`
  The same check runs again when the mounts are pinned and right before
  `docker compose up`. Operator fix: replace the link with the real directory
  (or a bind mount). Retrying with the link still in place is refused again.
  - Links earlier in the path are not examined (an allowlist entry that is an
    alias, a linked data directory on the way to `groups/`), so such hosts keep
    starting. A link whose containing directory is outside every allowlist base
    keeps working.
  - Limits: a sandbox that can already write `groups/` or an ancestor (the
    "parent `groups/`" option above, or a repository placed there) can plant a
    link in a prefix component; it already writes every group folder. A project
    whose own group folder is a link inside the allowlist (for example
    `groups/foo -> /mnt/big/foo`) no longer starts. A `GROUP_DIR` containing a
    `..` segment is refused even if it would resolve inside the allowlist.

### Recommendation

| Goal | Setup |
| --- | --- |
| Convenience: one login, shared skills and settings, trusted projects only | Shared `AGENT_HOME`; each project keeps its own `GROUP_DIR` |
| Isolation: projects that must not influence each other | Per-project `AGENT_HOME` **and** per-project `GROUP_DIR`; never a parent `groups/` directory |

For credential separation in the relay, see [API relay setup](api-relay-setup.md).

## Checked env keys

Currently validated (defined in `MOUNT_PATH_ENV_KEYS` in `src/security.ts`):

| Key          | Purpose                                                          |
| ------------ | ---------------------------------------------------------------- |
| `LOCAL_REPO` | Host directory bind-mounted as the agent's workspace             |
| `GROUP_DIR`  | Host directory bind-mounted as `/workspace/group`                |
| `IPC_MOUNT`  | Host directory for per-instance IPC (args, output, exit_code)    |
| `AGENT_HOME` | Host directory bind-mounted as the agent's home (`/home/ubuntu`) |

Other env vars (`WORKSPACE_PATH`, `DEFAULT_BRANCH`, `GIT_REPO`) are either
container-internal paths, URLs, or non-path values and don't need mount
validation.

`GROUP_DIR` must not be a symlink inside the allowlist (see
[`GROUP_DIR`: own folder or parent `groups/`](#group_dir-own-folder-or-parent-groups)).

`COMPOSE_FILE` is different: it makes `docker compose` load host files, which
would bypass the allowlist. A caller-supplied `COMPOSE_FILE` in `sandbox_start`
is validated (values from the stack `.env` stay trusted). Each `:`-separated
entry must match `^docker-compose[A-Za-z0-9._-]*\.yml$`, must not start with
`docker-compose.override.`, contain no `/` or `..`, and must exist in the stack
directory; otherwise a `[SECURITY]` error is returned before any hook or compose
call. `sandbox_exec` drops `COMPOSE_FILE` from the caller env entirely.

## Relationship to other security controls

| Control                | What it does                                           | Layer            |
| ---------------------- | ------------------------------------------------------ | ---------------- |
| `env-passthrough.yaml` | Filters which env **keys** pass through                | Key filtering    |
| **Mount allowlist**    | Validates env **values** (paths) against allowed bases | Value validation |
| seccomp profiles       | Restricts syscalls inside containers                   | Kernel           |
| AppArmor profiles      | Restricts file/network access inside containers        | Kernel           |
| `read_only: true`      | Prevents overlay rootfs writes                         | Container config |

The mount allowlist is the **only** control that prevents untrusted paths
from becoming Docker bind mount sources. All other controls operate after
the mount is already in place.
