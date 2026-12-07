import { afterEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { registerTools } from "./register.js";

function register(flag: string | undefined): Record<string, z.ZodTypeAny> | undefined {
    const previous = process.env.ENABLE_GIT_HOST_WRITE;
    if (flag === undefined) delete process.env.ENABLE_GIT_HOST_WRITE;
    else process.env.ENABLE_GIT_HOST_WRITE = flag;
    let schema: Record<string, z.ZodTypeAny> | undefined;
    try {
        const fakeServer = { tool: (name: string, _d: string, s: Record<string, z.ZodTypeAny>) => { if (name === "sandbox_code_host") schema = s; } };
        registerTools(fakeServer as unknown as Parameters<typeof registerTools>[0], false);
    } finally {
        if (previous === undefined) delete process.env.ENABLE_GIT_HOST_WRITE;
        else process.env.ENABLE_GIT_HOST_WRITE = previous;
    }
    return schema;
}

describe("sandbox_code_host registration", () => {
    afterEach(() => { delete process.env.ENABLE_GIT_HOST_WRITE; });

    it("is not registered without ENABLE_GIT_HOST_WRITE", () => {
        expect(register(undefined)).toBeUndefined();
    });

    it("is not enabled by ENABLE_GIT_ISSUES alone", () => {
        process.env.ENABLE_GIT_ISSUES = "1";
        try {
            expect(register(undefined)).toBeUndefined();
        } finally {
            delete process.env.ENABLE_GIT_ISSUES;
        }
    });

    it("lists the issue, merge request and whoami actions when enabled", () => {
        const schema = register("1");
        expect((schema!.action as z.ZodEnum).options).toEqual(["issue_comment", "issue_close", "mr_create", "mr_get", "mr_comments", "whoami", "author_permission"]);
    });
});
