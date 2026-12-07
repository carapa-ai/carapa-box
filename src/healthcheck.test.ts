import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DOCKERFILE_PATH = path.join(REPO_ROOT, "Dockerfile");
const COMPOSE_PATH = path.join(REPO_ROOT, "docker-compose.yml");

interface ComposeHealthcheck {
    test?: unknown;
    interval?: unknown;
    timeout?: unknown;
    retries?: unknown;
    start_period?: unknown;
}

interface ComposeFile {
    services?: Record<string, { healthcheck?: ComposeHealthcheck }>;
}

function readDockerfileHealthcheck(): { options: string; cmd: string } {
    const content = fs.readFileSync(DOCKERFILE_PATH, "utf8");
    const unfolded = content.replace(/\\\r?\n[ \t]*/g, " ");
    const line = unfolded.split(/\r?\n/).find((l) => /^HEALTHCHECK\b/.test(l.trim()));
    if (!line) throw new Error("Dockerfile is missing a HEALTHCHECK instruction");
    const match = line.trim().match(/^HEALTHCHECK\s+(.*?)\s+CMD\s+(.+)$/);
    if (!match) throw new Error(`Unable to parse Dockerfile HEALTHCHECK: ${line}`);
    return { options: match[1], cmd: match[2].trim() };
}

function readComposeHealthcheck(): ComposeHealthcheck {
    const parsed = parseYaml(fs.readFileSync(COMPOSE_PATH, "utf8")) as ComposeFile;
    const hc = parsed.services?.["carapa-box"]?.healthcheck;
    if (!hc) throw new Error("docker-compose.yml carapa-box service is missing healthcheck");
    return hc;
}

function extractProbeScript(): string {
    const { cmd } = readDockerfileHealthcheck();
    let argv: unknown;
    try {
        argv = JSON.parse(cmd);
    } catch {
        throw new Error(`Dockerfile HEALTHCHECK CMD is not a JSON exec array: ${cmd}`);
    }
    if (!Array.isArray(argv) || argv.length !== 3 || argv[0] !== "bun" || argv[1] !== "-e" || typeof argv[2] !== "string") {
        throw new Error(`Expected Dockerfile HEALTHCHECK CMD ["bun", "-e", "<script>"], got: ${cmd}`);
    }
    return argv[2];
}

async function runProbe(script: string, extraEnv: Record<string, string | undefined>): Promise<{ exitCode: number; elapsedMs: number }> {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
    for (const [key, value] of Object.entries(extraEnv)) {
        if (value !== undefined) env[key] = value;
    }
    const start = Date.now();
    const proc = Bun.spawn([process.execPath, "-e", script], {
        env,
        stdout: "pipe",
        stderr: "pipe",
    });
    const exitCode = await proc.exited;
    return { exitCode, elapsedMs: Date.now() - start };
}

describe("controller container healthcheck", () => {
    it("probes /health with bun instead of kill -0 in Dockerfile and docker-compose.yml", () => {
        const df = readDockerfileHealthcheck();
        expect(df.cmd).not.toContain("kill -0");
        expect(df.cmd).toContain("/health");
        expect(df.options).toContain("--interval=30s");
        expect(df.options).toContain("--timeout=10s");
        expect(df.options).toContain("--start-period=15s");
        expect(df.options).toContain("--retries=3");

        const dfScript = extractProbeScript();
        expect(dfScript).not.toContain("$");

        const compose = readComposeHealthcheck();
        const composeTestText = JSON.stringify(compose.test);
        expect(composeTestText).not.toContain("kill -0");
        expect(composeTestText).toContain("/health");
        expect(compose.test).toEqual(["CMD", "bun", "-e", dfScript]);
        expect(compose.interval).toBe("30s");
        expect(compose.timeout).toBe("10s");
        expect(compose.retries).toBe(3);
        expect(compose.start_period).toBe("15s");
    });

    describe("probe execution", () => {
        let script = "";
        let mode: "ok" | "500" | "wrong-status" | "invalid-json" = "ok";
        let server: ReturnType<typeof Bun.serve> | undefined;

        beforeAll(() => {
            script = extractProbeScript();
            server = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                fetch(req) {
                    if (new URL(req.url).pathname !== "/health") {
                        return new Response("not found", { status: 404 });
                    }
                    if (mode === "500") {
                        return Response.json({ status: "ok" }, { status: 500 });
                    }
                    if (mode === "wrong-status") {
                        return Response.json({ status: "degraded" }, { status: 200 });
                    }
                    if (mode === "invalid-json") {
                        return new Response("ok", { status: 200 });
                    }
                    return Response.json({ status: "ok" }, { status: 200 });
                },
            });
        });

        afterAll(() => {
            server?.stop(true);
        });

        it("exits 0 on HTTP 200 with status ok for unset, 0.0.0.0, and :: MCP_SANDBOX_HOST", async () => {
            mode = "ok";
            for (const host of [undefined, "0.0.0.0", "::"]) {
                const res = await runProbe(script, {
                    MCP_SANDBOX_HOST: host,
                    MCP_SANDBOX_PORT: String(server!.port),
                });
                expect(res.exitCode).toBe(0);
            }
        });

        it("exits 1 on HTTP 500, wrong status, invalid JSON, or no listener", async () => {
            for (const failingMode of ["500", "wrong-status", "invalid-json"] as const) {
                mode = failingMode;
                const res = await runProbe(script, {
                    MCP_SANDBOX_PORT: String(server!.port),
                });
                expect(res.exitCode).toBe(1);
            }

            const closedServer = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                fetch() {
                    return new Response("unused");
                },
            });
            const unusedPort = closedServer.port;
            closedServer.stop(true);

            const noListener = await runProbe(script, {
                MCP_SANDBOX_PORT: String(unusedPort),
            });
            expect(noListener.exitCode).toBe(1);
        });

        it("exits 1 within ~6 s when the server never answers", async () => {
            const hangingServer = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                fetch() {
                    return new Promise<Response>(() => {});
                },
            });
            try {
                const res = await runProbe(script, {
                    MCP_SANDBOX_PORT: String(hangingServer.port),
                });
                expect(res.exitCode).toBe(1);
                expect(res.elapsedMs).toBeGreaterThanOrEqual(4500);
                expect(res.elapsedMs).toBeLessThan(6500);
            } finally {
                hangingServer.stop(true);
            }
        }, 15_000);
    });
});
