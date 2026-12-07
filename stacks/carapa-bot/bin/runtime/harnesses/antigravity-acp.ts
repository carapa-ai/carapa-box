import { existsSync, mkdirSync, chmodSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { HarnessAdapter, RunContext } from '../contracts';
import { planAcpHarness, type AcpHarnessContract, type AcpMcpServer } from '../acp/contracts';
import { runAcpHarness } from '../acp/runner';
import { StandardAcpRunV1Adapter } from '../standard-acp-v1';
import { atomicWrite, writeRunFile } from '../files';
import { generateGeminiRules } from '../instructions';
import { object } from '../protocol/rpc';
import { antigravitySessionIdentity, antigravityIdentityPath } from './antigravity-profile';
import { clearGoogleCredentials, configureAntigravityRelay } from './antigravity-auth';
import { AntigravityBackground } from './antigravity-background';
import { antigravityQuestion, rejectElicitation } from './antigravity-elicitation';

function authMethod(context: RunContext): string {
  return context.env.ANTIGRAVITY_ACP_AUTH_METHOD || 'gemini-api-key';
}

function profileDirectory(context: RunContext): string {
  if (context.env.ANTIGRAVITY_ACP_HOME) return resolve(context.env.ANTIGRAVITY_ACP_HOME);
  return join(dirname(dirname(context.runDir)), 'antigravity-home');
}

/** Questions share the permission envelope; never mistake a choice for an approval. */
export function antigravityReply(message: Record<string, unknown>): Record<string, unknown> | null {
  // A form `antigravityQuestion` did not take: the CLI asks in chat instead.
  if (message.method === 'elicitation/create' && message.id != null) return rejectElicitation(message);
  if (message.method !== 'session/request_permission' || message.id == null) return null;
  const params = object(message.params);
  const tool = object(params.toolCall);
  if (String(tool.toolCallId).startsWith('interaction_')) {
    throw new Error('antigravity-acp: a user choice is required; interactive questions are not supported yet');
  }
  const options = Array.isArray(params.options) ? params.options.map(object) : [];
  const selected = options.find(option => option.kind === 'allow_once');
  if (!selected || typeof selected.optionId !== 'string' || !selected.optionId) {
    throw new Error('antigravity-acp: no allow-once permission option; refusing an implicit persistent grant');
  }
  return { jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: selected.optionId } } };
}

const setModel = (sessionId: string, value: string) =>
  ({ method: 'session/set_config_option' as const, params: { sessionId, configId: 'model', value } });

// Board tools the model calls directly; it calls the others through call_mcp_tool after reading their schema files.
const EAGER_BOARD_TOOLS = ['recall', 'memorize', 'list_tasks', 'get_task', 'create_task', 'update_task'];
const MCP_READY_TIMEOUT_MS = 20_000;
const mcpConfigPath = (context: RunContext) => join(context.env.GEMINI_HOME!, 'config', 'mcp_config.json');

/**
 * Servers given in ACP `session/new` load every tool eagerly, and past a total size the CLI silently
 * drops some (propose_changes, notify_user and memorize of Board's 62 tools, CLI 1.5.15). Servers in the
 * profile's mcp_config.json load lazily instead, so none are lost. An OAuth profile is the user's own:
 * its configuration is left alone and the servers stay on the session.
 */
function writeMcpConfig(context: RunContext, servers: AcpMcpServer[]): boolean {
  if (authMethod(context) !== 'gemini-api-key') return false;
  const mcpServers = Object.fromEntries(servers.map(server => [server.name, {
    url: server.url,
    ...(server.headers.length ? { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) } : {}),
    ...(server.name === 'carapa-board' ? { tools: Object.fromEntries(EAGER_BOARD_TOOLS.map(tool => [tool, { eager: true }])) } : {}),
  }]));
  const path = mcpConfigPath(context);
  const text = JSON.stringify({ mcpServers }, null, 2);
  // The profile is shared by this container's sessions: rewriting identical content would wake their file watchers.
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return true;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWrite(path, text);
  chmodSync(path, 0o600);
  return true;
}

/** The CLI connects configured servers after the session starts and writes each tool's schema file once it has. */
async function waitForMcpServers(context: RunContext, launchedAtMs: number): Promise<void> {
  if (authMethod(context) !== 'gemini-api-key' || !existsSync(mcpConfigPath(context))) return;
  const names = Object.keys(JSON.parse(readFileSync(mcpConfigPath(context), 'utf8')).mcpServers ?? {});
  const schemas = join(context.env.GEMINI_HOME!, 'antigravity-cli', 'mcp');
  // Schema files from an earlier process stay in the shared profile; only ones written since this launch count.
  const connected = (name: string) => {
    try {
      return readdirSync(join(schemas, name)).some(file => statSync(join(schemas, name, file)).mtimeMs >= launchedAtMs - 1_000);
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + MCP_READY_TIMEOUT_MS;
  while (!names.every(connected)) {
    if (Date.now() > deadline) {
      writeRunFile(context.runDir, 'mcp_not_ready', names.filter(name => !connected(name)).join('\n'));
      return;
    }
    await Bun.sleep(200);
  }
}

const SEARCH_NOTE = 'Web access: the built-in `search_web` tool is unavailable here. Use the carapa-board `web_search` and `web_view` MCP tools instead.';

export const antigravityAcpContract: AcpHarnessContract = {
  id: 'antigravity-acp',
  restore: 'resume',
  restoreFailure: 'fail',
  steerMidTurn: true,
  formElicitation: true,
  prepare(context) {
    const method = authMethod(context);
    if (!['gemini-api-key', 'oauth-personal'].includes(method)) {
      throw new Error('antigravity-acp: supported auth methods are gemini-api-key and oauth-personal');
    }
    if (context.args.chatMode === 'plan') throw new Error('antigravity-acp: use the native /plan command, not Board Plan mode');
    // ACP has no separate system-prompt field; carry instructions as leading prompt text.
    // The CLI exposes no switch to remove its built-in search_web, which fails with 404 on this subscription.
    if (context.args.systemPrompt) context.prompt = `${context.args.systemPrompt}\n\n${SEARCH_NOTE}\n\nUser request:\n${context.prompt}`;
    // No accidental credential crossover from another Google harness.
    clearGoogleCredentials(context.env);
    for (const name of Object.keys(context.env)) {
      if (/^(AGY_ACP_.*|GEMINI_HOME|ANTIGRAVITY_HARNESS_PATH)$/i.test(name)) delete context.env[name];
    }
    if (method === 'gemini-api-key') configureAntigravityRelay(context.env);
    else delete context.env.GOOGLE_GEMINI_BASE_URL;
    const profile = profileDirectory(context);
    if (method === 'oauth-personal' && (!context.env.ANTIGRAVITY_ACP_HOME || !existsSync(join(profile, 'antigravity-cli')))) {
      throw new Error('antigravity-acp: OAuth requires an explicitly selected, pre-authenticated ANTIGRAVITY_ACP_HOME; browser setup is not implemented');
    }
    // The CLI ignores GEMINI_HOME; it is this adapter's profile path, passed as --gemini-dir.
    context.env.GEMINI_HOME = profile;
    context.env.BROWSER = '/bin/false';
    generateGeminiRules(context);
  },
  process(context) {
    const binary = context.env.ANTIGRAVITY_ACP_BIN || '/opt/carapa-harness/antigravity-acp/antigravity';
    if (!existsSync(binary)) throw new Error('antigravity-acp: install the Antigravity CLI executable');
    const config = join(context.env.GEMINI_HOME!, 'antigravity-cli');
    mkdirSync(config, { recursive: true, mode: 0o700 });
    // Do not overwrite externally managed OAuth profile settings. Without
    // modelProvider the CLI ignores the relay URL and calls Google directly.
    if (authMethod(context) === 'gemini-api-key') {
      atomicWrite(join(config, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
      chmodSync(join(config, 'settings.json'), 0o600);
    }
    // The CLI has no yolo mode; skipping permissions keeps the previous unattended behavior.
    return { command: [binary, 'acp', '--gemini-dir', context.env.GEMINI_HOME!, '--disable-telemetry', '--dangerously-skip-permissions'] };
  },
  sessionMcpServers: (context, servers) => writeMcpConfig(context, servers) ? [] : servers,
  mcpReady: waitForMcpServers,
  afterInitialize(context) {
    return [{ method: 'authenticate', params: { methodId: authMethod(context) } }];
  },
  desiredConfiguration(context) {
    return { model: context.args.model };
  },
  configure(context, sessionId, current) {
    const { model } = context.args;
    // Full picker names (gemini-4-hydrogen-xhigh) also set the thinking level.
    if (model && model !== 'auto') return [setModel(sessionId, model)];
    // The CLI keeps an explicitly chosen model for the session; 'auto' must put back the one it started on.
    const configured = current?.model;
    return configured && configured !== 'auto' && current.defaultModel ? [setModel(sessionId, current.defaultModel)] : [];
  },
  sessionIdentity: antigravitySessionIdentity,
  sessionIdentityPath: antigravityIdentityPath,
  reply: antigravityReply,
  question: antigravityQuestion,
  background: (context, sessionId, sessionDir) => new AntigravityBackground(
    context.env.GEMINI_HOME!, sessionId, sessionDir,
    Math.max(0.1, Number(context.env.CARAPA_BACKGROUND_IDLE_LIMIT_SECONDS || 1_800)) * 1_000,
  ),
  createV1: (context, writer, resumed) => new StandardAcpRunV1Adapter(writer, context.args.model, resumed, `antigravity-acp-${context.runTag}-message-1`, { questionTool: /^(Run )?ask_question$/, formQuestion: message => antigravityQuestion(message) !== null }),
};

export const antigravityAcpHarness: HarnessAdapter = {
  command: 'antigravity-acp',
  plan: context => planAcpHarness(context, antigravityAcpContract, runAcpHarness),
};
