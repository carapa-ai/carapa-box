import { shellQuote } from "./utils.js";
// @ts-ignore -- shared with the standalone relay
import { allowRuleMatches } from "../egress-proxy/api-relay/provider-account-config.mjs";
import { GITHUB_HEADERS, GITLAB_HEADERS, issueConfigFor, type IssueConfig, type IssueProvider } from "./issues.js";

export type CodeHostAction = "issue_comment" | "issue_close" | "mr_create" | "mr_get" | "mr_comments" | "whoami" | "author_permission";

export const CODE_HOST_ACTIONS: [CodeHostAction, ...CodeHostAction[]] = ["issue_comment", "issue_close", "mr_create", "mr_get", "mr_comments", "whoami", "author_permission"];
export const MAX_CODE_HOST_BODY_BYTES = 64 * 1024;
export const MAX_CODE_HOST_TITLE_CHARS = 255;
// GitHub and GitLab logins: alphanumerics, "_", "-", "." and an optional GitHub "[bot]" suffix.
const FORGE_LOGIN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(\[bot\])?$/;
const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,200}$/;
export const CODE_HOST_TIMEOUT_SECONDS = 30;
// Docker reads an --env-file line with a 64 KiB limit and JSON escaping can grow a
// 64 KiB body several times over, so the JSON goes in chunks of at most
// 16000 UTF-16 units (<= 48000 UTF-8 bytes) per env variable.
const BODY_CHUNK_UNITS = 16000;

export interface CodeHostParams {
    action: CodeHostAction;
    issue_number?: number;
    /** Merge/pull request number (`mr_get`, `mr_comments`). */
    mr_number?: number;
    body?: string;
    source_branch?: string;
    target_branch?: string;
    title?: string;
    description?: string;
    /** `mr_comments` page, default 1. */
    page?: number;
    /** Login to look up (`author_permission` on GitHub). */
    username?: string;
    /** Numeric user id (`author_permission` on GitLab). */
    user_id?: number;
}

/** One curl run. A request with several steps runs them in order inside one container. */
export interface CodeHostStep {
    /** Names the sub-request in `mr_comments` results and errors; null for a single request. */
    key: string | null;
    /** Shell command for `sh -c`; reads `$ISSUE_TOKEN` and `$CODE_HOST_BODY_<n>` from the container env. */
    command: string;
    /** HTTP method and API path (below the account's API base), for matching a project integration's allowed calls. */
    method: string;
    path: string;
}

export interface CodeHostRequest {
    config: IssueConfig;
    /** The curl runs, in order. Each gets its own 30 s timeout. */
    steps: CodeHostStep[];
    /** JSON request body ("" when the action has none). Goes into the 0600 env file, never onto a command line. */
    body: string;
    /** `body` split into the `CODE_HOST_BODY_<n>` env-file values, in order. */
    bodyChunks: string[];
}

function chunkBody(body: string): string[] {
    const chunks: string[] = [];
    for (let i = 0; i < body.length;) {
        let end = Math.min(i + BODY_CHUNK_UNITS, body.length);
        // Never split a surrogate pair.
        if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
        chunks.push(body.slice(i, end));
        i = end;
    }
    return chunks;
}

/** Env-file lines for a prepared request: the token and the body chunks. */
export function codeHostEnvFile(request: CodeHostRequest): string {
    return [`ISSUE_TOKEN=${request.config.token}`, ...request.bodyChunks.map((chunk, i) => `CODE_HOST_BODY_${i}=${chunk}`)].join("\n") + "\n";
}

function positiveInteger(value: unknown, name: string): string | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? null : `${name} must be a positive integer`;
}

function validateBranch(value: unknown, name: string): string | null {
    if (typeof value !== "string" || !BRANCH_NAME.test(value) || value.includes("..") || value.startsWith("-") || value.endsWith(".lock")) {
        return `${name} must match ${BRANCH_NAME.source}, with no "..", no leading "-" and no trailing ".lock"`;
    }
    return null;
}

function validateText(value: unknown, name: string, required: boolean): string | null {
    if (typeof value !== "string" || value.trim() === "") return required ? `${name} is required for this action` : null;
    return Buffer.byteLength(value) > MAX_CODE_HOST_BODY_BYTES ? `${name} exceeds ${MAX_CODE_HOST_BODY_BYTES} bytes` : null;
}

export function validateCodeHostParams(params: CodeHostParams): string | null {
    switch (params.action) {
        case "issue_close":
            return positiveInteger(params.issue_number, "issue_number");
        case "issue_comment":
            return positiveInteger(params.issue_number, "issue_number") ?? validateText(params.body, "body", true);
        case "mr_get":
            return positiveInteger(params.mr_number, "mr_number");
        case "mr_comments":
            return positiveInteger(params.mr_number, "mr_number") ?? (params.page === undefined ? null : positiveInteger(params.page, "page"));
        case "mr_create": {
            const title = typeof params.title === "string" ? params.title.trim() : "";
            if (!title) return `title is required for action "mr_create"`;
            // Count characters (code points), not UTF-16 units: an emoji is one character.
            if ([...params.title!].length > MAX_CODE_HOST_TITLE_CHARS) return `title exceeds ${MAX_CODE_HOST_TITLE_CHARS} characters`;
            return validateBranch(params.source_branch, "source_branch")
                ?? validateBranch(params.target_branch, "target_branch")
                ?? validateText(params.description, "description", false);
        }
        case "author_permission":
            // The needed field depends on the provider; see validateAuthorPermission.
            return null;
        case "whoami":
            return null;
        default:
            return `Unsupported action: ${String(params.action)}`;
    }
}

/** `author_permission` needs a login on GitHub and a numeric user id on GitLab. */
function validateAuthorPermission(provider: IssueProvider, params: CodeHostParams): string | null {
    if (params.action !== "author_permission") return null;
    if (provider === "github") {
        return typeof params.username === "string" && FORGE_LOGIN.test(params.username)
            ? null
            : `username must match ${FORGE_LOGIN.source} for action "author_permission" on GitHub`;
    }
    return positiveInteger(params.user_id, "user_id");
}

interface Endpoint {
    key: string | null;
    method: "GET" | "POST" | "PUT" | "PATCH";
    path: string;
    /** JSON body; absent for GET. */
    payload?: Record<string, string>;
}

/** `?per_page=100&page=n` for the `mr_comments` lists. */
function pageQuery(params: CodeHostParams): string {
    return `?per_page=100&page=${params.page ?? 1}`;
}

function endpointsFor(provider: IssueProvider, repo: string, params: CodeHostParams): Endpoint[] {
    const n = params.issue_number;
    const m = params.mr_number;
    if (provider === "github") {
        const base = `/repos/${repo}`;
        switch (params.action) {
            case "issue_comment":
                return [{ key: null, method: "POST", path: `${base}/issues/${n}/comments`, payload: { body: params.body ?? "" } }];
            case "issue_close":
                return [{ key: null, method: "PATCH", path: `${base}/issues/${n}`, payload: { state: "closed" } }];
            case "mr_create":
                return [{ key: null, method: "POST", path: `${base}/pulls`, payload: { head: params.source_branch ?? "", base: params.target_branch ?? "", title: params.title ?? "", body: params.description ?? "" } }];
            case "mr_get":
                return [{ key: null, method: "GET", path: `${base}/pulls/${m}` }];
            case "mr_comments":
                return [
                    { key: "issue_comments", method: "GET", path: `${base}/issues/${m}/comments${pageQuery(params)}` },
                    { key: "review_comments", method: "GET", path: `${base}/pulls/${m}/comments${pageQuery(params)}` },
                    { key: "reviews", method: "GET", path: `${base}/pulls/${m}/reviews${pageQuery(params)}` },
                ];
            case "author_permission":
                return [{ key: null, method: "GET", path: `${base}/collaborators/${encodeURIComponent(params.username ?? "")}/permission` }];
            default:
                return [{ key: null, method: "GET", path: "/user" }];
        }
    }
    const base = `/api/v4/projects/${encodeURIComponent(repo)}`;
    switch (params.action) {
        case "issue_comment":
            return [{ key: null, method: "POST", path: `${base}/issues/${n}/notes`, payload: { body: params.body ?? "" } }];
        case "issue_close":
            return [{ key: null, method: "PUT", path: `${base}/issues/${n}`, payload: { state_event: "close" } }];
        case "mr_create":
            return [{ key: null, method: "POST", path: `${base}/merge_requests`, payload: { source_branch: params.source_branch ?? "", target_branch: params.target_branch ?? "", title: params.title ?? "", description: params.description ?? "" } }];
        case "mr_get":
            return [{ key: null, method: "GET", path: `${base}/merge_requests/${m}` }];
        case "mr_comments":
            return [{ key: "discussions", method: "GET", path: `${base}/merge_requests/${m}/discussions${pageQuery(params)}` }];
        case "author_permission":
            return [{ key: null, method: "GET", path: `${base}/members/all/${params.user_id}` }];
        default:
            return [{ key: null, method: "GET", path: "/api/v4/user" }];
    }
}

/**
 * Validate and build a write request for a Git remote. The account's server
 * must be the remote's server (`issueConfigFor`); the token and the JSON body
 * are never part of the command line.
 */
export function prepareCodeHostRequest(
    gitRepo: string,
    account: Parameters<typeof issueConfigFor>[1],
    params: CodeHostParams,
    /** GitLab only: address the project by this numeric id instead of its encoded path. */
    gitlabProjectId?: number,
): CodeHostRequest | { error: string } {
    const invalid = validateCodeHostParams(params);
    if (invalid) return { error: invalid };
    const config = issueConfigFor(gitRepo, account);
    if ("error" in config) return config;
    const invalidForProvider = validateAuthorPermission(config.provider, params);
    if (invalidForProvider) return { error: invalidForProvider };

    const repo = config.provider === "gitlab" && gitlabProjectId !== undefined ? String(gitlabProjectId) : config.repo;
    const endpoints = endpointsFor(config.provider, repo, params);
    const headers = config.provider === "github" ? `${GITHUB_HEADERS} -H "Content-Type: application/json"` : GITLAB_HEADERS;
    // Only the single-request write actions carry a body.
    const payload = endpoints[0].payload;
    const body = payload ? JSON.stringify(payload) : "";
    const bodyChunks = chunkBody(body);
    const bodyVars = bodyChunks.map((_, i) => `"$CODE_HOST_BODY_${i}"`).join(" ");
    const steps = endpoints.map(({ key, method, path }): CodeHostStep => {
        const url = shellQuote(`${config.apiUrl}${path}`);
        const curl = `curl -s -w '\\n%{http_code}' --max-time ${CODE_HOST_TIMEOUT_SECONDS} -X ${method} ${headers}`;
        // JSON.stringify escapes every newline, so the body is one env-file line.
        return { key, method, path, command: payload ? `printf '%s' ${bodyVars} | ${curl} --data-binary @- ${url}` : `${curl} ${url}` };
    });
    return { config, steps, body, bodyChunks };
}

/**
 * A GET of the GitLab project by its encoded path, with the given account,
 * to learn its numeric id: integration rules name a GitLab project by id.
 */
export function prepareGitlabProjectLookup(
    gitRepo: string,
    account: Parameters<typeof issueConfigFor>[1],
): CodeHostRequest | { error: string } {
    const config = issueConfigFor(gitRepo, account);
    if ("error" in config) return config;
    if (config.provider !== "gitlab") return { error: "Only a GitLab project has a numeric id to look up" };
    const path = `/api/v4/projects/${encodeURIComponent(config.repo)}`;
    const command = `curl -s -w '\\n%{http_code}' --max-time ${CODE_HOST_TIMEOUT_SECONDS} -X GET ${GITLAB_HEADERS} ${shellQuote(`${config.apiUrl}${path}`)}`;
    return { config, steps: [{ key: null, method: "GET", path, command }], body: "", bodyChunks: [] };
}

/** Whether a project integration's allowed calls cover every step of a request. */
export function codeHostRequestAllowed(request: CodeHostRequest, allow: { method: string; path: string }[]): boolean {
    return request.steps.every(step => allow.some(rule => allowRuleMatches(rule, step.method, step.path) as boolean));
}
