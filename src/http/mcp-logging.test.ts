import { expect, test } from "bun:test";
import { Client, LOG_LEVEL_META_KEY, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createSession, handleBunRequest } from "./server.js";
import { createModernMcpHandler } from "./mcp-2026.js";

test("native MCP advertises and delivers logging notifications on its SSE session", async () => {
    const { server, transport } = await createSession();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
        };
        const initialized = await transport.handleRequest(new Request("http://localhost/api/mcp", {
            method: "POST", headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
                protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "logging-test", version: "1" },
            } }),
        }));
        const payload = (await initialized.text()).split("\n").find(line => line.startsWith("data: "))!;
        expect(JSON.parse(payload.slice(6)).result.capabilities.logging).toEqual({});
        headers["mcp-session-id"] = transport.sessionId!;
        headers["mcp-protocol-version"] = "2025-03-26";
        await transport.handleRequest(new Request("http://localhost/api/mcp", {
            method: "POST", headers,
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }));
        const stream = await transport.handleRequest(new Request("http://localhost/api/mcp", { headers }));
        expect(stream.status).toBe(200);
        reader = stream.body!.getReader();
        await server.sendLoggingMessage({ level: "info", data: "native streaming regression" });
        const chunk = await reader.read();
        const text = new TextDecoder().decode(chunk.value);
        expect(text).toContain('"method":"notifications/message"');
        expect(text).toContain("native streaming regression");
    } finally {
        await reader?.cancel();
        await server.close();
    }
});

// --- 2026-07-28 stateless lane, driven by an SDK v2 client ---

const MODERN_URL = "http://localhost/api/mcp";
const MODERN_TOKEN = "mcp-2026-test-token";

/** A v2 client pinned to 2026-07-28 (no `initialize`) whose HTTP calls go to `serve`; `seen` records each exchange. */
async function connectModernClient(serve: (req: Request) => Promise<Response>) {
    const seen: { method: string | undefined; sessionHeader: string | null; body: string }[] = [];
    const client = new Client({ name: "modern-test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(MODERN_URL), {
        requestInit: { headers: { Authorization: `Bearer ${MODERN_TOKEN}` } },
        fetch: async (input, init) => {
            const method = typeof init?.body === "string" ? JSON.parse(init.body).method : undefined;
            const res = await serve(new Request(input, init));
            seen.push({ method, sessionHeader: res.headers.get("mcp-session-id"), body: await res.clone().text() });
            return res;
        },
    }));
    return { client, seen };
}

test("2026-07-28 client skips initialize, discovers, lists sorted tools and gets resultType complete without a session", async () => {
    const saved = process.env.CARAPA_BOX_API_TOKEN;
    process.env.CARAPA_BOX_API_TOKEN = MODERN_TOKEN;
    const { client, seen } = await connectModernClient(handleBunRequest);
    try {
        expect(client.getServerVersion()?.name).toBe("carapa-box");
        expect(seen.map(e => e.method)).toContain("server/discover");
        const names = (await client.listTools()).tools.map(t => t.name);
        expect(names.length).toBeGreaterThan(0);
        expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
        await client.callTool({ name: "sandbox_list", arguments: {} });
        const call = JSON.parse(seen.filter(e => e.method === "tools/call")[0]!.body);
        expect(call.result.resultType).toBe("complete");
        expect(seen.map(e => e.method)).not.toContain("initialize");
        expect(seen.every(e => e.sessionHeader === null)).toBe(true);
    } finally {
        await client.close();
        if (saved === undefined) delete process.env.CARAPA_BOX_API_TOKEN;
        else process.env.CARAPA_BOX_API_TOKEN = saved;
    }
});

test("2026-07-28 lane sends notifications/message only when the request sets logLevel, at or above it", async () => {
    const handler = createModernMcpHandler((host) => {
        host.tool("emit_log", "Emits one info log line", {}, async () => {
            await host.sendLoggingMessage({ level: "info", data: "live output" });
            return { content: [{ type: "text", text: "done" }] };
        });
    });
    const { client } = await connectModernClient((req) => handler.fetch(req));
    const received: string[] = [];
    client.setNotificationHandler("notifications/message", (n) => { received.push(String(n.params.data)); });
    try {
        const call = (logLevel?: string) => client.callTool({
            name: "emit_log", arguments: {}, ...(logLevel ? { _meta: { [LOG_LEVEL_META_KEY]: logLevel } } : {}),
        });
        expect((await call()).content).toEqual([{ type: "text", text: "done" }]);
        await call("warning");
        expect(received).toEqual([]);
        await call("info");
        expect(received).toEqual(["live output"]);
    } finally {
        await client.close();
        await handler.close();
    }
});
