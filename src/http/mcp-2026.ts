import * as z from "zod";
import { McpServer, createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { registerTools, type ToolHost } from "../tools/register.js";
import { BOX_VERSION } from "./build-info.js";

/**
 * Largest POST body either MCP lane reads. Matches Bun's default request cap, so
 * routing a request through isLegacyRequest() never rejects a body the 2025 lane
 * accepted before.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 128 * 1024 * 1024;

type RegisteredToolArgs = Parameters<ToolHost["tool"]>;

/**
 * A fresh SDK v2 McpServer holding the same tools the 2025 lane registers.
 * registerTools() targets the v1 `tool()` API, so this adapter collects the tools,
 * registers them sorted by name (a deterministic tools/list), and routes the tools'
 * live output through the calling request's ctx.mcpReq.log. The SDK drops that
 * output unless the request set `_meta["io.modelcontextprotocol/logLevel"]`.
 */
export function createModernServer(register: (host: ToolHost) => void = (host) => registerTools(host, false)): McpServer {
    const server = new McpServer(
        { name: "carapa-box", version: BOX_VERSION, description: "CarapaBox - Manages isolated Docker-based coding environments." },
        { capabilities: { logging: {} } },
    );
    const tools: RegisteredToolArgs[] = [];
    let log: ((level: "info", data: string) => Promise<void>) | undefined;
    register({
        tool: (...args) => { tools.push(args); },
        sendLoggingMessage: async ({ level, data }) => { await log?.(level, data); },
    });

    for (const [name, description, schema, cb] of tools.sort((a, b) => a[0].localeCompare(b[0]))) {
        server.registerTool(name, { description, inputSchema: z.object(schema) }, (args, ctx) => {
            log = (level, data) => ctx.mcpReq.log(level, data);
            return cb(args, ctx);
        });
    }
    return server;
}

/** A 2026-07-28 stateless handler; 2025 requests are routed away before it (see isLegacyRequest). */
export function createModernMcpHandler(register?: (host: ToolHost) => void): McpHttpHandler {
    return createMcpHandler(() => createModernServer(register), {
        legacy: "reject",
        // "auto" answers with JSON unless a request-scoped notification precedes the result.
        responseMode: "auto",
        maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    });
}

export const modernMcpHandler = createModernMcpHandler();
