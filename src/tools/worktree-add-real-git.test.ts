import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as compose from "../compose/client.js";
import * as utils from "../utils.js";
import { registerTools } from "./register.js";

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }>;
const handlers = new Map<string, Handler>();
const tmpDirs: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];

beforeAll(() => {
    process.env.ENABLE_SANDBOX_GIT = "1";
    const fakeServer = {
        tool: (name: string, _d: string, _s: unknown, cb: Handler) => {
            handlers.set(name, cb);
        },
    };
    registerTools(fakeServer as unknown as Parameters<typeof registerTools>[0], false);
});

afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Temp repo with one commit on main plus a branch `feat` carrying its own commit. */
function makeRepo() {
    const root = mkdtempSync(path.join(tmpdir(), "worktree-add-real-git-"));
    tmpDirs.push(root);
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const env = {
        ...process.env,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" }).toString();
    execFileSync("mkdir", ["-p", repo, home]);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("branch", "feat");
    git("checkout", "-q", "feat");
    writeFileSync(path.join(repo, "feat.txt"), "feature work\n");
    git("add", "feat.txt");
    git("commit", "-q", "-m", "feat commit");
    git("checkout", "-q", "main");
    return { repo, env, git };
}

/** Routes the handler's agent-container (and optional preview-nginx) commands into temp dirs. */
function routeIntoRepo(
    repo: string,
    env: NodeJS.ProcessEnv,
    opts?: { stackDir?: string; nginxWtDir?: string; onEvent?: (event: string) => void },
) {
    const commands: string[] = [];
    spies.push(
        spyOn(compose, "execInService").mockImplementation((async (
            _s: string,
            _svc: string,
            cmd: string,
            _proj?: string,
            _onLog?: (msg: string) => void,
            _signal?: AbortSignal,
            hookEnv?: Record<string, string>,
        ) => {
            commands.push(cmd);
            if (cmd.includes(".preview-url") && cmd.includes("printf")) opts?.onEvent?.("write-preview-url");
            else if (cmd.includes(".agent/worktree-setup.sh")) opts?.onEvent?.("setup-hook");
            else if (cmd.includes(".agent/worktree-teardown.sh")) opts?.onEvent?.("teardown-hook");
            else if (cmd.includes("worktree remove ")) opts?.onEvent?.("worktree-remove");
            else if (cmd.includes("branch -D ")) opts?.onEvent?.("branch-delete");
            const r = spawnSync("bash", ["-c", cmd], { cwd: repo, env: { ...env, ...hookEnv } });
            return { code: r.status ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
        }) as unknown as typeof compose.execInService),
    );
    if (opts?.nginxWtDir) {
        const wtDir = opts.nginxWtDir;
        spies.push(
            spyOn(compose, "execCompose").mockImplementation((async (_s: string, args: string[]) => {
                if (args[0] === "kill") return { code: 0, stdout: "", stderr: "" };
                const cIdx = args.indexOf("-c");
                if (args[0] === "exec" && args.includes("nginx") && cIdx !== -1 && args[cIdx + 1]) {
                    const snippet = args[cIdx + 1];
                    if (snippet.includes("rm -f /etc/nginx/conf.d/wt/")) opts.onEvent?.("preview-remove");
                    else if (snippet.includes("PREVIEW_PORT=")) opts.onEvent?.("preview-add");
                    const rewritten = snippet.split("/etc/nginx/conf.d/wt").join(wtDir);
                    const r = spawnSync("sh", ["-c", rewritten], { env, encoding: "utf8" });
                    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
                }
                return { code: 1, stdout: "", stderr: "" };
            }) as unknown as typeof compose.execCompose),
        );
    }
    spies.push(
        spyOn(utils, "resolveStackAndProject").mockResolvedValue({
            stackPath: opts?.stackDir ?? "/nonexistent-stack",
            projectName: "p",
        } as never),
    );
    return commands;
}

function makeStack(root: string, opts: { strict?: boolean; preview?: boolean } = {}) {
    const stackDir = path.join(root, `stack-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(stackDir, { recursive: true });
    if (opts.strict) writeFileSync(path.join(stackDir, ".env"), "WORKTREE_HOOKS_STRICT=1\n");
    let nginxWtDir: string | undefined;
    if (opts.preview) {
        nginxWtDir = path.join(stackDir, "nginx-wt");
        mkdirSync(nginxWtDir, { recursive: true });
        writeFileSync(path.join(stackDir, "nginx-wt.conf.tmpl"), "server { listen __PORT__; # __BRANCH__\n}\n");
    }
    return { stackDir, nginxWtDir };
}

function commitHook(repo: string, git: (...args: string[]) => string, name: string, script: string) {
    mkdirSync(path.join(repo, ".agent"), { recursive: true });
    writeFileSync(path.join(repo, ".agent", name), script);
    git("add", `.agent/${name}`);
    git("commit", "-q", "-m", `add ${name}`);
}

const addArgs = (branch: string) => ({ name: "s", action: "add", branch, localRepo: "/repo" });

describe("sandbox_worktree add against a real git repository", () => {
    it("checks out an existing branch that has no worktree, keeping its commits", async () => {
        const { repo, env } = makeRepo();
        const commands = routeIntoRepo(repo, env);
        const result = await handlers.get("sandbox_worktree")!(addArgs("feat"), {});
        expect(result.isError).toBeFalsy();
        expect(readFileSync(path.join(repo, ".worktrees/feat/feat.txt"), "utf8")).toBe("feature work\n");
        expect(commands.some((c) => c.includes("rm -rf"))).toBe(false);
    });

    it("creates a new branch from the base when the branch is missing", async () => {
        const { repo, env, git } = makeRepo();
        routeIntoRepo(repo, env);
        const result = await handlers.get("sandbox_worktree")!(addArgs("fresh"), {});
        expect(result.isError).toBeFalsy();
        expect(git("rev-parse", "fresh").trim()).toBe(git("rev-parse", "main").trim());
    });

    it("ignores .worktrees via info/exclude and leaves the tracked .gitignore and checkout clean", async () => {
        const { repo, env, git } = makeRepo();
        writeFileSync(path.join(repo, ".gitignore"), "node_modules"); // no trailing newline
        git("add", ".gitignore");
        git("commit", "-q", "-m", "gitignore");
        routeIntoRepo(repo, env);
        for (const branch of ["one", "two"]) {
            const result = await handlers.get("sandbox_worktree")!(addArgs(branch), {});
            expect(result.isError).toBeFalsy();
        }
        expect(readFileSync(path.join(repo, ".gitignore"), "utf8")).toBe("node_modules");
        expect(git("status", "--porcelain")).toBe("");
        expect(readFileSync(path.join(repo, ".git/info/exclude"), "utf8").split("\n").filter((l) => l === ".worktrees/")).toHaveLength(1);
    });

    it("reports git's own error when the branch is already checked out in another worktree", async () => {
        const { repo, env, git } = makeRepo();
        git("worktree", "add", path.join(path.dirname(repo), "other"), "feat");
        const commands = routeIntoRepo(repo, env);
        const result = await handlers.get("sandbox_worktree")!(addArgs("feat"), {});
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("already used by worktree");
        expect(commands.some((c) => c.includes("rm -rf") || c.includes("--force"))).toBe(false);
    });
});

describe("sandbox_worktree remove against a real git repository", () => {
    it("succeeds and leaves no admin dir when the worktree directory is already gone", async () => {
        const { repo, env } = makeRepo();
        routeIntoRepo(repo, env);
        const stackDir = path.join(path.dirname(repo), "stack");
        mkdirSync(stackDir);
        writeFileSync(path.join(stackDir, ".env"), "WORKTREE_HOOKS_STRICT=1\n");
        spies.push(spyOn(utils, "resolveStackAndProject").mockResolvedValue({ stackPath: stackDir, projectName: "p" } as never));
        const added = await handlers.get("sandbox_worktree")!(addArgs("feat"), {});
        expect(added.isError).toBeFalsy();
        rmSync(path.join(repo, ".worktrees/feat"), { recursive: true, force: true });
        expect(existsSync(path.join(repo, ".git/worktrees/feat"))).toBe(true);

        const removed = await handlers.get("sandbox_worktree")!({ name: "s", action: "remove", branch: "feat", localRepo: "/repo" }, {});
        expect(removed.isError).toBeFalsy();
        expect(existsSync(path.join(repo, ".git/worktrees/feat"))).toBe(false);
    });
});

describe("sandbox_worktree preview before setup and strict add cleanup", () => {
    it("syncs preview and writes .preview-url + WT_PREVIEW_URL before setup on add (new and existing) and reset, and omits both without a template", async () => {
        const { repo, env, git } = makeRepo();
        const root = path.dirname(repo);
        const { stackDir, nginxWtDir } = makeStack(root, { strict: true, preview: true });
        const recordFile = path.join(root, "hook-observed.log");

        commitHook(repo, git, "worktree-setup.sh", [
            "set -e",
            "file_url=$(sed -n '1p' .preview-url)",
            `printf '%s|%s|%s\\n' "$WT_ACTION" "$file_url" "$WT_PREVIEW_URL" >> ${JSON.stringify(recordFile)}`,
        ].join("\n") + "\n");

        const events: string[] = [];
        routeIntoRepo(repo, env, { stackDir, nginxWtDir, onEvent: (e) => events.push(e) });

        // 1. New worktree add
        const added = await handlers.get("sandbox_worktree")!(addArgs("fresh"), {});
        expect(added.isError).toBeFalsy();
        expect(added.content[0].text).toContain("worktree_path=/repo/.worktrees/fresh");
        expect(added.content[0].text).toContain("preview_port=8081");
        expect(events).toEqual(["preview-add", "write-preview-url", "setup-hook"]);

        // 2. Existing registered worktree add
        events.length = 0;
        const reused = await handlers.get("sandbox_worktree")!(addArgs("fresh"), {});
        expect(reused.isError).toBeFalsy();
        expect(reused.content[0].text).toContain("preview_port=8081");
        expect(events).toEqual(["preview-add", "write-preview-url", "setup-hook"]);

        // 3. Reset
        events.length = 0;
        const reset = await handlers.get("sandbox_worktree")!({ name: "s", action: "reset", branch: "fresh", base: "main", localRepo: "/repo" }, {});
        expect(reset.isError).toBeFalsy();
        expect(reset.content[0].text).toContain("preview_port=8081");
        expect(events).toEqual(["teardown-hook", "preview-add", "write-preview-url", "setup-hook"]);

        expect(readFileSync(recordFile, "utf8").trim().split("\n")).toEqual([
            "add|http://nginx:8081/|http://nginx:8081/",
            "reuse|http://nginx:8081/|http://nginx:8081/",
            "reset|http://nginx:8081/|http://nginx:8081/",
        ]);

        // 4. Stack without nginx-wt.conf.tmpl: no .preview-url and no WT_PREVIEW_URL
        const plainStack = makeStack(root, { strict: true, preview: false });
        const plainRecord = path.join(root, "plain-observed.log");
        commitHook(repo, git, "worktree-setup.sh", [
            "set -e",
            `has_file=0; [ -e .preview-url ] && has_file=1`,
            `has_var=0; [ -n "\${WT_PREVIEW_URL+x}" ] && has_var=1`,
            `printf '%s|%s\\n' "$has_file" "$has_var" > ${JSON.stringify(plainRecord)}`,
        ].join("\n") + "\n");
        spies.push(spyOn(utils, "resolveStackAndProject").mockResolvedValue({ stackPath: plainStack.stackDir, projectName: "p" } as never));

        const plainAdded = await handlers.get("sandbox_worktree")!(addArgs("no-preview"), {});
        expect(plainAdded.isError).toBeFalsy();
        expect(plainAdded.content[0].text).not.toContain("preview_port=");
        expect(readFileSync(plainRecord, "utf8").trim()).toBe("0|0");
    });

    it("cleans up teardown -> preview -> worktree -> new branch on strict add failure and allows retry after base fix", async () => {
        const { repo, env, git } = makeRepo();
        const root = path.dirname(repo);
        const { stackDir, nginxWtDir } = makeStack(root, { strict: true, preview: true });
        const teardownLog = path.join(root, "teardown.log");

        commitHook(repo, git, "worktree-setup.sh", "echo 'broken setup' >&2\nexit 2\n");
        commitHook(repo, git, "worktree-teardown.sh", `printf '%s\\n' "$WT_ACTION" >> ${JSON.stringify(teardownLog)}\nexit 9\n`);

        const events: string[] = [];
        routeIntoRepo(repo, env, { stackDir, nginxWtDir, onEvent: (e) => events.push(e) });

        const failed = await handlers.get("sandbox_worktree")!(addArgs("broken"), {});
        expect(failed.isError).toBe(true);
        const text = failed.content[0].text;
        expect(text).toContain(".worktrees/broken/.agent/worktree-setup.sh FAILED (exit 2)");
        const cleanupLines = text.split("\n").filter((l) => l.startsWith("Cleanup after failed setup:"));
        expect(cleanupLines).toHaveLength(1);
        expect(cleanupLines[0]).toContain("preview conf");
        expect(cleanupLines[0]).toContain("worktree .worktrees/broken");
        expect(cleanupLines[0]).toContain("branch broken");

        // Exact cleanup order: teardown (best-effort despite exit 9) -> preview remove -> worktree remove -> branch delete
        expect(events).toEqual([
            "preview-add",
            "write-preview-url",
            "setup-hook",
            "teardown-hook",
            "preview-remove",
            "worktree-remove",
            "branch-delete",
        ]);
        expect(readFileSync(teardownLog, "utf8").trim()).toBe("remove");

        // No leftovers remain
        expect(existsSync(path.join(repo, ".worktrees/broken"))).toBe(false);
        expect(git("worktree", "list", "--porcelain")).not.toContain(".worktrees/broken");
        expect(spawnSync("git", ["show-ref", "--verify", "--quiet", "refs/heads/broken"], { cwd: repo, env }).status).not.toBe(0);
        expect(existsSync(path.join(nginxWtDir!, "p@broken.conf"))).toBe(false);

        // Fix hook on base branch and retry same branch name: creates cleanly from updated base
        const retryLog = path.join(root, "retry.log");
        commitHook(repo, git, "worktree-setup.sh", [
            "set -e",
            `printf '%s|%s\\n' "$(cat .preview-url)" "$WT_PREVIEW_URL" > ${JSON.stringify(retryLog)}`,
        ].join("\n") + "\n");

        const retried = await handlers.get("sandbox_worktree")!(addArgs("broken"), {});
        expect(retried.isError).toBeFalsy();
        expect(retried.content[0].text).toContain("preview_port=8081");
        expect(git("rev-parse", "broken").trim()).toBe(git("rev-parse", "main").trim());
        expect(readFileSync(retryLog, "utf8").trim()).toBe("http://nginx:8081/|http://nginx:8081/");
    });

    it("removes the worktree and preview conf but keeps a pre-existing branch and its commits on strict add failure", async () => {
        const { repo, env, git } = makeRepo();
        const root = path.dirname(repo);
        const { stackDir, nginxWtDir } = makeStack(root, { strict: true, preview: true });

        git("checkout", "-q", "feat");
        commitHook(repo, git, "worktree-setup.sh", "echo 'feat setup failed' >&2\nexit 4\n");
        const featSha = git("rev-parse", "feat").trim();
        git("checkout", "-q", "main");

        routeIntoRepo(repo, env, { stackDir, nginxWtDir });

        const failed = await handlers.get("sandbox_worktree")!(addArgs("feat"), {});
        expect(failed.isError).toBe(true);
        expect(failed.content[0].text).toContain(".worktrees/feat/.agent/worktree-setup.sh FAILED (exit 4)");
        expect(failed.content[0].text).toContain("kept existing branch feat");
        expect(existsSync(path.join(repo, ".worktrees/feat"))).toBe(false);
        expect(git("worktree", "list", "--porcelain")).not.toContain(".worktrees/feat");
        expect(existsSync(path.join(nginxWtDir!, "p@feat.conf"))).toBe(false);
        expect(git("rev-parse", "feat").trim()).toBe(featSha);
    });

    it("keeps existing registered worktrees, reset targets, and non-strict worktrees intact on failing hooks while still providing preview before setup", async () => {
        const { repo, env, git } = makeRepo();
        const root = path.dirname(repo);
        const { stackDir, nginxWtDir } = makeStack(root, { strict: true, preview: true });
        const observed = path.join(root, "observed-fail.log");

        // Create a valid registered worktree first
        routeIntoRepo(repo, env, { stackDir, nginxWtDir });
        const initial = await handlers.get("sandbox_worktree")!(addArgs("keepme"), {});
        expect(initial.isError).toBeFalsy();
        const wtDir = path.join(repo, ".worktrees/keepme");
        writeFileSync(path.join(wtDir, "wip.txt"), "unsaved work\n");
        rmSync(path.join(wtDir, ".preview-url"));
        mkdirSync(path.join(wtDir, ".agent"), { recursive: true });
        writeFileSync(path.join(wtDir, ".agent/worktree-setup.sh"), [
            `printf 'reuse|%s|%s\\n' "$(cat .preview-url 2>/dev/null || echo MISSING)" "$WT_PREVIEW_URL" >> ${JSON.stringify(observed)}`,
            "exit 5",
        ].join("\n") + "\n");

        // Existing registered worktree + failing strict hook -> preview provided before hook, nothing removed
        const reuseFail = await handlers.get("sandbox_worktree")!(addArgs("keepme"), {});
        expect(reuseFail.isError).toBe(true);
        expect(existsSync(wtDir)).toBe(true);
        expect(readFileSync(path.join(wtDir, "wip.txt"), "utf8")).toBe("unsaved work\n");
        expect(git("worktree", "list", "--porcelain")).toContain(".worktrees/keepme");
        expect(existsSync(path.join(nginxWtDir!, "p@keepme.conf"))).toBe(true);

        // Reset + failing strict hook -> preview provided before hook, worktree & branch stay
        commitHook(repo, git, "worktree-setup.sh", [
            `printf '%s|%s|%s\\n' "$WT_ACTION" "$(cat .preview-url 2>/dev/null || echo MISSING)" "$WT_PREVIEW_URL" >> ${JSON.stringify(observed)}`,
            "exit 6",
        ].join("\n") + "\n");
        const resetFail = await handlers.get("sandbox_worktree")!({ name: "s", action: "reset", branch: "keepme", base: "main", localRepo: "/repo" }, {});
        expect(resetFail.isError).toBe(true);
        expect(existsSync(wtDir)).toBe(true);
        expect(git("worktree", "list", "--porcelain")).toContain(".worktrees/keepme");
        expect(existsSync(path.join(nginxWtDir!, "p@keepme.conf"))).toBe(true);

        // Non-strict stack + failing setup hook on new branch -> preview provided before hook, add succeeds
        const nonStrict = makeStack(root, { strict: false, preview: true });
        spies.push(spyOn(utils, "resolveStackAndProject").mockResolvedValue({ stackPath: nonStrict.stackDir, projectName: "p" } as never));
        const nonStrictOk = await handlers.get("sandbox_worktree")!(addArgs("nonstrict"), {});
        expect(nonStrictOk.isError).toBeFalsy();
        expect(nonStrictOk.content[0].text).toContain("preview_port=8082");
        expect(existsSync(path.join(repo, ".worktrees/nonstrict"))).toBe(true);
        expect(git("worktree", "list", "--porcelain")).toContain(".worktrees/nonstrict");

        expect(readFileSync(observed, "utf8").trim().split("\n")).toEqual([
            "reuse|http://nginx:8081/|http://nginx:8081/",
            "reset|http://nginx:8081/|http://nginx:8081/",
            "add|http://nginx:8082/|http://nginx:8082/",
        ]);
    });
});
