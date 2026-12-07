import { getConfigDir } from "./installation-paths.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { hasOpaPolicy, evaluatePolicy, type PolicyInput } from "./policy.js";
import { parseYamlList } from "./yaml-utils.js";
import { parse as parseYaml } from "yaml";

/**
 * Filter an env record through the stack's env_passthrough allowlist.
 * Reads from env-passthrough.yaml in the stack directory.
 * Only keys listed in the allowlist are returned.
 * Returns an empty object if no allowlist is defined or the file is missing.
 */
export async function filterEnvPassthrough(
    stackPath: string,
    env: Record<string, string>
): Promise<Record<string, string>> {
    const yamlPath = path.join(stackPath, "env-passthrough.yaml");
    try {
        const content = await fsp.readFile(yamlPath, "utf-8");
        const allowlist = parseYamlList(content, "allowed_keys");
        const filtered: Record<string, string> = {};
        for (const key of allowlist) {
            if (key in env) filtered[key] = env[key];
        }
        return filtered;
    } catch {
        // intentionally swallowed: env-passthrough.yaml unreadable, no env vars passed through (safe default — no caller env leaks into sandbox)
        return {};
    }
}

const COMPOSE_FILE_NAME_RE = /^docker-compose[A-Za-z0-9._-]*\.yml$/;

/**
 * Validate a caller-supplied COMPOSE_FILE value. Every ':'-separated entry must
 * be a bare docker-compose*.yml name that exists in the stack directory.
 * Returns a [SECURITY] error message, or null when valid.
 */
export async function validateComposeFileEnv(
    stackPath: string,
    value: string
): Promise<string | null> {
    const entries = value.split(":");
    for (const entry of entries) {
        if (
            !COMPOSE_FILE_NAME_RE.test(entry)
            || entry.startsWith("docker-compose.override.")
            || entry.includes("/")
            || entry.includes("..")
        ) {
            return `[SECURITY] COMPOSE_FILE entry "${entry}" rejected: only bare docker-compose*.yml names (no paths, no override files) are allowed`;
        }
        try {
            await fsp.access(path.join(stackPath, entry));
        } catch {
            return `[SECURITY] COMPOSE_FILE entry "${entry}" rejected: file not found in stack directory`;
        }
    }
    return null;
}

// ── Command validation (OPA-only) ────────────────────────────────────────

const MAX_COMMAND_LENGTH = 8192;
export const TRUSTED_BIN_CONTAINER_PATH = "/usr/local/ai-cli-bin";
export const STACK_BIN_CONTAINER_PATH = "/usr/local/stack-cli-bin";

export type TrustedCommand = {
    argv: string[];
    command: string;
    executable: string;
};

function quoteCommandArgument(value: string): string {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

const RESTART_RECOVERY_RECEIPT_RE =
    /^(run-agent\.sh \/workspace\/ipc\/runs\/([A-Za-z0-9][A-Za-z0-9._-]*)) && : > \/workspace\/ipc\/runs\/\2\/\.restart-recovery-dispatched$/;

/**
 * Recognise the Board's exact restart-recovery launch form
 * `run-agent.sh /workspace/ipc/runs/<id> && : > /workspace/ipc/runs/<id>/.restart-recovery-dispatched`.
 * Returns the shell-free command part and the receipt path the box must create after exit 0, or null.
 */
export function splitRestartRecoveryReceipt(command: string): { command: string; receipt: string } | null {
    const match = RESTART_RECOVERY_RECEIPT_RE.exec(command);
    if (!match) return null;
    const id = match[2];
    if (id === "." || id === ".." || id.includes("..")) return null;
    return { command: match[1], receipt: `/workspace/ipc/runs/${id}/.restart-recovery-dispatched` };
}

/** Parse one shell-like invocation without permitting shell evaluation. */
export function parseCommandArgv(command: string): { ok: true; argv: string[] } | { ok: false; reason: string } {
    const argv: string[] = [];
    let word = "";
    let wordStarted = false;
    let quote: "'" | '"' | null = null;
    let escaped = false;

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (escaped) {
            // An unquoted backslash-newline is a line continuation: it neither
            // becomes part of the argument nor starts a new one.
            if (ch !== "\n") {
                word += ch;
                wordStarted = true;
            }
            escaped = false;
            continue;
        }
        if (quote) {
            if (ch === quote) {
                quote = null;
            } else if (quote === '"' && ch === "\\") {
                const next = command[i + 1];
                if (next === undefined) {
                    return { ok: false, reason: "Unterminated quote or escape sequence." };
                }
                // POSIX-like double-quote semantics: backslash is special only
                // before $, `, ", \, or newline. Otherwise it is literal.
                if ("$`\"\\".includes(next)) {
                    word += next;
                    i++;
                } else if (next === "\n") {
                    i++;
                } else {
                    word += "\\";
                }
            } else if (quote === '"' && (ch === "`" || (ch === "$" && command[i + 1] === "("))) {
                return { ok: false, reason: "Command substitution is not allowed." };
            } else {
                word += ch;
            }
            wordStarted = true;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            wordStarted = true;
            continue;
        }
        if (ch === "\n" || ch === "\r") {
            return { ok: false, reason: "Multiple command segments are not allowed." };
        }
        if (/\s/.test(ch)) {
            if (wordStarted) {
                argv.push(word);
                word = "";
                wordStarted = false;
            }
            continue;
        }
        if ("|&;<>".includes(ch)) {
            return { ok: false, reason: `Shell control operator '${ch}' is not allowed.` };
        }
        if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
            return { ok: false, reason: "Command substitution is not allowed." };
        }
        word += ch;
        wordStarted = true;
    }
    if (quote || escaped) return { ok: false, reason: "Unterminated quote or escape sequence." };
    if (wordStarted) argv.push(word);
    if (argv.length === 0) return { ok: false, reason: "Command is empty." };
    return { ok: true, argv };
}

async function validateStackExecutable(trustedBin: string, hostTarget: string): Promise<string | null> {
    try {
        const [binReal, targetReal, targetStat] = await Promise.all([
            fsp.realpath(trustedBin),
            fsp.realpath(hostTarget),
            fsp.stat(hostTarget),
        ]);
        if (path.dirname(targetReal) !== binReal) {
            return "Trusted executable symlink escapes the stack bin directory.";
        }
        if (!targetStat.isFile() || (targetStat.mode & 0o111) === 0) {
            return "Trusted executable is not a regular executable file.";
        }
        return null;
    } catch {
        return "Trusted executable is missing or inaccessible.";
    }
}

/** Resolve sandbox_exec's first token to a stack override or image-built default. */
export async function resolveTrustedCommand(stackPath: string, requested: string): Promise<
    { ok: true; value: TrustedCommand } | { ok: false; reason: string; command?: string }
> {
    if (requested.length > MAX_COMMAND_LENGTH) {
        return { ok: false, reason: `Command exceeds maximum length (${requested.length} > ${MAX_COMMAND_LENGTH} bytes).` };
    }
    const parsed = parseCommandArgv(requested);
    if (!parsed.ok) return parsed;
    const requestedExecutable = parsed.argv[0];
    let executableName: string;
    let containerBin: string;
    let validateStackPath = false;
    if (requestedExecutable.startsWith("/")) {
        executableName = path.basename(requestedExecutable);
        const builtInExecutable = `${TRUSTED_BIN_CONTAINER_PATH}/${executableName}`;
        const stackExecutable = `${STACK_BIN_CONTAINER_PATH}/${executableName}`;
        if (requestedExecutable === stackExecutable && executableName !== "") {
            containerBin = STACK_BIN_CONTAINER_PATH;
            validateStackPath = true;
        } else if (requestedExecutable === builtInExecutable && executableName !== "") {
            containerBin = TRUSTED_BIN_CONTAINER_PATH;
        } else {
            return { ok: false, reason: `Executable must be an immediate child of ${STACK_BIN_CONTAINER_PATH} or ${TRUSTED_BIN_CONTAINER_PATH}.` };
        }
    } else {
        if (requestedExecutable.includes("/") || requestedExecutable === "." || requestedExecutable === "..") {
            return { ok: false, reason: `Bare executable names must not contain a path.` };
        }
        executableName = requestedExecutable;
        // Published stacks keep bin/ as build input, without mounting it. An
        // explicit stack declaration keeps source files from shadowing the image.
        let source: unknown;
        try {
            source = parseYaml(await fsp.readFile(path.join(stackPath, "docker-compose.yml"), "utf8"))?.["x-carapa-command-source"];
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                return { ok: false, reason: "Cannot read the stack command source." };
            }
        }
        if (source !== undefined && source !== "image" && source !== "stack") {
            return { ok: false, reason: "Invalid x-carapa-command-source; expected image or stack." };
        }
        const hostTarget = path.join(stackPath, "bin", executableName);
        try {
            if (source === "image") {
                containerBin = TRUSTED_BIN_CONTAINER_PATH;
            } else {
                await fsp.lstat(hostTarget);
                containerBin = STACK_BIN_CONTAINER_PATH;
                validateStackPath = true;
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                return { ok: false, reason: "Trusted executable override is inaccessible." };
            }
            containerBin = TRUSTED_BIN_CONTAINER_PATH;
        }
    }

    const trustedBin = path.join(stackPath, "bin");
    const hostTarget = path.join(trustedBin, executableName);
    const argv = [`${containerBin}/${executableName}`, ...parsed.argv.slice(1)];
    const normalizedCommand = argv.map(quoteCommandArgument).join(" ");
    if (validateStackPath) {
        const reason = await validateStackExecutable(trustedBin, hostTarget);
        if (reason) return { ok: false, reason, command: normalizedCommand };
    }

    return { ok: true, value: { argv, command: normalizedCommand, executable: executableName } };
}

/**
 * Validates if a command is allowed for a specific service in a stack.
 * Uses the OPA/Rego policy engine (policy.wasm). Stacks without a compiled
 * policy are rejected.
 */
export async function validateCommand(
    stackPath: string,
    service: string,
    command: string,
    tool = "sandbox_exec",
    options: { shellFree?: boolean } = {}
): Promise<{ allowed: boolean; reason?: string; policy_name: string }> {
    if (command.length > MAX_COMMAND_LENGTH) {
        return {
            allowed: false,
            reason: `Command exceeds maximum length (${command.length} > ${MAX_COMMAND_LENGTH} bytes).`,
            policy_name: "command_length"
        };
    }

    if (!(await hasOpaPolicy(stackPath))) {
        return {
            allowed: false,
            reason: "No policy.wasm found. Compile a .rego policy with: bash scripts/compile-policies.sh",
            policy_name: "missing_policy"
        };
    }

    const segResult = splitShellCommand(command);
    const segments = segResult.ok ? segResult.segments : [command];
    const firstSeg = segments[0]?.trim() || "";
    const binary = path.basename(firstSeg.split(/\s+/)[0] || "").toLowerCase();

    const input: PolicyInput = {
        command,
        segments: segments.map(s => s.trim()).filter(Boolean),
        binary,
        service,
        stack: path.basename(stackPath),
        env_keys: [],
        tool,
        shell_free: options.shellFree === true,
    };

    const result = await evaluatePolicy(stackPath, input);
    return {
        allowed: result.allow,
        reason: result.allow ? undefined : result.reason,
        policy_name: result.policy_name,
    };
}

// ── Shell command splitting ──────────────────────────────────────────────

/**
 * Splits a command string by shell operators |, ;, &&, ||, >, <, and newlines while respecting quotes.
 */
export function splitShellCommand(command: string): { ok: true; segments: string[] } | { ok: false; reason: string } {
    const segments: string[] = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        const next = command[i + 1];

        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }

        // Inside single quotes a backslash is literal, like in the shell.
        if (inSingle) {
            if (ch === "'") inSingle = false;
            current += ch;
            continue;
        }

        if (ch === "\\") {
            escaped = true;
            current += ch;
            continue;
        }

        if (inDouble) {
            if (ch === '"') inDouble = false;
            current += ch;
            continue;
        }

        if (ch === "'") {
            inSingle = true;
            current += ch;
            continue;
        }

        if (ch === '"') {
            inDouble = true;
            current += ch;
            continue;
        }

        if (ch === "|" || ch === "&" || ch === ";" || ch === ">" || ch === "<" || ch === "\n" || ch === "\r") {
            segments.push(current);
            current = "";

            if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
                i++;
            }
            continue;
        }

        current += ch;
    }

    if (inSingle || inDouble || escaped) {
        return { ok: false, reason: "Unterminated quote or escape sequence" };
    }

    segments.push(current);
    return { ok: true, segments: segments.filter(s => s.trim().length > 0) };
}

// ── Mount path allowlist ─────────────────────────────────────────────────

interface MountAllowlist {
    allowed: string[];
}

const MOUNT_ALLOWLIST_PATH = path.join(getConfigDir(), "mount-allowlist.yaml");

let cachedAllowlist: MountAllowlist | null = null;
let cachedMtime = 0;

async function loadMountAllowlist(): Promise<MountAllowlist> {
    try {
        const stat = await fsp.stat(MOUNT_ALLOWLIST_PATH);
        if (stat.mtimeMs !== cachedMtime || !cachedAllowlist) {
            const raw = await fsp.readFile(MOUNT_ALLOWLIST_PATH, "utf-8");
            cachedAllowlist = { allowed: parseYamlList(raw, "allowed") };
            cachedMtime = stat.mtimeMs;
        }
        return cachedAllowlist!;
    } catch {
        // intentionally swallowed: mount-allowlist.yaml unreadable, returns empty list;
        // empty allowlist = deny all mount paths (secure default)
        return { allowed: [] };
    }
}

// Resolve existing components before evaluating "..". Lexically normalizing the
// whole path first would hide a symlink followed by a parent-directory traversal.
// Missing ordinary components are allowed for directories created at startup;
// dangling links, link loops, inaccessible paths and non-directory parents fail.
// onLink is called for every symlink component, before it is followed, with the
// link path and the canonical directory that contains it.
async function resolveMountPath(value: string, onLink?: (link: string, container: string) => void): Promise<string> {
    const absolute = path.isAbsolute(value) ? value : `${process.cwd()}${path.sep}${value}`;
    const { root } = path.parse(absolute);
    const parts = absolute.slice(root.length).split(path.sep);
    let resolved = root;
    for (const [index, part] of parts.entries()) {
        if (!part || part === ".") continue;
        if (part === "..") {
            resolved = path.dirname(resolved);
            continue;
        }
        let next = path.join(resolved, part);
        let stat;
        try {
            stat = await fsp.lstat(next);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            resolved = next;
            continue;
        }
        if (stat.isSymbolicLink()) {
            onLink?.(next, resolved);
            next = await fsp.realpath(next);
            stat = await fsp.stat(next);
        }
        if (index < parts.length - 1 && !stat.isDirectory()) {
            throw new Error("Mount path traverses a non-directory.");
        }
        resolved = next;
    }
    return resolved;
}

export function containsPath(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

// ── Box-owned mount roots ────────────────────────────────────────────────
// The group folders and the sandbox IPC tree live in the Board data directory
// (CARAPA_DATA_DIR) that this box serves, or, for projects placed on this box,
// in CARAPA_BOX_GROUPS_ROOT. They are mountable without a mount-allowlist
// entry, but only through the keys that carry them, so a project setting
// (repositoryLocation, extra mounts, agent home) cannot point a sandbox at
// another project's group folder:
//   GROUP_DIR, PROJECT_MOUNTS entries  -> inside a groups root (CARAPA_DATA_DIR/groups, CARAPA_BOX_GROUPS_ROOT)
//   IPC_MOUNT                          -> inside the IPC root (IPC_MOUNT, else CARAPA_DATA_DIR/data/ipc)
//   LOCAL_REPO                         -> inside a groups root only when it equals GROUP_DIR
// GROUP_DIR and PROJECT_MOUNTS get single group folders, never the groups root
// itself (that needs an allowlist entry). Roots resolve like allowlist entries. A containerised Box should mount them
// read-only at their host paths so symlinks in them can be seen.

export type MountScope = "groups" | "ipc";

function internalRootCandidates(scope: MountScope): string[] {
    const dataDir = process.env.CARAPA_DATA_DIR;
    const candidates = scope === "groups"
        // CARAPA_BOX_GROUPS_ROOT: group folders of projects placed on this box (@group/...).
        ? [dataDir ? path.join(dataDir, "groups") : undefined, process.env.CARAPA_BOX_GROUPS_ROOT]
        : [process.env.IPC_MOUNT || (dataDir ? path.join(dataDir, "data", "ipc") : undefined)];
    return candidates.filter((candidate): candidate is string =>
        !!candidate && path.isAbsolute(candidate) && !UNSAFE_MOUNT_CHARS.test(candidate));
}

async function resolvedInternalRoots(scopes: readonly MountScope[]): Promise<string[]> {
    const roots: string[] = [];
    for (const scope of scopes) {
        for (const candidate of internalRootCandidates(scope)) {
            try {
                roots.push(await resolveMountPath(candidate));
            } catch { /* An unresolved root grants no access. */ }
        }
    }
    return roots;
}

/** The refusal text for a mount outside the allowlist, naming the Box-owned roots the key could use. */
function notAllowedText(subject: string, scopes: readonly MountScope[]): string {
    const roots = scopes.flatMap(internalRootCandidates);
    const inside = roots.length > 0 ? ` or inside ${roots.join(", ")}` : "";
    return `${subject} is not in the mount allowlist${inside}. Add the parent directory to ${MOUNT_ALLOWLIST_PATH}.`;
}

/** The Box-owned roots a mount key may use besides the allowlist. */
export function mountKeyScopes(key: string, value: string | undefined, groupDir: string | undefined): MountScope[] {
    if (key === "GROUP_DIR" || key.startsWith("PROJECT_MOUNT_")) return ["groups"];
    if (key === "IPC_MOUNT") return ["ipc"];
    if (key === "LOCAL_REPO" && value && groupDir && path.resolve(value) === path.resolve(groupDir)) return ["groups"];
    return [];
}

/** Allowlist bases plus every Box-owned root: where symlinks and by-path binds are refused. */
async function resolvedProtectedBases(): Promise<string[]> {
    return [...await resolvedAllowlistBases(), ...await resolvedInternalRoots(["groups", "ipc"])];
}

/**
 * True when value resolves to a Box-owned groups root itself (every group
 * folder at once) and no allowlist entry grants it. The Box-owned grant covers
 * single group folders; mounting the whole root stays an explicit allowlist choice.
 */
async function isWholeGroupsRoot(value: string): Promise<boolean> {
    try {
        const resolved = await resolveMountPath(value);
        return (await resolvedInternalRoots(["groups"])).includes(resolved) && !(await isMountPathAllowed(value));
    } catch {
        return false;
    }
}

export async function isMountPathAllowed(hostPath: string, scopes: readonly MountScope[] = []): Promise<boolean> {
    let resolved: string;
    // Provider credentials must never be exposed by mounting either their
    // directory or an ancestor. Resolve existing symlinks before comparison.
    const credentialRoot = process.env.PROVIDER_ACCOUNTS_HOST_DIR || process.env.PROVIDER_ACCOUNTS_DIR;
    try {
        resolved = await resolveMountPath(hostPath);
        if (credentialRoot) {
            const secret = await resolveMountPath(credentialRoot);
            if (containsPath(secret, resolved) || containsPath(resolved, secret)) return false;
        }
    } catch {
        return false;
    }
    const bases = [...await resolvedAllowlistBases(), ...await resolvedInternalRoots(scopes)];
    return bases.some((base) => containsPath(base, resolved));
}

// Characters that would add keys to a docker --mount CSV value.
export const UNSAFE_MOUNT_CHARS = /[,"\x00-\x1f\x7f]/;
export const MOUNT_PATH_ENV_KEYS = ["LOCAL_REPO", "GROUP_DIR", "IPC_MOUNT", "AGENT_HOME", "EXTRA_MOUNT_1", "EXTRA_MOUNT_2"];

// Extra mounts appear at /workspace/<name>. The name must be a plain folder
// name that cannot replace the IPC or group mounts, the primary workspace, or
// the other extra mount.
const RESERVED_WORKSPACE_NAMES = ["ipc", "group", "projects"];

function validateExtraMountNames(env: Record<string, string>): string | null {
    const names = new Set<string>();
    for (const slot of [1, 2]) {
        const name = env[`EXTRA_MOUNT_${slot}_NAME`];
        if (!name) continue;
        const reserved = RESERVED_WORKSPACE_NAMES.includes(name)
            || (env.WORKSPACE_PATH && path.posix.normalize(env.WORKSPACE_PATH) === `/workspace/${name}`)
            || names.has(name);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === ".." || reserved) {
            return `[SECURITY] Extra mount name blocked: EXTRA_MOUNT_${slot}_NAME="${name}" is invalid or conflicts with another /workspace mount.`;
        }
        names.add(name);
    }
    return null;
}

// ── Project mounts ───────────────────────────────────────────────────────────
// PROJECT_MOUNTS is a JSON array of { name, path }: read-only folders at
// /workspace/projects/<name>, of variable length. CarapaBox consumes it; it is
// never set in the container's environment.

export const PROJECT_MOUNTS_KEY = "PROJECT_MOUNTS";
export const PROJECT_MOUNTS_ROOT = "/workspace/projects";
export const MAX_PROJECT_MOUNTS = 200;

export interface ProjectMount {
    name: string;
    path: string;
}

/**
 * True for a path that does not exist as a directory target (missing, dangling
 * link, parent is a file) and whose nearest existing ancestor is allowed. Such
 * an entry is skipped at start, never mounted, so it is not a refusal.
 */
async function isMissingInsideAllowlist(hostPath: string, scopes: readonly MountScope[]): Promise<boolean> {
    // A lexical walk cannot follow a link before "..": leave those to isMountPathAllowed.
    if (hostPath.split(path.sep).includes("..")) return false;
    let ancestor = path.resolve(hostPath);
    for (let first = true; ; first = false) {
        try {
            await fsp.stat(ancestor);
            return !first && await isMountPathAllowed(ancestor, scopes);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTDIR") return false;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
    }
}

/**
 * First symlink component of value whose containing directory is at or inside a
 * resolved allowlist base or Box-owned root, or null. Links in a prefix outside
 * every base (a linked data dir, an alias allowlist entry) do not count. A
 * dangling link is still reported.
 */
export async function findLinkInsideAllowlist(value: string): Promise<string | null> {
    const bases = await resolvedProtectedBases();
    let found: string | null = null;
    try {
        await resolveMountPath(value, (link, container) => {
            if (found === null && bases.some((base) => containsPath(base, container))) found = link;
        });
    } catch { /* The walk stops at an unresolvable component; a link seen before it is kept. */ }
    return found;
}

/**
 * The linked leaf of a GROUP_DIR value, or null. Only the last component is
 * examined: it is the one entry a sandbox can write (inside its parent's group
 * folder). It counts when it is a symlink whose containing directory is at or
 * inside a resolved allowlist base or Box-owned root. A missing leaf is not linked (the folder is
 * created at start). A value with a ".." segment returns a reason instead, and
 * any other lstat or resolve error counts as linked (fail closed).
 */
export async function findLinkedGroupDirLeaf(value: string): Promise<string | null> {
    if (value.split(path.sep).includes("..")) return `${value} (contains a ".." segment)`;
    // resolve() drops trailing separators and "." segments: lstat("x/") would follow the link.
    const leaf = path.resolve(value);
    try {
        if (!(await fsp.lstat(leaf)).isSymbolicLink()) return null;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : leaf;
    }
    try {
        const container = await resolveMountPath(path.dirname(leaf));
        return (await resolvedProtectedBases()).some((base) => containsPath(base, container)) ? leaf : null;
    } catch {
        return leaf;
    }
}

/** The [SECURITY] refusal for a linked GROUP_DIR value, or null when it is not linked. */
export async function groupDirLinkError(value: string): Promise<string | null> {
    const linked = await findLinkedGroupDirLeaf(value);
    return linked === null ? null
        : `[SECURITY] Mount path blocked: GROUP_DIR "${value}" is a symlink inside the mount allowlist (${linked}). Replace the link with the real directory.`;
}

/** Validate PROJECT_MOUNTS in env. Absent key: no mounts. Never touches the filesystem except through isMountPathAllowed. */
export async function validateProjectMounts(env: Record<string, string>): Promise<{ mounts: ProjectMount[]; error: string | null }> {
    const blocked = (reason: string) => ({ mounts: [], error: `[SECURITY] ${PROJECT_MOUNTS_KEY} blocked: ${reason}` });
    const raw = env[PROJECT_MOUNTS_KEY];
    if (raw === undefined) return { mounts: [], error: null };
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return blocked("the value is not valid JSON");
    }
    if (!Array.isArray(parsed)) return blocked("the value is not a JSON array");
    if (parsed.length > MAX_PROJECT_MOUNTS) return blocked(`more than ${MAX_PROJECT_MOUNTS} entries`);
    if (env.WORKSPACE_PATH) {
        const workspace = path.posix.normalize(env.WORKSPACE_PATH);
        if (workspace === PROJECT_MOUNTS_ROOT || workspace.startsWith(`${PROJECT_MOUNTS_ROOT}/`)) {
            return blocked(`WORKSPACE_PATH "${env.WORKSPACE_PATH}" is ${PROJECT_MOUNTS_ROOT} or below it`);
        }
    }
    const names = new Set<string>();
    const mounts: ProjectMount[] = [];
    for (const [index, entry] of parsed.entries()) {
        const { name, path: hostPath } = (typeof entry === "object" && entry !== null ? entry : {}) as { name?: unknown; path?: unknown };
        if (typeof name !== "string" || typeof hostPath !== "string") {
            return blocked(`entry ${index} is not an object with string name and path`);
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || names.has(name)) {
            return blocked(`entry ${index} name "${name}" is invalid or duplicated`);
        }
        if (UNSAFE_MOUNT_CHARS.test(hostPath)) {
            return blocked(`"${name}" path contains a comma, quote or control character`);
        }
        // A linked entry is skipped later, whatever its target: it must not fail the start.
        const linked = !hostPath.split(path.sep).includes("..") && await findLinkInsideAllowlist(hostPath) !== null;
        const scopes = mountKeyScopes(`PROJECT_MOUNT_${name}`, hostPath, undefined);
        if (!linked && !(await isMountPathAllowed(hostPath, scopes)) && !(await isMissingInsideAllowlist(hostPath, scopes))) {
            return blocked(notAllowedText(`"${name}" path "${hostPath}"`, scopes));
        }
        if (await isWholeGroupsRoot(hostPath)) {
            return blocked(`"${name}" path "${hostPath}" is the groups directory itself, not a group folder`);
        }
        names.add(name);
        mounts.push({ name, path: hostPath });
    }
    return { mounts, error: null };
}

export async function validateMountPaths(env: Record<string, string>): Promise<string | null> {
    for (const key of MOUNT_PATH_ENV_KEYS) {
        const value = env[key];
        if (value && UNSAFE_MOUNT_CHARS.test(value)) {
            return `[SECURITY] Mount path blocked: ${key} contains a comma, quote or control character`;
        }
        const scopes = mountKeyScopes(key, value, env.GROUP_DIR);
        if (value && !(await isMountPathAllowed(value, scopes))) {
            return `[SECURITY] Mount path blocked: ${notAllowedText(`${key}="${value}"`, scopes)}`;
        }
        if (value && key === "GROUP_DIR") {
            if (await isWholeGroupsRoot(value)) {
                return `[SECURITY] Mount path blocked: GROUP_DIR="${value}" is the groups directory itself, not a group folder.`;
            }
            const linked = await groupDirLinkError(value);
            if (linked) return linked;
        }
    }

    return validateExtraMountNames(env);
}

// ── Pinned mount sources ─────────────────────────────────────────────────────
// Docker re-resolves symlinks in bind sources on every container start, so a
// validated path can be swapped for a link to "/" after the check. Mounts are
// instead handed to Docker as a volume subpath on a per-base bind volume;
// Docker opens the subpath with RESOLVE_NO_SYMLINKS on each start.

export interface PinnedMount {
    /** Canonical outermost allowlist base containing the path. */
    base: string;
    /** Canonical path relative to base ("." for the base itself, never containing ".."). */
    subpath: string;
    /** Name of the bind volume whose device is base. */
    volume: string;
}

export type DockerRunner = (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;

export function mountVolumeName(base: string): string {
    return `carapa-mount-${createHash("sha256").update(base).digest("hex").slice(0, 16)}`;
}

async function resolvedAllowlistBases(): Promise<string[]> {
    const { allowed } = await loadMountAllowlist();
    const bases: string[] = [];
    for (const entry of allowed) {
        try {
            bases.push(await resolveMountPath(entry));
        } catch { /* An unresolved allowlist entry grants no access. */ }
    }
    return bases;
}

/** True when the canonical path lies inside any allowlist base or Box-owned root. Unresolvable paths fail closed (true). */
export async function isInsideAllowlistBase(value: string): Promise<boolean> {
    let resolved: string;
    try {
        resolved = await resolveMountPath(value);
    } catch {
        return true;
    }
    return (await resolvedProtectedBases()).some((base) => containsPath(base, resolved));
}

/**
 * Validate a mount source with isMountPathAllowed and describe it as (base volume, subpath). Throws on any failure.
 * scopes adds the Box-owned roots the mount key may use (see mountKeyScopes).
 */
export async function pinMountSource(value: string, options: { refuseLinksInsideBase?: boolean; scopes?: readonly MountScope[] } = {}): Promise<PinnedMount> {
    const scopes = options.scopes ?? [];
    if (!value || UNSAFE_MOUNT_CHARS.test(value)) {
        throw new Error(`[SECURITY] Mount path blocked: "${value}" is empty or contains a comma, quote or control character`);
    }
    if (options.refuseLinksInsideBase) {
        const link = await findLinkInsideAllowlist(value);
        if (link !== null) {
            throw new Error(`[SECURITY] Mount path blocked: "${value}" is reached through the symlink "${link}" inside an allowlist base`);
        }
    }
    if (!(await isMountPathAllowed(value, scopes))) {
        throw new Error(`[SECURITY] Mount path blocked: ${notAllowedText(`"${value}"`, scopes)}`);
    }
    const resolved = await resolveMountPath(value);
    const containing = [...await resolvedAllowlistBases(), ...await resolvedInternalRoots(scopes)]
        .filter((base) => containsPath(base, resolved));
    if (containing.length === 0) {
        throw new Error(`[SECURITY] Mount path blocked: "${value}" is not inside any allowlist base`);
    }
    const base = containing.reduce((outer, candidate) => (candidate.length < outer.length ? candidate : outer));
    if (UNSAFE_MOUNT_CHARS.test(base)) {
        throw new Error(`[SECURITY] Mount base blocked: "${base}" contains a comma, quote or control character`);
    }
    const subpath = path.relative(base, resolved) || ".";
    if (path.isAbsolute(subpath) || subpath.split(path.sep).includes("..")) {
        throw new Error(`[SECURITY] Mount path blocked: "${value}" escapes its allowlist base`);
    }
    return { base, subpath, volume: mountVolumeName(base) };
}

/** Create (or verify) the bind volume for base. An existing volume with another device is refused. */
export async function ensureBaseVolume(base: string, name: string, docker: DockerRunner): Promise<void> {
    const created = await docker([
        "volume", "create", "--driver", "local",
        "-o", "type=none", "-o", "o=bind", "-o", `device=${base}`, name,
    ]);
    // `volume create` on an existing name succeeds without comparing options,
    // so the volume is always inspected.
    const inspected = await docker(["volume", "inspect", name]);
    if (inspected.status !== 0) {
        throw new Error(`[SECURITY] Cannot create mount volume ${name}: ${(created.stderr || inspected.stderr).trim() || "docker volume inspect failed"}`);
    }
    let options: Record<string, string> | undefined;
    let driver: string | undefined;
    try {
        const parsed = JSON.parse(inspected.stdout);
        options = parsed[0]?.Options;
        driver = parsed[0]?.Driver;
    } catch { /* handled below */ }
    const bindOptions = (options?.o ?? "").split(",");
    if (driver !== "local" || options?.type !== "none" || !bindOptions.includes("bind") || options?.device !== base) {
        throw new Error(`[SECURITY] Mount volume ${name} exists with a different device (expected ${base}, found ${options?.device ?? "none"}); refusing to use it.`);
    }
}

export interface MountPin {
    key: string;
    /** The validated path string the pin was made from. */
    value: string;
    base: string;
    subpath: string;
}

/** Re-resolve every pinned source right before `up`; refuse if base or subpath moved. */
export async function verifyPinnedMounts(pins: MountPin[]): Promise<void> {
    const groupDir = pins.find((pin) => pin.key === "GROUP_DIR")?.value;
    for (const pin of pins) {
        let current: PinnedMount;
        try {
            const linked = pin.key === "GROUP_DIR" ? await groupDirLinkError(pin.value) : null;
            if (linked) throw new Error(linked);
            current = await pinMountSource(pin.value, {
                refuseLinksInsideBase: pin.key.startsWith("PROJECT_MOUNT_"),
                scopes: mountKeyScopes(pin.key, pin.value, groupDir),
            });
        } catch (error) {
            throw new Error(`[SECURITY] Mount ${pin.key} changed after validation: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (current.base !== pin.base || current.subpath !== pin.subpath) {
            throw new Error(`[SECURITY] Mount ${pin.key} changed after validation (${pin.base}:${pin.subpath} -> ${current.base}:${current.subpath}); refusing to start.`);
        }
    }
}
