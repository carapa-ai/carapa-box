import { describe, expect, test } from "bun:test";
import { MAX_CODE_HOST_BODY_BYTES, MAX_CODE_HOST_TITLE_CHARS, codeHostEnvFile, codeHostRequestAllowed, prepareCodeHostRequest, prepareGitlabProjectLookup, type CodeHostParams } from "./code-host.js";

const gitlab = { provider: "gitlab" as const, host: "gitlab.example.com", key: "glpat-secret", label: "GitLab (relay client php)" };
const github = { provider: "github" as const, host: "github.com", key: "ghp-secret", label: "GitHub (shared accounts)" };
const ghe = { ...github, host: "ghe.example.com" };

const comment: CodeHostParams = { action: "issue_comment", issue_number: 7, body: 'Done "quoted" $(whoami) `id` \'x\'\nline 2' };
const close: CodeHostParams = { action: "issue_close", issue_number: 7 };

function ok(result: ReturnType<typeof prepareCodeHostRequest>) {
    if ("error" in result) throw new Error(result.error);
    return result;
}

describe("prepareCodeHostRequest", () => {
    test("GitLab comment posts a note to the encoded project path", () => {
        const r = ok(prepareCodeHostRequest("git@gitlab.example.com:group/sub/project.git", gitlab, comment));
        expect(r.steps[0].command).toContain("-X POST");
        expect(r.steps[0].command).toContain("'https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fproject/issues/7/notes'");
        expect(r.steps[0].command).toContain('"PRIVATE-TOKEN: $ISSUE_TOKEN"');
        expect(JSON.parse(r.body)).toEqual({ body: comment.body });
    });

    test("GitLab close sets state_event=close with PUT", () => {
        const r = ok(prepareCodeHostRequest("https://gitlab.example.com/group/project", gitlab, close));
        expect(r.steps[0].command).toContain("-X PUT");
        expect(r.steps[0].command).toContain("'https://gitlab.example.com/api/v4/projects/group%2Fproject/issues/7'");
        expect(JSON.parse(r.body)).toEqual({ state_event: "close" });
    });

    test("GitHub comment posts to the issue comments endpoint", () => {
        const r = ok(prepareCodeHostRequest("git@github.com:org/repo.git", github, comment));
        expect(r.steps[0].command).toContain("-X POST");
        expect(r.steps[0].command).toContain("'https://api.github.com/repos/org/repo/issues/7/comments'");
        expect(r.steps[0].command).toContain('"Authorization: Bearer $ISSUE_TOKEN"');
        expect(r.steps[0].command).toContain('"Content-Type: application/json"');
        expect(JSON.parse(r.body)).toEqual({ body: comment.body });
    });

    test("GitHub close PATCHes state=closed; Enterprise uses /api/v3", () => {
        const r = ok(prepareCodeHostRequest("https://ghe.example.com/org/repo.git", ghe, close));
        expect(r.steps[0].command).toContain("-X PATCH");
        expect(r.steps[0].command).toContain("'https://ghe.example.com/api/v3/repos/org/repo/issues/7'");
        expect(JSON.parse(r.body)).toEqual({ state: "closed" });
    });

    test("body and token never appear on the command line; body is read from stdin", () => {
        for (const [repo, account] of [["git@gitlab.example.com:g/p.git", gitlab], ["git@github.com:o/r.git", github]] as const) {
            const r = ok(prepareCodeHostRequest(repo, account, comment));
            expect(r.steps[0].command).toContain("--data-binary @-");
            expect(r.steps[0].command).toContain('"$CODE_HOST_BODY_0"');
            expect(r.steps[0].command).toContain("--max-time 30");
            expect(r.steps[0].command).not.toContain("whoami");
            expect(r.steps[0].command).not.toContain("secret");
            expect(r.body).not.toContain("\n");
        }
    });

    test("a body that JSON escaping grows past Docker's 64 KiB env-file line limit is chunked and reassembles", () => {
        // 64 KiB raw of quotes and newlines doubles to 128 KiB as JSON; emoji exercise the surrogate-pair split.
        for (const body of ['"\n'.repeat(MAX_CODE_HOST_BODY_BYTES / 2), "😀".repeat(MAX_CODE_HOST_BODY_BYTES / 4), "\u0001".repeat(MAX_CODE_HOST_BODY_BYTES)]) {
            const r = ok(prepareCodeHostRequest("git@github.com:o/r.git", github, { ...comment, body }));
            expect(r.bodyChunks.length).toBeGreaterThan(1);
            const lines = codeHostEnvFile(r).split("\n").filter(Boolean);
            expect(lines).toHaveLength(r.bodyChunks.length + 1);
            for (const line of lines) expect(Buffer.byteLength(line)).toBeLessThan(65535);
            expect(r.steps[0].command).toContain(`"$CODE_HOST_BODY_${r.bodyChunks.length - 1}"`);
            const joined = lines.slice(1).map((line) => line.slice(line.indexOf("=") + 1)).join("");
            expect(JSON.parse(joined)).toEqual({ body });
        }
    });

    test.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])("rejects issue_number %p", (n) => {
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { ...close, issue_number: n }))
            .toEqual({ error: "issue_number must be a positive integer" });
    });

    test("rejects a comment body over 64 KiB, accepts exactly 64 KiB", () => {
        const big = "a".repeat(MAX_CODE_HOST_BODY_BYTES + 1);
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { ...comment, body: big }))
            .toEqual({ error: expect.stringContaining("exceeds 65536 bytes") });
        // Multi-byte characters count by bytes, not UTF-16 units.
        const wide = "é".repeat(MAX_CODE_HOST_BODY_BYTES / 2 + 1);
        expect("error" in prepareCodeHostRequest("git@github.com:o/r.git", github, { ...comment, body: wide })).toBe(true);
        expect("error" in prepareCodeHostRequest("git@github.com:o/r.git", github, { ...comment, body: "a".repeat(MAX_CODE_HOST_BODY_BYTES) })).toBe(false);
    });

    test("requires a non-empty comment body", () => {
        expect("error" in prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "issue_comment", issue_number: 1 })).toBe(true);
    });

    test("never sends the token to a different host than the account's", () => {
        expect(prepareCodeHostRequest("https://evil.example.com/o/r.git", github, comment))
            .toEqual({ error: expect.stringContaining("not evil.example.com") });
    });

    test("rejects an action outside the implemented set", () => {
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "mr_merge" as never, issue_number: 1 }))
            .toEqual({ error: expect.stringContaining("Unsupported action") });
    });
});

describe("merge/pull request actions", () => {
    const create: CodeHostParams = { action: "mr_create", source_branch: "feature/x-1_a", target_branch: "main", title: "Add x", description: "Closes $(id)\nline 2" };
    const glUrl = (path: string) => `'https://gitlab.example.com/api/v4${path}'`;

    test("mr_create on GitLab POSTs merge_requests with the body via stdin", () => {
        const r = ok(prepareCodeHostRequest("git@gitlab.example.com:group/sub/project.git", gitlab, create));
        expect(r.steps).toHaveLength(1);
        expect(r.steps[0].command).toContain("-X POST");
        expect(r.steps[0].command).toContain(glUrl("/projects/group%2Fsub%2Fproject/merge_requests"));
        expect(r.steps[0].command).toContain("--data-binary @-");
        expect(r.steps[0].command).not.toContain("$(id)");
        expect(JSON.parse(r.body)).toEqual({ source_branch: "feature/x-1_a", target_branch: "main", title: "Add x", description: create.description });
    });

    test("mr_create on GitHub POSTs pulls with head/base/body; Enterprise uses /api/v3", () => {
        const r = ok(prepareCodeHostRequest("https://ghe.example.com/org/repo.git", ghe, create));
        expect(r.steps[0].command).toContain("-X POST");
        expect(r.steps[0].command).toContain("'https://ghe.example.com/api/v3/repos/org/repo/pulls'");
        expect(JSON.parse(r.body)).toEqual({ head: "feature/x-1_a", base: "main", title: "Add x", body: create.description });
    });

    test("mr_create without a description sends an empty one", () => {
        const r = ok(prepareCodeHostRequest("git@github.com:o/r.git", github, { ...create, description: undefined }));
        expect(JSON.parse(r.body).body).toBe("");
    });

    test("mr_get GETs the merge request / pull request without a body", () => {
        const gl = ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, { action: "mr_get", mr_number: 12 }));
        expect(gl.steps[0].command).toContain("-X GET");
        expect(gl.steps[0].command).toContain(glUrl("/projects/g%2Fp/merge_requests/12"));
        expect(gl.steps[0].command).not.toContain("--data-binary");
        expect(gl.body).toBe("");
        expect(gl.bodyChunks).toEqual([]);
        const gh = ok(prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "mr_get", mr_number: 12 }));
        expect(gh.steps[0].command).toContain("'https://api.github.com/repos/o/r/pulls/12'");
    });

    test("mr_comments on GitLab is one discussions request, one page of 100", () => {
        const r = ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, { action: "mr_comments", mr_number: 3, page: 2 }));
        expect(r.steps.map((s) => s.key)).toEqual(["discussions"]);
        expect(r.steps[0].command).toContain(glUrl("/projects/g%2Fp/merge_requests/3/discussions?per_page=100&page=2"));
    });

    test("mr_comments on GitHub runs three sequential requests, page defaults to 1", () => {
        const r = ok(prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "mr_comments", mr_number: 3 }));
        expect(r.steps.map((s) => s.key)).toEqual(["issue_comments", "review_comments", "reviews"]);
        expect(r.steps[0].command).toContain("'https://api.github.com/repos/o/r/issues/3/comments?per_page=100&page=1'");
        expect(r.steps[1].command).toContain("'https://api.github.com/repos/o/r/pulls/3/comments?per_page=100&page=1'");
        expect(r.steps[2].command).toContain("'https://api.github.com/repos/o/r/pulls/3/reviews?per_page=100&page=1'");
        for (const step of r.steps) expect(step.command).toContain("--max-time 30");
    });

    test("whoami GETs /user on both providers", () => {
        const gl = ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, { action: "whoami" }));
        expect(gl.steps[0].command).toContain(glUrl("/user"));
        const gh = ok(prepareCodeHostRequest("https://ghe.example.com/o/r", ghe, { action: "whoami" }));
        expect(gh.steps[0].command).toContain("'https://ghe.example.com/api/v3/user'");
    });

    test("author_permission is a bodyless GET: GitHub by username, GitLab by user_id", () => {
        const gh = ok(prepareCodeHostRequest("https://ghe.example.com/o/r", ghe, { action: "author_permission", username: "dependabot[bot]" }));
        expect(gh.steps[0].command).toContain("-X GET");
        expect(gh.steps[0].command).toContain("'https://ghe.example.com/api/v3/repos/o/r/collaborators/dependabot%5Bbot%5D/permission'");
        const gl = ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, { action: "author_permission", user_id: 42 }));
        expect(gl.steps[0].command).toContain("-X GET");
        expect(gl.steps[0].command).toContain(glUrl("/projects/g%2Fp/members/all/42"));
        for (const r of [gh, gl]) {
            expect(r.body).toBe("");
            expect(r.steps[0].command).not.toContain("--data-binary");
            expect(r.steps[0].command).not.toContain("secret");
        }
        for (const username of [undefined, "", "a/b", "../x", "a b", "-x", "a?b=1", "a".repeat(101)]) {
            expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "author_permission", username })).toEqual({ error: expect.stringContaining("username must match") });
        }
        for (const user_id of [undefined, 0, -1, 1.5, Number.NaN, "7/../8" as unknown as number]) {
            expect(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, { action: "author_permission", user_id })).toEqual({ error: "user_id must be a positive integer" });
        }
    });

    test.each(["feature/x-1_a", "a.b", "release/1.0"])("accepts branch %p", (branch) => {
        expect("error" in prepareCodeHostRequest("git@github.com:o/r.git", github, { ...create, source_branch: branch })).toBe(false);
        expect("error" in prepareCodeHostRequest("git@github.com:o/r.git", github, { ...create, target_branch: branch })).toBe(false);
    });

    test.each(["-x", "a..b", "x.lock", "a b", "", "a".repeat(201), "a;rm", "a$(id)"])("rejects branch %p", (branch) => {
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { ...create, source_branch: branch }))
            .toEqual({ error: expect.stringContaining("source_branch must match") });
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { ...create, target_branch: branch }))
            .toEqual({ error: expect.stringContaining("target_branch must match") });
    });

    test("title is required and limited to 255 characters; description to 64 KiB", () => {
        const at = (extra: Partial<CodeHostParams>) => prepareCodeHostRequest("git@github.com:o/r.git", github, { ...create, ...extra });
        expect("error" in at({ title: "t".repeat(MAX_CODE_HOST_TITLE_CHARS) })).toBe(false);
        expect(at({ title: "t".repeat(MAX_CODE_HOST_TITLE_CHARS + 1) })).toEqual({ error: "title exceeds 255 characters" });
        // Non-BMP characters count once: 255 emoji are 510 UTF-16 units.
        expect("error" in at({ title: "😀".repeat(MAX_CODE_HOST_TITLE_CHARS) })).toBe(false);
        expect(at({ title: "😀".repeat(MAX_CODE_HOST_TITLE_CHARS + 1) })).toEqual({ error: "title exceeds 255 characters" });
        expect(at({ title: "  " })).toEqual({ error: expect.stringContaining("title is required") });
        expect("error" in at({ description: "a".repeat(MAX_CODE_HOST_BODY_BYTES) })).toBe(false);
        expect(at({ description: "a".repeat(MAX_CODE_HOST_BODY_BYTES + 1) })).toEqual({ error: "description exceeds 65536 bytes" });
    });

    test.each([undefined, 0, -1, 1.5, Number.NaN])("mr_get and mr_comments reject mr_number %p", (n) => {
        for (const action of ["mr_get", "mr_comments"] as const) {
            expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { action, mr_number: n })).toEqual({ error: "mr_number must be a positive integer" });
        }
    });

    test("mr_comments rejects an invalid page", () => {
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "mr_comments", mr_number: 1, page: 0 })).toEqual({ error: "page must be a positive integer" });
    });

    test("issue actions still require issue_number when it is omitted", () => {
        expect(prepareCodeHostRequest("git@github.com:o/r.git", github, { action: "issue_close" })).toEqual({ error: "issue_number must be a positive integer" });
    });
});

describe("project integration allowed calls", () => {
    // The steuer-aim style rules: create, close and comment on project 82's issues.
    const allow = [
        { method: "POST", path: "/api/v4/projects/82/issues" },
        { method: "PUT", path: "/api/v4/projects/82/issues/*" },
        { method: "POST", path: "/api/v4/projects/82/issues/*/notes" },
    ];

    test("GitLab rules match only the request addressed by the looked-up numeric project id", () => {
        const lookup = ok(prepareGitlabProjectLookup("ssh://git@gitlab.example.com:31022/g/p.git", gitlab));
        expect(lookup.steps).toEqual([expect.objectContaining({ method: "GET", path: "/api/v4/projects/g%2Fp" })]);
        expect(lookup.steps[0].command).not.toContain("secret");

        for (const params of [comment, close]) {
            const byId = ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, params, 82));
            expect(byId.steps[0].command).toContain("'https://gitlab.example.com/api/v4/projects/82/issues/7");
            expect(codeHostRequestAllowed(byId, allow)).toBe(true);
            // The encoded path spelling, another project, or a rule left out never matches.
            expect(codeHostRequestAllowed(ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, params)), allow)).toBe(false);
            expect(codeHostRequestAllowed(ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, params, 83)), allow)).toBe(false);
        }
        const closeOnly = allow.slice(0, 2);
        expect(codeHostRequestAllowed(ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, comment, 82)), closeOnly)).toBe(false);
        expect(codeHostRequestAllowed(ok(prepareCodeHostRequest("https://gitlab.example.com/g/p", gitlab, { action: "mr_create", source_branch: "a", target_branch: "b", title: "t" }, 82)), allow)).toBe(false);
    });
});
