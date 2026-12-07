import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as compose from "../compose/client.js";
import * as utils from "../utils.js";
import { registerTools } from "./register.js";

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }>;
const handlers = new Map<string, Handler>();
const spies: Array<{ mockRestore(): void }> = [];
let suiteRoot = "";

beforeAll(() => {
    process.env.ENABLE_SANDBOX_GIT = "1";
    suiteRoot = mkdtempSync(path.join(tmpdir(), "branch-merge-hook-check-"));
    const fakeServer = {
        tool: (name: string, _d: string, _s: unknown, cb: Handler) => {
            handlers.set(name, cb);
        },
    };
    registerTools(fakeServer as unknown as Parameters<typeof registerTools>[0], false);
});

afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
});

afterAll(() => {
    if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
});

function makeCase(label: string) {
    const root = path.join(suiteRoot, `${label}-${Math.random().toString(36).slice(2, 8)}`);
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    mkdirSync(repo, { recursive: true });
    mkdirSync(home, { recursive: true });
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" }).toString();
    git("init", "-q", "-b", "develop");
    writeFileSync(path.join(repo, ".git/info/exclude"), ".worktrees/\n");
    writeFileSync(path.join(repo, ".gitignore"), ".preview-url\n.env\nvendor/\nunrelated-*\n");
    writeFileSync(path.join(repo, ".env"), "APP_MODE=test\n");
    mkdirSync(path.join(repo, "apps/web/config/environments"), { recursive: true });
    writeFileSync(path.join(repo, "apps/web/config/environments/.env"), "DEEP_ENV=1\n");
    mkdirSync(path.join(repo, "vendor/custom"), { recursive: true });
    writeFileSync(path.join(repo, "vendor/custom/local.php"), "<?php return [];\n");
    git("add", ".gitignore");
    git("commit", "-q", "-m", "init");
    return { root, repo, env, git };
}

function makeStack(
    root: string,
    opts: { strict?: boolean; preview?: boolean; extraEnv?: string[] } = {},
) {
    const stackDir = path.join(root, `stack-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(stackDir, { recursive: true });
    const lines: string[] = [];
    if (opts.strict) lines.push("WORKTREE_HOOKS_STRICT=1");
    if (opts.extraEnv) lines.push(...opts.extraEnv);
    if (lines.length > 0) writeFileSync(path.join(stackDir, ".env"), `${lines.join("\n")}\n`);
    let nginxWtDir: string | undefined;
    if (opts.preview) {
        nginxWtDir = path.join(stackDir, "nginx-wt");
        mkdirSync(nginxWtDir, { recursive: true });
        writeFileSync(path.join(stackDir, "nginx-wt.conf.tmpl"), "server { listen __PORT__; # __BRANCH__\n}\n");
    }
    return { stackDir, nginxWtDir };
}

function runAsyncShell(shell: "bash" | "sh", cmd: string, opts: { cwd?: string; env: NodeJS.ProcessEnv }) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(shell, ["-c", cmd], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

function routeIntoRepo(
    repo: string,
    env: NodeJS.ProcessEnv,
    opts: { stackDir: string; nginxWtDir?: string },
) {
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
            return runAsyncShell("bash", cmd, { cwd: repo, env: { ...env, ...hookEnv } });
        }) as unknown as typeof compose.execInService),
    );
    if (opts.nginxWtDir) {
        const wtDir = opts.nginxWtDir;
        spies.push(
            spyOn(compose, "execCompose").mockImplementation((async (_s: string, args: string[]) => {
                if (args[0] === "kill") return { code: 0, stdout: "", stderr: "" };
                const cIdx = args.indexOf("-c");
                if (args[0] === "exec" && args.includes("nginx") && cIdx !== -1 && args[cIdx + 1]) {
                    const rewritten = args[cIdx + 1].split("/etc/nginx/conf.d/wt").join(wtDir);
                    return runAsyncShell("sh", rewritten, { env });
                }
                return { code: 1, stdout: "", stderr: "" };
            }) as unknown as typeof compose.execCompose),
        );
    }
    spies.push(
        spyOn(utils, "resolveStackAndProject").mockResolvedValue({
            stackPath: opts.stackDir,
            projectName: "p",
        } as never),
    );
}

function writeAndCommit(dir: string, env: NodeJS.ProcessEnv, relPath: string, content: string, msg: string) {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    execFileSync("git", ["add", relPath], { cwd: dir, env, stdio: "pipe" });
    execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir, env, stdio: "pipe" });
}

function assertNoHookcheckLeftovers(repo: string, git: (...args: string[]) => string, nginxWtDir?: string) {
    const wtRoot = path.join(repo, ".worktrees");
    if (existsSync(wtRoot)) {
        expect(readdirSync(wtRoot).filter((e) => e.startsWith("hookcheck-"))).toEqual([]);
    }
    const adminRoot = path.join(repo, ".git/worktrees");
    if (existsSync(adminRoot)) {
        expect(readdirSync(adminRoot).filter((e) => e.startsWith("hookcheck-"))).toEqual([]);
    }
    expect(git("worktree", "list", "--porcelain")).not.toContain("hookcheck-");
    expect(git("branch", "--list", "hookcheck-*").trim()).toBe("");
    if (nginxWtDir && existsSync(nginxWtDir)) {
        expect(readdirSync(nginxWtDir).filter((f) => f.includes("hookcheck-"))).toEqual([]);
    }
}

type MergeBody = {
    merged: boolean;
    pushed: boolean;
    output: string;
    hookCheck?: { ran: boolean; ok: boolean };
};

async function runMerge(args: Record<string, unknown>) {
    const result = await handlers.get("sandbox_branch")!({
        name: "s",
        action: "merge",
        base: "develop",
        localRepo: "/repo",
        ...args,
    }, {});
    return { result, body: JSON.parse(result.content[0].text) as MergeBody };
}

describe("sandbox_branch merge pre-merge worktree setup hook check", () => {
    it("refuses a broken .agent/worktree-setup.sh on a fresh scratch worktree, cleans up leftovers, then passes and merges when fixed", async () => {
        const { root, repo, env, git } = makeCase("fail-then-pass");
        const { stackDir, nginxWtDir } = makeStack(root, { strict: true, preview: true, extraEnv: ["PROVISION_TAG=merge-check"] });
        routeIntoRepo(repo, env, { stackDir, nginxWtDir });

        const added = await handlers.get("sandbox_worktree")!({
            name: "s",
            action: "add",
            branch: "task1",
            base: "develop",
            localRepo: "/repo",
            symlinkFiles: [".env", "apps/web/config/environments/.env", "vendor/custom/local.php"],
        }, {});
        expect(added.isError).toBeFalsy();

        const wtDir = path.join(repo, ".worktrees/task1");
        const teardownLog = path.join(root, "teardown.log");
        const linkedLog = path.join(root, "linked.log");
        const setupLog = path.join(root, "setup.log");

        writeAndCommit(wtDir, env, ".agent/worktree-pre-merge.sh", `echo pre >> ${JSON.stringify(linkedLog)}\n`, "add pre-merge hook");
        writeAndCommit(wtDir, env, ".agent/worktree-merge.sh", `echo merge >> ${JSON.stringify(linkedLog)}\n`, "add merge hook");
        writeAndCommit(
            wtDir,
            env,
            ".agent/worktree-teardown.sh",
            `printf '%s|%s|%s|%s\\n' "$WT_ACTION" "$WT_BRANCH" "$WT_SLUG" "$WT_PREVIEW_URL" >> ${JSON.stringify(teardownLog)}\nexit 9\n`,
            "add teardown hook",
        );
        // Output > 2000 chars ending with a marker so tail truncation is exercised.
        writeAndCommit(
            wtDir,
            env,
            ".agent/worktree-setup.sh",
            "head -c 2400 /dev/zero | tr '\\0' 'x'\necho ''\necho 'TAIL_MARKER_FAIL' >&2\nexit 2\n",
            "add broken setup hook",
        );

        const baseBefore = git("rev-parse", "develop").trim();
        const mergeTree = git("merge-tree", "--write-tree", "develop", "task1").trim();
        const expectedScratch = `hookcheck-${mergeTree.slice(0, 7)}`;

        // Plant an owned leftover scratch worktree from an earlier interrupted check.
        const leftoverCommit = git(
            "-c", "user.name=carapa-hookcheck",
            "-c", "user.email=hookcheck@local",
            "-c", "commit.gpgsign=false",
            "commit-tree", mergeTree, "-m", `carapa-hookcheck: ${mergeTree}`,
        ).trim();
        git("worktree", "add", "--detach", `.worktrees/${expectedScratch}`, leftoverCommit);
        expect(existsSync(path.join(repo, ".worktrees", expectedScratch))).toBe(true);

        // 1. Broken setup hook -> refused before any merge or linked hooks, scratch cleaned up.
        const failed = await runMerge({ branch: "task1", worktreePath: ".worktrees/task1" });
        expect(failed.result.isError).toBe(true);
        expect(failed.body.merged).toBe(false);
        expect(failed.body.pushed).toBe(false);
        expect("hookCheck" in failed.body).toBe(false);
        const prefix = "[hook-check] .agent/worktree-setup.sh failed on a fresh worktree of the merge result (exit 2):";
        expect(failed.body.output.startsWith(prefix)).toBe(true);
        expect(failed.body.output.endsWith("TAIL_MARKER_FAIL")).toBe(true);
        expect(failed.body.output.length - prefix.length - 1).toBeLessThanOrEqual(2000);

        expect(git("rev-parse", "develop").trim()).toBe(baseBefore);
        expect(existsSync(wtDir)).toBe(true);
        expect(spawnSync("git", ["show-ref", "--verify", "--quiet", "refs/heads/task1"], { cwd: repo, env }).status).toBe(0);
        expect(existsSync(path.join(nginxWtDir!, "p@task1.conf"))).toBe(true);
        expect(existsSync(linkedLog)).toBe(false);
        expect(readFileSync(teardownLog, "utf8").trim()).toBe(
            `remove|${expectedScratch}|${expectedScratch.replace(/-/g, "_")}|http://nginx:8082/`,
        );
        assertNoHookcheckLeftovers(repo, git, nginxWtDir);

        // 2. Fix setup hook and teardown hook -> passes on fresh scratch worktree and merges.
        writeAndCommit(
            wtDir,
            env,
            ".agent/worktree-teardown.sh",
            `printf '%s|%s\\n' "$WT_ACTION" "$WT_BRANCH" >> ${JSON.stringify(teardownLog)}\n`,
            "fix teardown hook",
        );
        // Add unrelated relative symlinks in the task worktree (ignored by git) to verify
        // symlink discovery retains provisioned main-checkout links (.env) when nonmatching links exist.
        for (let i = 1; i <= 5; i++) {
            symlinkSync(".gitignore", path.join(wtDir, `unrelated-${i}`));
        }
        writeAndCommit(
            wtDir,
            env,
            ".agent/worktree-setup.sh",
            [
                "set -e",
                "file_url=$(sed -n '1p' .preview-url)",
                "env_link=$(readlink .env)",
                "deep_link=$(readlink apps/web/config/environments/.env)",
                "vendor_link=$(readlink vendor/custom/local.php)",
                "test ! -L unrelated-1",
                `printf '%s|%s|%s|%s|%s|%s|%s|%s|%s\\n' "$WT_ACTION" "$WT_BRANCH" "$WT_SLUG" "$WT_PREVIEW_URL" "$file_url" "$env_link" "$deep_link" "$vendor_link" "$PROVISION_TAG" > ${JSON.stringify(setupLog)}`,
            ].join("\n") + "\n",
            "fix setup hook",
        );
        const fixedTree = git("merge-tree", "--write-tree", "develop", "task1").trim();
        const fixedScratch = `hookcheck-${fixedTree.slice(0, 7)}`;

        const passed = await runMerge({ branch: "task1", worktreePath: ".worktrees/task1" });
        expect(passed.result.isError).toBeFalsy();
        expect(passed.body.merged).toBe(true);
        expect(passed.body.hookCheck).toEqual({ ran: true, ok: true });
        expect(readFileSync(setupLog, "utf8").trim()).toBe(
            `add|${fixedScratch}|${fixedScratch.replace(/-/g, "_")}|http://nginx:8082/|http://nginx:8082/|${repo}/.env|${repo}/apps/web/config/environments/.env|${repo}/vendor/custom/local.php|merge-check`,
        );
        expect(readFileSync(linkedLog, "utf8").trim().split("\n")).toEqual(["pre", "merge"]);
        expect(git("rev-parse", "develop").trim()).not.toBe(baseBefore);
        assertNoHookcheckLeftovers(repo, git, nginxWtDir);
    });

    it("triggers for any .agent/worktree-* diff path, and skips when no .agent/worktree-* path changed, non-strict, WORKTREE_HOOK_MERGE_CHECK=0, setup absent, or branch mode", async () => {
        const { root, repo, env, git } = makeCase("conditions");
        const setupLog = path.join(root, "setup-runs.log");

        // Base branch already has a failing setup hook (unless triggered on the passing branch below).
        writeAndCommit(
            repo,
            env,
            ".agent/worktree-setup.sh",
            `printf 'ran:%s\\n' "$WT_BRANCH" >> ${JSON.stringify(setupLog)}\nexit 0\n`,
            "base setup hook",
        );

        const strictStack = makeStack(root, { strict: true });
        routeIntoRepo(repo, env, { stackDir: strictStack.stackDir });

        // Positive case (fails on base commit): changing .agent/worktree-teardown.sh triggers the check.
        git("worktree", "add", "-q", ".worktrees/touch-teardown", "-b", "touch-teardown", "develop");
        writeAndCommit(
            path.join(repo, ".worktrees/touch-teardown"),
            env,
            ".agent/worktree-teardown.sh",
            "exit 0\n",
            "change teardown hook",
        );
        const triggered = await runMerge({ branch: "touch-teardown", worktreePath: ".worktrees/touch-teardown" });
        expect(triggered.result.isError).toBeFalsy();
        expect(triggered.body.merged).toBe(true);
        expect(triggered.body.hookCheck).toEqual({ ran: true, ok: true });
        expect(readFileSync(setupLog, "utf8").trim()).toMatch(/^ran:hookcheck-[0-9a-f]{7}$/);
        assertNoHookcheckLeftovers(repo, git);

        // Replace base setup hook with one that fails + logs if ever run, to prove none of the skip cases invoke it.
        const skipLog = path.join(root, "skip-runs.log");
        writeAndCommit(
            repo,
            env,
            ".agent/worktree-setup.sh",
            `echo 'SHOULD_NOT_RUN' >> ${JSON.stringify(skipLog)}\nexit 99\n`,
            "failing setup hook on base",
        );

        // Skip 1: branch changes no .agent/worktree-* path (only app.txt)
        git("worktree", "add", "-q", ".worktrees/no-hook-change", "-b", "no-hook-change", "develop");
        writeAndCommit(path.join(repo, ".worktrees/no-hook-change"), env, "app.txt", "hello\n", "app change");
        const noHookChange = await runMerge({ branch: "no-hook-change", worktreePath: ".worktrees/no-hook-change" });
        expect(noHookChange.result.isError).toBeFalsy();
        expect(noHookChange.body.merged).toBe(true);
        expect("hookCheck" in noHookChange.body).toBe(false);

        // Skip 2: WORKTREE_HOOK_MERGE_CHECK=0 on strict stack
        const disabledStack = makeStack(root, { strict: true, extraEnv: ["WORKTREE_HOOK_MERGE_CHECK=0"] });
        spies.push(spyOn(utils, "resolveStackAndProject").mockResolvedValue({ stackPath: disabledStack.stackDir, projectName: "p" } as never));
        git("worktree", "add", "-q", ".worktrees/check-disabled", "-b", "check-disabled", "develop");
        writeAndCommit(
            path.join(repo, ".worktrees/check-disabled"),
            env,
            ".agent/worktree-setup.sh",
            `echo 'DISABLED_RUN' >> ${JSON.stringify(skipLog)}\nexit 99\n`,
            "edit setup hook",
        );
        const disabled = await runMerge({ branch: "check-disabled", worktreePath: ".worktrees/check-disabled" });
        expect(disabled.result.isError).toBeFalsy();
        expect(disabled.body.merged).toBe(true);
        expect("hookCheck" in disabled.body).toBe(false);

        // Skip 3: non-strict stack
        const nonStrictStack = makeStack(root, { strict: false });
        spies.push(spyOn(utils, "resolveStackAndProject").mockResolvedValue({ stackPath: nonStrictStack.stackDir, projectName: "p" } as never));
        git("worktree", "add", "-q", ".worktrees/non-strict", "-b", "non-strict", "develop");
        writeAndCommit(
            path.join(repo, ".worktrees/non-strict"),
            env,
            ".agent/worktree-setup.sh",
            `echo 'NON_STRICT_RUN' >> ${JSON.stringify(skipLog)}\nexit 99\n`,
            "edit setup hook non-strict",
        );
        const nonStrict = await runMerge({ branch: "non-strict", worktreePath: ".worktrees/non-strict" });
        expect(nonStrict.result.isError).toBeFalsy();
        expect(nonStrict.body.merged).toBe(true);
        expect("hookCheck" in nonStrict.body).toBe(false);

        // Skip 4: branch mode (no worktreePath) on strict stack
        spies.push(spyOn(utils, "resolveStackAndProject").mockResolvedValue({ stackPath: strictStack.stackDir, projectName: "p" } as never));
        git("checkout", "-q", "-b", "branch-mode", "develop");
        writeAndCommit(repo, env, ".agent/worktree-setup.sh", `echo 'BRANCH_MODE_RUN' >> ${JSON.stringify(skipLog)}\nexit 99\n`, "edit setup hook in branch mode");
        git("checkout", "-q", "develop");
        const branchMode = await runMerge({ branch: "branch-mode" });
        expect(branchMode.result.isError).toBeFalsy();
        expect(branchMode.body.merged).toBe(true);
        expect("hookCheck" in branchMode.body).toBe(false);

        // Skip 5: branch deletes .agent/worktree-setup.sh on strict stack (absent in merge result)
        git("worktree", "add", "-q", ".worktrees/delete-setup", "-b", "delete-setup", "develop");
        const delWt = path.join(repo, ".worktrees/delete-setup");
        execFileSync("git", ["rm", "-q", ".agent/worktree-setup.sh"], { cwd: delWt, env, stdio: "pipe" });
        execFileSync("git", ["commit", "-q", "-m", "remove setup hook"], { cwd: delWt, env, stdio: "pipe" });
        const deleted = await runMerge({ branch: "delete-setup", worktreePath: ".worktrees/delete-setup" });
        expect(deleted.result.isError).toBeFalsy();
        expect(deleted.body.merged).toBe(true);
        expect("hookCheck" in deleted.body).toBe(false);

        expect(existsSync(skipLog)).toBe(false);
        assertNoHookcheckLeftovers(repo, git);
    });

    it("refuses with timed out and removes the scratch worktree even when both setup and teardown hang past WORKTREE_HOOK_MERGE_CHECK_TIMEOUT_SECONDS", async () => {
        const { root, repo, env, git } = makeCase("timeout");
        const { stackDir, nginxWtDir } = makeStack(root, {
            strict: true,
            preview: true,
            extraEnv: ["WORKTREE_HOOK_MERGE_CHECK_TIMEOUT_SECONDS=1"],
        });
        routeIntoRepo(repo, env, { stackDir, nginxWtDir });

        git("worktree", "add", "-q", ".worktrees/slow-hook", "-b", "slow-hook", "develop");
        const wtDir = path.join(repo, ".worktrees/slow-hook");
        writeAndCommit(wtDir, env, ".agent/worktree-teardown.sh", "echo 'hanging teardown'\nsleep 10\n", "add hanging teardown hook");
        writeAndCommit(wtDir, env, ".agent/worktree-setup.sh", "echo 'starting slow setup'\nsleep 10\n", "add slow setup hook");
        const baseBefore = git("rev-parse", "develop").trim();

        const startedAt = Date.now();
        const timedOut = await runMerge({ branch: "slow-hook", worktreePath: ".worktrees/slow-hook" });
        expect(Date.now() - startedAt).toBeLessThan(8000);
        expect(timedOut.result.isError).toBe(true);
        expect(timedOut.body.merged).toBe(false);
        expect(timedOut.body.output).toContain(
            "[hook-check] .agent/worktree-setup.sh failed on a fresh worktree of the merge result (timed out after 1 s):",
        );
        expect(timedOut.body.output).toContain("starting slow setup");
        expect(git("rev-parse", "develop").trim()).toBe(baseBefore);
        expect(existsSync(wtDir)).toBe(true);
        assertNoHookcheckLeftovers(repo, git, nginxWtDir);
    });

    it("refuses collisions with non-scratch worktrees and serializes concurrent checks sharing a merge tree", async () => {
        const { root, repo, env, git } = makeCase("ownership-and-lock");
        const { stackDir, nginxWtDir } = makeStack(root, { strict: true, preview: true });
        routeIntoRepo(repo, env, { stackDir, nginxWtDir });

        // Part A: An ordinary task worktree whose name matches the computed scratch name must never be deleted.
        git("worktree", "add", "-q", ".worktrees/task-collide", "-b", "task-collide", "develop");
        const collideWt = path.join(repo, ".worktrees/task-collide");
        writeAndCommit(collideWt, env, ".agent/worktree-setup.sh", "exit 0\n", "add setup hook");
        const collideTree = git("merge-tree", "--write-tree", "develop", "task-collide").trim();
        const collidingName = `hookcheck-${collideTree.slice(0, 7)}`;

        git("worktree", "add", "-q", `.worktrees/${collidingName}`, "-b", collidingName, "develop");
        const userFile = path.join(repo, ".worktrees", collidingName, "keep-me.txt");
        writeFileSync(userFile, "important task work\n");

        const refused = await runMerge({ branch: "task-collide", worktreePath: ".worktrees/task-collide" });
        expect(refused.result.isError).toBe(true);
        expect(refused.body.merged).toBe(false);
        expect(refused.body.output).toContain(`[hook-check] refusing to remove existing non-scratch path .worktrees/${collidingName}`);
        expect(readFileSync(userFile, "utf8")).toBe("important task work\n");
        expect(git("worktree", "list", "--porcelain")).toContain(`.worktrees/${collidingName}`);
        expect(spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${collidingName}`], { cwd: repo, env }).status).toBe(0);

        // Clean up the ordinary task worktree before Part B.
        git("worktree", "remove", "--force", `.worktrees/${collidingName}`);
        git("branch", "-D", collidingName);

        // Part B: Two concurrent merges with identical merge trees share the same scratch name and must serialize.
        const lockDir = path.join(root, "active-hook.lock");
        const runLog = path.join(root, "concurrent-runs.log");
        const sharedSetup = [
            `if ! mkdir ${JSON.stringify(lockDir)} 2>/dev/null; then`,
            `  echo OVERLAP >> ${JSON.stringify(runLog)}`,
            "  exit 13",
            "fi",
            "sleep 0.25",
            `if [ -f .preview-url ]; then echo OK >> ${JSON.stringify(runLog)}; else echo MISSING_PREVIEW >> ${JSON.stringify(runLog)}; fi`,
            `rmdir ${JSON.stringify(lockDir)}`,
            "echo 'expected check refusal' >&2",
            "exit 2",
        ].join("\n") + "\n";

        git("worktree", "add", "-q", ".worktrees/conc-a", "-b", "conc-a", "develop");
        writeAndCommit(path.join(repo, ".worktrees/conc-a"), env, ".agent/worktree-setup.sh", sharedSetup, "setup a");
        git("worktree", "add", "-q", ".worktrees/conc-b", "-b", "conc-b", "develop");
        writeAndCommit(path.join(repo, ".worktrees/conc-b"), env, ".agent/worktree-setup.sh", sharedSetup, "setup b");
        expect(git("merge-tree", "--write-tree", "develop", "conc-a").trim()).toBe(
            git("merge-tree", "--write-tree", "develop", "conc-b").trim(),
        );

        const [resA, resB] = await Promise.all([
            runMerge({ branch: "conc-a", worktreePath: ".worktrees/conc-a" }),
            runMerge({ branch: "conc-b", worktreePath: ".worktrees/conc-b" }),
        ]);
        expect(resA.result.isError).toBe(true);
        expect(resB.result.isError).toBe(true);
        expect(resA.body.output).toContain("(exit 2):");
        expect(resB.body.output).toContain("(exit 2):");
        expect(readFileSync(runLog, "utf8").trim().split("\n")).toEqual(["OK", "OK"]);
        assertNoHookcheckLeftovers(repo, git, nginxWtDir);
    });

    it("refuses to merge an unchecked combination when base or task branch advances during or after the hook check", async () => {
        const { root, repo, env, git } = makeCase("stale-revisions");
        const { stackDir } = makeStack(root, { strict: true });
        routeIntoRepo(repo, env, { stackDir });

        // Part A: base branch advances while setup hook is running -> refused before worktree-pre-merge.sh and merge.
        const linkedLogA = path.join(root, "linked-a.log");
        git("worktree", "add", "-q", ".worktrees/stale-base", "-b", "stale-base", "develop");
        const wtA = path.join(repo, ".worktrees/stale-base");
        writeAndCommit(wtA, env, ".agent/worktree-pre-merge.sh", `echo pre >> ${JSON.stringify(linkedLogA)}\n`, "add pre-merge hook");
        writeAndCommit(
            wtA,
            env,
            ".agent/worktree-setup.sh",
            `git -C ${JSON.stringify(repo)} commit -q --allow-empty -m 'concurrent base advance'\n`,
            "advance base during setup",
        );
        const baseBeforeA = git("rev-parse", "develop").trim();

        const resA = await runMerge({ branch: "stale-base", worktreePath: ".worktrees/stale-base" });
        expect(resA.result.isError).toBe(true);
        expect(resA.body.merged).toBe(false);
        expect("hookCheck" in resA.body).toBe(false);
        expect(resA.body.output).toContain("[hook-check] develop (");
        expect(resA.body.output).toContain("changed during hook check; refusing to merge an unchecked result");
        expect(existsSync(linkedLogA)).toBe(false);
        const baseAfterA = git("rev-parse", "develop").trim();
        expect(baseAfterA).not.toBe(baseBeforeA);
        // The task branch was NOT merged into develop.
        expect(spawnSync("git", ["merge-base", "--is-ancestor", "stale-base", "develop"], { cwd: repo, env }).status).toBe(1);
        expect(existsSync(wtA)).toBe(true);
        assertNoHookcheckLeftovers(repo, git);

        // Part B: task branch advances while setup hook is running -> refused before worktree-pre-merge.sh and merge.
        const linkedLogB = path.join(root, "linked-b.log");
        git("worktree", "add", "-q", ".worktrees/stale-branch", "-b", "stale-branch", "develop");
        const wtB = path.join(repo, ".worktrees/stale-branch");
        writeAndCommit(wtB, env, ".agent/worktree-pre-merge.sh", `echo pre >> ${JSON.stringify(linkedLogB)}\n`, "add pre-merge hook");
        writeAndCommit(
            wtB,
            env,
            ".agent/worktree-setup.sh",
            `git -C ${JSON.stringify(wtB)} commit -q --allow-empty -m 'concurrent branch advance'\n`,
            "advance branch during setup",
        );
        const baseBeforeB = git("rev-parse", "develop").trim();

        const resB = await runMerge({ branch: "stale-branch", worktreePath: ".worktrees/stale-branch" });
        expect(resB.result.isError).toBe(true);
        expect(resB.body.merged).toBe(false);
        expect("hookCheck" in resB.body).toBe(false);
        expect(resB.body.output).toContain("[hook-check] stale-branch (");
        expect(resB.body.output).toContain("changed during hook check; refusing to merge an unchecked result");
        expect(existsSync(linkedLogB)).toBe(false);
        expect(git("rev-parse", "develop").trim()).toBe(baseBeforeB);
        expect(existsSync(wtB)).toBe(true);
        assertNoHookcheckLeftovers(repo, git);

        // Part C: base branch advances during worktree-pre-merge.sh after hook-check passed -> refused in mergeIntoCleanDefaultCheckout.
        git("worktree", "add", "-q", ".worktrees/stale-post-check", "-b", "stale-post-check", "develop");
        const wtC = path.join(repo, ".worktrees/stale-post-check");
        writeAndCommit(
            wtC,
            env,
            ".agent/worktree-pre-merge.sh",
            `git -C ${JSON.stringify(repo)} commit -q --allow-empty -m 'advance during pre-merge'\n`,
            "advance base in pre-merge",
        );
        writeAndCommit(wtC, env, ".agent/worktree-setup.sh", "exit 0\n", "passing setup hook");

        const resC = await runMerge({ branch: "stale-post-check", worktreePath: ".worktrees/stale-post-check" });
        expect(resC.result.isError).toBe(true);
        expect(resC.body.merged).toBe(false);
        expect(resC.body.output).toContain("[hook-check] develop (");
        expect(resC.body.output).toContain("changed before merge; refusing to merge an unchecked result");
        expect(spawnSync("git", ["merge-base", "--is-ancestor", "stale-post-check", "develop"], { cwd: repo, env }).status).toBe(1);
        assertNoHookcheckLeftovers(repo, git);
    });
});
