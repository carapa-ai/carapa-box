import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HarnessAdapter, RunContext } from '../contracts';
import { planAcpHarness, type AcpHarnessContract, type AcpQuestionRequest } from '../acp/contracts';
import { runAcpHarness } from '../acp/runner';
import { atomicWrite } from '../files';
import { hostEnvValue } from '../roots';

const splitFlags = (value: string): string[] => value.split(/\s+/).filter(Boolean);

export const cursorRelayUrl = (env: NodeJS.ProcessEnv): string => hostEnvValue('http://api-relay:8080/cursor', env);

// An unsigned token the CLI only reads the expiry of; the relay's `cursor`
// route replaces it with the managed Cursor login.
const PLACEHOLDER = [{ alg: 'none', typ: 'JWT' }, { sub: 'carapa-relay', exp: 4102444800 }]
  .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.carapa-relay';

const exists = (path: string) => {
  try { lstatSync(path); return true; } catch { return false; }
};

/** Cursor reads its login and CLI settings from `$XDG_CONFIG_HOME/cursor`.
 * Write the placeholder login there with the shared settings, forcing HTTP/1.1
 * agent traffic so it stays on CURSOR_API_ENDPOINT instead of Cursor's own
 * agent hosts. The folder is also the config home of every command the agent
 * runs, so the rest of the shared ~/.config is linked in (never its cursor/). */
export function writeCursorRelayConfig(configHome: string, home: string): void {
  const dir = join(configHome, 'cursor');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shared = join(home, '.config');
  let names: string[] = [];
  try { names = readdirSync(shared); } catch { /* No shared config yet. */ }
  for (const name of names) {
    if (name !== 'cursor' && !exists(join(configHome, name))) symlinkSync(join(shared, name), join(configHome, name));
  }
  let settings: Record<string, any> = { version: 1 };
  try { settings = JSON.parse(readFileSync(join(home, '.cursor', 'cli-config.json'), 'utf8')); } catch { /* Defaults. */ }
  atomicWrite(join(dir, 'cli-config.json'), JSON.stringify({ ...settings, network: { ...settings.network, useHttp1ForAgent: true } }, null, 2));
  const auth = join(dir, 'auth.json');
  atomicWrite(auth, JSON.stringify({ accessToken: PLACEHOLDER, refreshToken: PLACEHOLDER }));
  chmodSync(auth, 0o600);
}

/** Point a Cursor CLI environment at the relay with the placeholder login. */
export function useCursorRelay(env: Record<string, string | undefined>, configHome: string): void {
  // Either would replace the placeholder and bypass the managed account.
  delete env.CURSOR_API_KEY;
  delete env.CURSOR_AUTH_TOKEN;
  writeCursorRelayConfig(configHome, env.HOME || homedir());
  env.XDG_CONFIG_HOME = configHome;
  env.CURSOR_API_ENDPOINT = cursorRelayUrl(env as NodeJS.ProcessEnv);
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const filled = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** `cursor/ask_question` as the CLI sends it: `{questions: [{id, prompt, options: [{id, label}], allowMultiple}]}`.
 * It takes option ids only, so the form offers no free text. */
export function cursorQuestion(message: Record<string, unknown>): AcpQuestionRequest | null {
  if (message.method !== 'cursor/ask_question' || message.id == null) return null;
  const asked = record(message.params).questions;
  const shown: Array<{ id: string; question: string; multiSelect: boolean; choices: Array<{ id: string; label: string }> }> = [];
  for (const value of Array.isArray(asked) ? asked : []) {
    const { id, prompt, options, allowMultiple } = record(value);
    const choices = Array.isArray(options) ? options.map(record) : [];
    // A request that cannot be shown is left to the runner, which skips it.
    if (!filled(id) || !filled(prompt) || !choices.length || !choices.every(choice => filled(choice.id) && filled(choice.label))) return null;
    shown.push({ id, question: prompt, multiSelect: allowMultiple === true, choices: choices as Array<{ id: string; label: string }> });
  }
  if (!shown.length) return null;
  const reply = (outcome: Record<string, unknown>) => ({ jsonrpc: '2.0', id: message.id, result: { outcome } });
  return {
    id: `cursor-question-${message.id}`,
    questions: shown.map(({ id, question, multiSelect, choices }) => ({ id, question, multiSelect, options: choices.map(choice => choice.label) })),
    answer: selected => reply({
      outcome: 'answered',
      answers: shown.map(({ id, question, multiSelect, choices }) => {
        const labels = selected[id] ?? [];
        if (!labels.length) throw new Error(`no answer for "${question}"`);
        if (labels.length > 1 && !multiSelect) throw new Error(`"${question}" takes one answer`);
        return {
          questionId: id,
          selectedOptionIds: labels.map(label => {
            const choice = choices.find(candidate => candidate.label === label);
            if (!choice) throw new Error(`"${label}" is not an option of "${question}"`);
            return choice.id;
          }),
        };
      }),
    }),
    cancel: () => reply({ outcome: 'cancelled' }),
  };
}

export const cursorAcpContract: AcpHarnessContract = {
  id: 'cursor-acp',
  restore: 'load',
  restoreFailure: 'new-session',
  prepare(context: RunContext) {
    // One config per conversation: runs in a conversation are serialized.
    useCursorRelay(context.env, join(dirname(dirname(context.runDir)), 'cursor-config',
      (context.args.conversationKey || context.runTag).replace(/[^A-Za-z0-9_.-]/g, '_')));
  },
  process(context) {
    const flags =
      context.env.CARAPA_CURSOR_ACP_AGENT_FLAGS ||
      context.env.CURSOR_ACP_AGENT_FLAGS ||
      '--yolo --approve-mcps';
    const command = ['agent', ...splitFlags(flags), '--workspace', context.cwd];
    if (context.args.model) command.push('--model', context.args.model);
    command.push('acp');
    return { command };
  },
  // The model is a launch flag only; a warm process keeps the old one.
  launchIdentity: (context) => JSON.stringify([context.args.model]),
  question: cursorQuestion,
  afterInitialize() {
    return [{ method: 'authenticate', params: { methodId: 'cursor_login' }, optional: true }];
  },
};

export const cursorAcpHarness: HarnessAdapter = {
  command: 'cursor-acp',
  plan: (context) => planAcpHarness(context, cursorAcpContract, runAcpHarness),
};
