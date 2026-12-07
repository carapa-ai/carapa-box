/**
 * Mount pinning: sandbox mount sources are handed to Docker as volume subpaths.
 * Allowlist-dependent scenarios run in a child `bun` process with their own
 * config dir so they never depend on modules other tests already imported.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { ensureBaseVolume } from "./security.js";

const SRC = import.meta.dir;
const STACK_FILES = ["docker-compose.yml", "docker-compose.git.yml"].map((f) => path.resolve(SRC, "../stacks/carapa-bot", f));
const MOUNT_KEYS = ["LOCAL_REPO", "GROUP_DIR", "IPC_MOUNT", "AGENT_HOME", "EXTRA_MOUNT_1", "EXTRA_MOUNT_2"];

let tmp: string;
let base: string;

beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "carapa-pin-test-")));
    base = path.join(tmp, "base");
    fs.mkdirSync(base);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Run `body` (an async function body returning JSON) in a child bun with the given allowlist. */
function runScenario(allowed: string[], body: string, extraEnv: Record<string, string> = {}): any {
    const configDir = path.join(tmp, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "mount-allowlist.yaml"), `allowed:\n${allowed.map((a) => `  - ${a}`).join("\n")}\n`);
    const fakeBin = path.join(tmp, "fakebin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const log = path.join(tmp, "docker.log");
    fs.writeFileSync(log, "");
    fs.writeFileSync(path.join(tmp, "config.json"), process.env.FAKE_COMPOSE_CONFIG ?? '{"services":{}}');
    fs.writeFileSync(path.join(fakeBin, "docker"),
        `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncase " $* " in *" up "*) echo "COMPOSE_FILE=$COMPOSE_FILE" >> ${JSON.stringify(log)};; esac\ncase " $* " in *" config "*) cat ${JSON.stringify(path.join(tmp, "config.json"))};; esac\nexit 0\n`,
        { mode: 0o755 });
    const script = path.join(tmp, "scenario.ts");
    fs.writeFileSync(script, `
import fs from "node:fs";
import * as security from ${JSON.stringify(path.join(SRC, "security.ts"))};
import * as client from ${JSON.stringify(path.join(SRC, "compose/client.ts"))};
import { pinSandboxMounts } from ${JSON.stringify(path.join(SRC, "sandbox-mounts.ts"))};
const out = await (async () => { ${body} })();
console.log("RESULT:" + JSON.stringify(out));
`);
    const result = Bun.spawnSync(["bun", script], {
        env: {
            ...process.env,
            CARAPA_BOX_CONFIG_DIR: configDir,
            PATH: `${fakeBin}:${process.env.PATH}`,
            ...extraEnv,
        },
    });
    const line = result.stdout.toString().split("\n").reverse().find((l) => l.startsWith("RESULT:"));
    if (!line) throw new Error(`scenario failed: ${result.stderr.toString()}\n${result.stdout.toString()}`);
    return { ...JSON.parse(line.slice("RESULT:".length)), dockerLog: fs.readFileSync(log, "utf8") };
}

const attempt = `const attempt = async (fn) => { try { return { ok: await fn() }; } catch (e) { return { error: String(e.message) }; } };`;

describe("pinMountSource", () => {
    it("resolves a symlink inside the base to the canonical subpath", () => {
        fs.mkdirSync(path.join(base, "real/x"), { recursive: true });
        fs.symlinkSync("real", path.join(base, "link"));
        const { pinned } = runScenario([base], `return { pinned: await security.pinMountSource(${JSON.stringify(path.join(base, "link/x"))}) };`);
        expect(pinned.base).toBe(base);
        expect(pinned.subpath).toBe("real/x");
        expect(pinned.volume).toMatch(/^carapa-mount-[0-9a-f]{16}$/);
    });

    it("uses a dot for the base itself", () => {
        const { pinned } = runScenario([base], `return { pinned: await security.pinMountSource(${JSON.stringify(base)}) };`);
        expect(pinned.subpath).toBe(".");
    });

    it("picks the outermost allowlist base for nested bases", () => {
        fs.mkdirSync(path.join(base, "inner/a"), { recursive: true });
        const { pinned } = runScenario([path.join(base, "inner"), base], `return { pinned: await security.pinMountSource(${JSON.stringify(path.join(base, "inner/a"))}) };`);
        expect(pinned.base).toBe(base);
        expect(pinned.subpath).toBe("inner/a");
    });

    it("rejects paths outside the allowlist, '..' escapes and credential-root overlap as isMountPathAllowed does", () => {
        fs.mkdirSync(path.join(base, "secret"));
        fs.mkdirSync(path.join(tmp, "outside"));
        const targets = [path.join(tmp, "outside"), `${base}/../outside`, path.join(base, "secret"), base];
        const result = runScenario([base], `${attempt}
            const res = [];
            for (const t of ${JSON.stringify(targets)}) res.push({ allowed: await security.isMountPathAllowed(t), pin: await attempt(() => security.pinMountSource(t)) });
            return { res };`, { PROVIDER_ACCOUNTS_DIR: path.join(base, "secret") });
        for (const entry of result.res) {
            expect(entry.allowed).toBe(false);
            expect(entry.pin.error).toContain("[SECURITY]");
        }
    });
});

describe("swapped mount component", () => {
    it("is refused before up and the emitted env uses volume + subpath", () => {
        fs.mkdirSync(path.join(base, "a/b"), { recursive: true });
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(stackDir);
        const result = runScenario([base], `${attempt}
            const devices = new Map();
            const docker = async (args) => {
                if (args[1] === "create") devices.set(args.at(-1), args.find((a) => a.startsWith("device=")).slice(7));
                return { status: 0, stderr: "", stdout: args[1] === "inspect"
                    ? JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device: devices.get(args[2]) } }]) : "" };
            };
            const { env, pins } = await pinSandboxMounts({ LOCAL_REPO: ${JSON.stringify(path.join(base, "a/b"))} }, "proj", ${JSON.stringify(stackDir)}, docker);
            fs.rmSync(${JSON.stringify(path.join(base, "a"))}, { recursive: true });
            fs.symlinkSync("/", ${JSON.stringify(path.join(base, "a"))});
            const start = await attempt(() => client.startStack(${JSON.stringify(stackDir)}, "proj", env, undefined, pins));
            return { env, start };`);
        expect(result.env.LOCAL_REPO_SUBPATH).toBe("a/b");
        expect(result.env.LOCAL_REPO_VOLUME).toMatch(/^carapa-mount-/);
        expect(JSON.stringify(result.env)).not.toContain(base);
        expect(result.start.error).toContain("[SECURITY]");
        expect(result.dockerLog).not.toMatch(/(^| )up( |$)/m);
    });

    it("is refused when the subpath moves inside the base", () => {
        fs.mkdirSync(path.join(base, "a/b"), { recursive: true });
        fs.mkdirSync(path.join(base, "other/b"), { recursive: true });
        const result = runScenario([base], `${attempt}
            const pin = { key: "LOCAL_REPO", value: ${JSON.stringify(path.join(base, "a/b"))}, base: ${JSON.stringify(base)}, subpath: "a/b" };
            fs.rmSync(${JSON.stringify(path.join(base, "a"))}, { recursive: true });
            fs.symlinkSync("other", ${JSON.stringify(path.join(base, "a"))});
            return { verify: await attempt(() => security.verifyPinnedMounts([pin])) };`);
        expect(result.verify.error).toContain("changed after validation");
    });
});

describe("stack-declared mounts", () => {
    it("pins each stack-mounts.yaml entry (including a single file) and rejects paths outside the allowlist", () => {
        fs.mkdirSync(path.join(base, "repo"), { recursive: true });
        fs.writeFileSync(path.join(base, "repo/.env.example"), "x");
        const stackDir = path.join(tmp, "stack-with-mounts");
        fs.mkdirSync(stackDir);
        const write = (yaml: string) => fs.writeFileSync(path.join(stackDir, "stack-mounts.yaml"), yaml);
        const scenario = `${attempt}
            const devices = new Map();
            const docker = async (args) => {
                if (args[1] === "create") devices.set(args.at(-1), args.find((a) => a.startsWith("device=")).slice(7));
                return { status: 0, stderr: "", stdout: args[1] === "inspect"
                    ? JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device: devices.get(args[2]) } }]) : "" };
            };
            return await attempt(() => pinSandboxMounts({ ROOT: ${JSON.stringify(base)} }, "proj", ${JSON.stringify(stackDir)}, docker));`;
        write('mounts:\n  - name: M_REPO\n    path: ${ROOT}/repo\n  - name: M_ENV\n    path: ${ROOT}/repo/.env.example\n');
        const ok = runScenario([base], scenario).ok;
        expect(ok.env.MOUNT_M_REPO_SUBPATH).toBe("repo");
        expect(ok.env.MOUNT_M_ENV_SUBPATH).toBe("repo/.env.example");
        expect(ok.env.MOUNT_M_REPO_VOLUME).toMatch(/^carapa-mount-/);
        expect(ok.pins.map((pin: { key: string }) => pin.key)).toEqual(["MOUNT_M_REPO", "MOUNT_M_ENV"]);
        write(`mounts:\n  - name: M_OUT\n    path: ${tmp}\n`);
        expect(runScenario([base], scenario).error).toContain("[SECURITY]");
        // Malformed shapes must fail with the [SECURITY] error, not a raw TypeError.
        for (const malformed of ["mounts: {a: 1}\n", "mounts: abc\n", "mounts:\n  - \n", "mounts:\n  - abc\n", "mounts:\n  - [a]\n"]) {
            write(malformed);
            expect(runScenario([base], scenario).error).toStartWith("[SECURITY] stack-mounts.yaml:");
        }
    });
});

describe("project mounts", () => {
    it("mounts existing folders read-only as volume subpaths, skips missing ones, and drops every mount when the key is absent", () => {
        for (const dir of ["one", "two/nested"]) fs.mkdirSync(path.join(base, dir), { recursive: true });
        fs.writeFileSync(path.join(base, "plain-file"), "x");
        fs.symlinkSync(path.join(base, "deleted-project"), path.join(base, "dangling-link"));
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(stackDir);
        fs.writeFileSync(path.join(stackDir, "docker-compose.yml"), [
            "services:",
            "  agent:",
            "    volumes:",
            "      - type: volume",
            "        source: mount_group_dir",
            "        target: /workspace/group",
            "  sidecar:",
            "    image: busybox",
            "",
        ].join("\n"));
        const generated = path.join(tmp, "state/project-mounts/proj.yml");
        const projects = [
            { name: "one", path: path.join(base, "one") },
            { name: "gone", path: path.join(base, "deleted-project") },
            { name: "file", path: path.join(base, "plain-file") },
            { name: "dangling", path: path.join(base, "dangling-link") },
            { name: "two", path: path.join(base, "two/nested") },
        ];
        const result = runScenario([base], `
            const devices = new Map();
            const docker = async (args) => {
                if (args[1] === "create") devices.set(args.at(-1), args.find((a) => a.startsWith("device=")).slice(7));
                return { status: 0, stderr: "", stdout: args[1] === "inspect"
                    ? JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device: devices.get(args[2]) } }]) : "" };
            };
            const pin = (env) => pinSandboxMounts(env, "proj", ${JSON.stringify(stackDir)}, docker);
            const first = await pin({ PROJECT_MOUNTS: ${JSON.stringify(JSON.stringify(projects))} });
            const generated = fs.readFileSync(${JSON.stringify(generated)}, "utf8");
            const absent = await pin({});
            const emptied = await pin({ PROJECT_MOUNTS: "[]" });
            return { first, generated, absent, existsAfterAbsent: fs.existsSync(${JSON.stringify(generated)}), emptied };`,
        { CARAPA_BOX_STATE_DIR: path.join(tmp, "state") });
        expect(result.first.skippedProjectMounts).toEqual(["gone", "file", "dangling"]);
        expect(result.first.pins.map((pin: { key: string }) => pin.key)).toEqual(["PROJECT_MOUNT_one", "PROJECT_MOUNT_two"]);
        expect(result.first.env.PROJECT_MOUNTS).toBeUndefined();
        const model = parseYaml(result.generated);
        const volumeName = Object.keys(model.volumes)[0];
        expect(Object.keys(model.services)).toEqual(["agent"]);
        expect(model.services.agent.volumes).toEqual([
            { type: "volume", source: volumeName, target: "/workspace/projects/one", read_only: true, volume: { nocopy: true, subpath: "one" } },
            { type: "volume", source: volumeName, target: "/workspace/projects/two", read_only: true, volume: { nocopy: true, subpath: "two/nested" } },
        ]);
        expect(model.volumes[volumeName]).toEqual({ external: true, name: volumeName });
        expect(result.generated).not.toContain(base);
        expect(result.absent.skippedProjectMounts).toEqual([]);
        expect(result.existsAfterAbsent).toBe(false);
        expect(result.emptied.pins).toEqual([]);
    });
});

describe("linked project mounts", () => {
    it("skips a folder replaced by a link inside the base (also on retry), pins its sibling, and makes strict pin and verify throw", () => {
        for (const dir of ["happy", "sibling", "swapped"]) fs.mkdirSync(path.join(base, dir));
        fs.symlinkSync(path.join(base, "sibling"), path.join(base, "child"));
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(stackDir);
        fs.writeFileSync(path.join(stackDir, "docker-compose.yml"), "services:\n  agent:\n    volumes:\n      - type: volume\n        source: mount_group_dir\n        target: /workspace/group\n");
        const projects = [{ name: "happy", path: path.join(base, "happy") }, { name: "child", path: path.join(base, "child") }];
        const result = runScenario([base], `
            const devices = new Map();
            const docker = async (args) => {
                if (args[1] === "create") devices.set(args.at(-1), args.find((a) => a.startsWith("device=")).slice(7));
                return { status: 0, stderr: "", stdout: args[1] === "inspect"
                    ? JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device: devices.get(args[2]) } }]) : "" };
            };
            const pin = () => pinSandboxMounts({ PROJECT_MOUNTS: ${JSON.stringify(JSON.stringify(projects))} }, "proj", ${JSON.stringify(stackDir)}, docker);
            const first = await pin();
            const retry = await pin();
            const message = async (run) => run().then(() => null, (error) => error.message);
            const strict = await message(() => security.pinMountSource(${JSON.stringify(path.join(base, "child"))}, { refuseLinksInsideBase: true }));
            const lenient = await security.pinMountSource(${JSON.stringify(path.join(base, "child"))});
            fs.rmSync(${JSON.stringify(path.join(base, "swapped"))}, { recursive: true });
            fs.symlinkSync(${JSON.stringify(path.join(base, "sibling"))}, ${JSON.stringify(path.join(base, "swapped"))});
            const pins = [{ key: "PROJECT_MOUNT_x", value: ${JSON.stringify(path.join(base, "swapped"))}, base: ${JSON.stringify(base)}, subpath: "swapped" }];
            const verified = await message(() => security.verifyPinnedMounts(pins));
            const fixedKey = await message(() => security.verifyPinnedMounts([{ ...pins[0], key: "EXTRA_MOUNT_1" }]));
            return { first, retry, strict, lenient, verified, fixedKey };`,
        { CARAPA_BOX_STATE_DIR: path.join(tmp, "state") });
        for (const run of [result.first, result.retry]) {
            expect(run.skippedProjectMounts).toEqual(["child"]);
            expect(run.pins.map((pin: { key: string }) => pin.key)).toEqual(["PROJECT_MOUNT_happy"]);
        }
        expect(result.strict).toStartWith("[SECURITY]");
        expect(result.lenient.subpath).toBe("sibling");
        expect(result.verified).toStartWith("[SECURITY] Mount PROJECT_MOUNT_x changed after validation");
        // Other keys keep following links in the base: the swap is only caught by the subpath comparison.
        expect(result.fixedKey).toContain(":swapped -> ");
        expect(result.fixedKey).toContain(":sibling)");
    });
});

describe("linked GROUP_DIR", () => {
    it("is refused by pinSandboxMounts without creating a volume, and by verifyPinnedMounts when swapped after the pin", () => {
        for (const dir of ["parent/child", "sibling"]) fs.mkdirSync(path.join(base, dir), { recursive: true });
        const child = path.join(base, "parent/child");
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(stackDir);
        const result = runScenario([base], `${attempt}
            const devices = new Map();
            let creates = 0;
            const docker = async (args) => {
                if (args[1] === "create") { creates++; devices.set(args.at(-1), args.find((a) => a.startsWith("device=")).slice(7)); }
                return { status: 0, stderr: "", stdout: args[1] === "inspect"
                    ? JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device: devices.get(args[2]) } }]) : "" };
            };
            const pin = () => pinSandboxMounts({ GROUP_DIR: ${JSON.stringify(child)} }, "proj", ${JSON.stringify(stackDir)}, docker);
            const { env, pins } = await pin();
            fs.rmSync(${JSON.stringify(child)}, { recursive: true });
            fs.symlinkSync(${JSON.stringify(path.join(base, "sibling"))}, ${JSON.stringify(child)});
            const verified = await attempt(() => security.verifyPinnedMounts(pins));
            const createsBefore = creates;
            const pinned = await attempt(pin);
            return { env, verified, pinned, created: creates - createsBefore };`);
        expect(result.env.GROUP_DIR_SUBPATH).toBe("parent/child");
        expect(result.verified.error).toStartWith("[SECURITY] Mount GROUP_DIR changed after validation: [SECURITY] Mount path blocked: GROUP_DIR");
        expect(result.pinned.error).toStartWith("[SECURITY] Mount path blocked: GROUP_DIR");
        expect(result.created).toBe(0);
    });
});

describe("Box-owned data directory", () => {
    it("lets only the group, IPC and project mount keys use CARAPA_DATA_DIR without an allowlist entry", () => {
        const dataDir = path.join(tmp, "data-dir");
        const groups = path.join(dataDir, "groups");
        const ipc = path.join(dataDir, "data/ipc");
        for (const dir of [path.join(groups, "own"), path.join(groups, "other"), ipc]) fs.mkdirSync(dir, { recursive: true });
        const own = path.join(groups, "own");
        const other = path.join(groups, "other");
        // Group folders of projects placed on this box (@group/... references).
        const hubGroups = path.join(tmp, "hub-groups");
        fs.mkdirSync(path.join(hubGroups, "placed"), { recursive: true });
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(stackDir);
        fs.writeFileSync(path.join(stackDir, "docker-compose.yml"), "services:\n  agent:\n    volumes:\n      - type: volume\n        source: mount_group_dir\n        target: /workspace/group\n");
        const result = runScenario([base], `${attempt}
            const devices = new Map();
            const docker = async (args) => {
                if (args[1] === "create") devices.set(args.at(-1), args.find((a) => a.startsWith("device=")).slice(7));
                return { status: 0, stderr: "", stdout: args[1] === "inspect"
                    ? JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device: devices.get(args[2]) } }]) : "" };
            };
            const startEnv = {
                GROUP_DIR: ${JSON.stringify(own)}, LOCAL_REPO: ${JSON.stringify(own)}, IPC_MOUNT: ${JSON.stringify(ipc)},
                PROJECT_MOUNTS: ${JSON.stringify(JSON.stringify([{ name: "other", path: other }]))},
            };
            const validated = await security.validateMountPaths(startEnv);
            const projects = (await security.validateProjectMounts(startEnv)).error;
            const pinned = await pinSandboxMounts(startEnv, "proj", ${JSON.stringify(stackDir)}, docker);
            const verified = await attempt(() => security.verifyPinnedMounts(pinned.pins));
            const refused = {};
            for (const env of [
                { GROUP_DIR: ${JSON.stringify(own)}, LOCAL_REPO: ${JSON.stringify(other)} },
                { EXTRA_MOUNT_1: ${JSON.stringify(other)} },
                { AGENT_HOME: ${JSON.stringify(other)} },
                { GROUP_DIR: ${JSON.stringify(groups)} },
            ]) refused[Object.keys(env).at(-1)] = await security.validateMountPaths(env);
            const wholeRoot = (await security.validateProjectMounts({ PROJECT_MOUNTS: ${JSON.stringify(JSON.stringify([{ name: "all", path: groups }]))} })).error;
            const extraPin = await attempt(() => security.pinMountSource(${JSON.stringify(other)}));
            const hub = {
                group: await security.validateMountPaths({ GROUP_DIR: ${JSON.stringify(path.join(hubGroups, "placed"))} }),
                extra: await security.validateMountPaths({ EXTRA_MOUNT_1: ${JSON.stringify(path.join(hubGroups, "placed"))} }),
            };
            return { validated, projects, pinned, verified, refused, wholeRoot, extraPin, hub };`,
        { CARAPA_DATA_DIR: dataDir, IPC_MOUNT: "", CARAPA_BOX_GROUPS_ROOT: hubGroups, CARAPA_BOX_STATE_DIR: path.join(tmp, "state") });
        expect(result.validated).toBeNull();
        expect(result.projects).toBeNull();
        expect(result.verified.error).toBeUndefined();
        const byKey = Object.fromEntries(result.pinned.pins.map((pin: { key: string; base: string; subpath: string }) => [pin.key, pin]));
        expect(byKey.GROUP_DIR).toMatchObject({ base: groups, subpath: "own" });
        expect(byKey.LOCAL_REPO).toMatchObject({ base: groups, subpath: "own" });
        expect(byKey.IPC_MOUNT).toMatchObject({ base: ipc, subpath: "proj" });
        expect(byKey.PROJECT_MOUNT_other).toMatchObject({ base: groups, subpath: "other" });
        // Project-settings keys stay allowlist-only, and no key mounts every group folder at once.
        expect(result.refused.LOCAL_REPO).toStartWith(`[SECURITY] Mount path blocked: LOCAL_REPO="${other}" is not in the mount allowlist.`);
        expect(result.refused.EXTRA_MOUNT_1).toStartWith("[SECURITY] Mount path blocked: EXTRA_MOUNT_1");
        expect(result.refused.AGENT_HOME).toStartWith("[SECURITY] Mount path blocked: AGENT_HOME");
        expect(result.refused.GROUP_DIR).toContain("is the groups directory itself");
        expect(result.wholeRoot).toContain("is the groups directory itself");
        expect(result.extraPin.error).toStartWith("[SECURITY] Mount path blocked:");
        expect(result.hub.group).toBeNull();
        expect(result.hub.extra).toStartWith("[SECURITY] Mount path blocked: EXTRA_MOUNT_1");
    });

    it("accepts a git localRepo inside the groups directory only as the workspace the sandbox already mounts", () => {
        const dataDir = path.join(tmp, "data-dir");
        for (const dir of ["own", "other"]) fs.mkdirSync(path.join(dataDir, "groups", dir), { recursive: true });
        const own = path.join(dataDir, "groups/own");
        const result = runScenario([base], `
            const { mountedGroupWorkspace } = await import(${JSON.stringify(path.join(SRC, "tools/register.ts"))});
            const { volume } = await security.pinMountSource(${JSON.stringify(own)}, { scopes: ["groups"] });
            const mounted = async () => ({ path: volume, type: "volume", subpath: "own" });
            return {
                own: await mountedGroupWorkspace(${JSON.stringify(own)}, mounted),
                other: await mountedGroupWorkspace(${JSON.stringify(path.join(dataDir, "groups/other"))}, mounted),
                bind: await mountedGroupWorkspace(${JSON.stringify(own)}, async () => ({ path: ${JSON.stringify(own)}, type: "bind" })),
                outside: await mountedGroupWorkspace(${JSON.stringify(path.join(tmp, "elsewhere"))}, mounted),
                volume,
            };`,
        { CARAPA_DATA_DIR: dataDir, IPC_MOUNT: "" });
        expect(result.own).toEqual({ path: result.volume, type: "volume", subpath: "own" });
        expect(result.other).toBeUndefined();
        expect(result.bind).toBeUndefined();
        expect(result.outside).toBeUndefined();
    });
});

describe("start after ingress was disabled", () => {
    const withTarget = (target: string) => ({ services: { agent: { volumes: [{ type: "volume", source: "v", target }] } } });
    const stale = (model: unknown, withProjectMounts: boolean) => {
        const stackDir = path.join(tmp, "stack");
        const ingressDir = path.join(tmp, "ingress");
        const generated = path.join(tmp, "state/project-mounts/proj.yml");
        fs.mkdirSync(stackDir);
        fs.mkdirSync(path.join(ingressDir, "compose"), { recursive: true });
        fs.mkdirSync(path.join(base, "one"));
        fs.writeFileSync(path.join(stackDir, "docker-compose.yml"), "services: {}\n");
        const migrated = path.join(ingressDir, "compose/proj.json");
        fs.writeFileSync(migrated, JSON.stringify(model));
        const pins = withProjectMounts ? [{ key: "PROJECT_MOUNT_one", value: path.join(base, "one"), base, subpath: "one" }] : [];
        if (withProjectMounts) {
            fs.mkdirSync(path.dirname(generated), { recursive: true });
            fs.writeFileSync(generated, "services: {}\n");
        }
        const result = runScenario([base], `await client.startStack(${JSON.stringify(stackDir)}, "proj", {}, undefined, ${JSON.stringify(pins)}); return {};`,
            { INGRESS_STATE_DIR: ingressDir, ENABLE_INGRESS_PROXY: "0", CARAPA_BOX_STATE_DIR: path.join(tmp, "state") });
        return { migrated, generated, composeFile: result.dockerLog.split("\n").find((line: string) => line.startsWith("COMPOSE_FILE=")) ?? "" };
    };

    it("ignores a stale model that still holds project mounts when this start has none", () => {
        const { migrated, composeFile } = stale(withTarget("/workspace/projects/old"), false);
        expect(composeFile).not.toContain(migrated);
    });

    it("ignores a stale model without project mounts when this start has some, and loads the generated file", () => {
        const { migrated, generated, composeFile } = stale(withTarget("/workspace/group"), true);
        expect(composeFile).not.toContain(migrated);
        expect(composeFile).toContain(generated);
    });

    it("keeps using a stale model when neither it nor this start has project mounts", () => {
        const { migrated, composeFile } = stale(withTarget("/workspace/group"), false);
        expect(composeFile).toContain(migrated);
    });
});

describe("compose config guard", () => {
    it("refuses a bind under an allowlist base, a validated mount value, or a device volume; allows STACK_DIR binds", () => {
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(path.join(stackDir, "empty"), { recursive: true });
        const cfg = (volumes: unknown[]) => ({ services: { agent: { volumes } } });
        const result = runScenario([base], `${attempt}
            const check = (config) => attempt(() => client.assertNoUserBindMounts(config, ${JSON.stringify(stackDir)}, []));
            return {
                user: await check(${JSON.stringify(cfg([{ type: "bind", source: path.join(base, "repo"), target: "/w" }]))}),
                owned: await check(${JSON.stringify(cfg([{ type: "bind", source: path.join(stackDir, "empty"), target: "/e" }, { type: "bind", source: "/var/run/docker.sock", target: "/s" }]))}),
                device: await check({ services: {}, volumes: { v: { driver_opts: { device: ${JSON.stringify(base)} } } } }),
                pinned: await attempt(() => client.assertNoUserBindMounts(${JSON.stringify(cfg([{ type: "bind", source: "/srv/pinned", target: "/p" }]))}, ${JSON.stringify(stackDir)}, [{ key: "LOCAL_REPO", value: "/srv/pinned", base: "/srv", subpath: "pinned" }])),
            };`);
        expect(result.user.error).toContain("[SECURITY]");
        expect(result.owned.error).toBeUndefined();
        expect(result.device.error).toContain("[SECURITY]");
        expect(result.pinned.error).toContain("[SECURITY]");
    });

    it("startStack refuses a rendered bind mount and never calls up", () => {
        const stackDir = path.join(tmp, "stack");
        fs.mkdirSync(stackDir);
        process.env.FAKE_COMPOSE_CONFIG = JSON.stringify({ services: { a: { volumes: [{ type: "bind", source: path.join(base, "x"), target: "/x" }] } } });
        try {
            const result = runScenario([base], `${attempt} return { start: await attempt(() => client.startStack(${JSON.stringify(stackDir)}, "proj", {}, undefined, [])) };`);
            expect(result.start.error).toContain("[SECURITY]");
            expect(result.dockerLog).not.toMatch(/(^| )up( |$)/m);
        } finally {
            delete process.env.FAKE_COMPOSE_CONFIG;
        }
    });
});

describe("stack compose files", () => {
    it.each(STACK_FILES)("%s mounts user paths only as volume + subpath", (file) => {
        const doc = parseYaml(fs.readFileSync(file, "utf8"));
        const volumes: any[] = doc.services.agent.volumes;
        for (const key of MOUNT_KEYS) {
            const references = volumes.filter((v) => JSON.stringify(v).includes("${" + key));
            for (const ref of references) {
                expect(typeof ref).toBe("object");
                expect(ref.type).toBe("volume");
                expect(ref.volume.subpath).toContain("${" + key + "_SUBPATH");
                expect(doc.volumes[ref.source].external).toBe(true);
                expect(doc.volumes[ref.source].name).toContain("${" + key + "_VOLUME");
            }
            if (file.endsWith("docker-compose.yml") || ["GROUP_DIR", "IPC_MOUNT", "AGENT_HOME"].includes(key)) {
                // The agent home is also mounted read-only for the container-local skill and rule views.
                expect(references.length).toBe(key === "AGENT_HOME" ? 2 : 1);
            }
        }
        expect(volumes.some((v) => typeof v === "string" && MOUNT_KEYS.some((k) => v.includes("${" + k)))).toBe(false);
        expect(volumes.some((v) => v.type === "bind" && MOUNT_KEYS.some((k) => String(v.source).includes(k)))).toBe(false);
    });
});

describe("ensureBaseVolume", () => {
    const volumeJson = (device: string) => JSON.stringify([{ Driver: "local", Options: { type: "none", o: "bind", device } }]);

    it("creates the bind volume and accepts a matching device", async () => {
        const calls: string[][] = [];
        await ensureBaseVolume("/srv/base", "carapa-mount-x", async (args) => {
            calls.push(args);
            return { status: 0, stdout: args[1] === "inspect" ? volumeJson("/srv/base") : "", stderr: "" };
        });
        expect(calls[0]).toEqual(["volume", "create", "--driver", "local", "-o", "type=none", "-o", "o=bind", "-o", "device=/srv/base", "carapa-mount-x"]);
    });

    it("refuses an existing volume whose device differs", async () => {
        await expect(ensureBaseVolume("/srv/base", "carapa-mount-x", async (args) => ({
            status: 0, stdout: args[1] === "inspect" ? volumeJson("/") : "", stderr: "",
        }))).rejects.toThrow("different device");
    });
});
