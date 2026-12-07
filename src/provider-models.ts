// Read-only model lists for managed provider accounts, from the endpoints each
// vendor's own CLI uses. They are undocumented, so parsing is tolerant; Board
// combines them with the models each harness reports.
import { antigravityModelsRequest, providerJson } from './provider-usage.js';

type DiscoveredModel = {
  id: string; name?: string; contextSize?: number; maxOutputTokens?: number;
  reasoning?: string[]; defaultReasoning?: string; inputs?: string[];
  /** Oldest harness client the provider serves this model to. */
  minClientVersion?: string;
};
export type AccountModels = { models: DiscoveredModel[]; fetchedAt: number } | { error: string; fetchedAt: number };

const count = (value: unknown) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const texts = (value: unknown) => Array.isArray(value) ? value.filter(text) : undefined;
const compact = (model: DiscoveredModel) =>
  Object.fromEntries(Object.entries(model).filter(([, v]) => v !== undefined)) as DiscoveredModel;

// https://platform.claude.com/docs/en/api/models-list reports effort levels under capabilities.effort.
const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
function anthropicReasoning(capabilities: unknown): string[] | undefined {
  if (!capabilities || typeof capabilities !== 'object') return undefined;
  const effort = (capabilities as Record<string, unknown>).effort;
  if (!effort || typeof effort !== 'object' || (effort as Record<string, unknown>).supported !== true) return undefined;
  const levels = ANTHROPIC_EFFORTS.filter(level => {
    const entry = (effort as Record<string, unknown>)[level];
    return typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).supported === true;
  });
  return levels.length ? levels : undefined;
}

function parseAnthropicModels(body: any): DiscoveredModel[] {
  return (Array.isArray(body?.data) ? body.data : []).flatMap((m: any) => !text(m?.id) ? [] : [compact({
    id: m.id, name: text(m.display_name), contextSize: count(m.max_input_tokens), maxOutputTokens: count(m.max_tokens),
    reasoning: anthropicReasoning(m.capabilities) })]);
}

// Hidden entries are Codex's own helpers (auto review, reserve capacity).
function parseCodexModels(body: any): DiscoveredModel[] {
  return (Array.isArray(body?.models) ? body.models : []).flatMap((m: any) => !text(m?.slug) || m.visibility === 'hide' ? [] : [compact({
    id: m.slug, name: text(m.display_name), contextSize: count(m.context_window),
    reasoning: texts(Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map((r: any) => r?.effort) : undefined),
    defaultReasoning: text(m.default_reasoning_level), inputs: texts(m.input_modalities),
    minClientVersion: text(m.minimal_client_version) })]);
}

// Unnamed and chat_*/tab_* entries are the backend's internal helper models.
function parseAntigravityModels(body: any): DiscoveredModel[] {
  return Object.entries<any>(body?.models ?? {}).flatMap(([id, m]) =>
    !text(m?.displayName) || m.isInternal || /^(chat|tab)_/.test(id) ? [] : [compact({
      id, name: m.displayName, contextSize: count(m.maxTokens), maxOutputTokens: count(m.maxOutputTokens),
      inputs: m.supportsImages ? ['text', 'image'] : undefined })]);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const OPENAI_CHAT_ID = /^(gpt-|chatgpt-|o\d)/;
const OPENAI_NON_CHAT_ID = /embedding|audio|realtime|transcribe|tts|image|search|moderation|instruct/;

function parseOpenAiModels(body: unknown): DiscoveredModel[] {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  return data.flatMap(entry => {
    const id = isRecord(entry) ? text(entry.id) : undefined;
    return id && OPENAI_CHAT_ID.test(id) && !OPENAI_NON_CHAT_ID.test(id) ? [{ id }] : [];
  });
}

function parseMistralModels(body: unknown): DiscoveredModel[] {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  return data.flatMap(entry => {
    if (!isRecord(entry)) return [];
    const id = text(entry.id);
    const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
    if (!id || !id.endsWith('-latest') || capabilities?.completion_chat !== true) return [];
    return [compact({
      id,
      name: text(entry.name),
      contextSize: count(entry.max_context_length),
      inputs: capabilities.vision === true ? ['text', 'image'] : undefined,
    })];
  });
}

// Gemini API (https://ai.google.dev/api/models#method:-models.list): ids come as
// "models/<id>". Keep Gemini chat models; drop speech, image, live-audio and
// other single-purpose variants (Nano Banana, Omni, Transcribe) that also answer generateContent.
const GEMINI_NON_CHAT_ID = /tts|image|banana|audio|live|transcribe|omni|embedding|robotics|computer-use/;
function parseGeminiModels(body: unknown): DiscoveredModel[] {
  const models = isRecord(body) && Array.isArray(body.models) ? body.models : [];
  return models.flatMap(entry => {
    if (!isRecord(entry)) return [];
    const id = text(entry.name)?.replace(/^models\//, '');
    const methods = texts(entry.supportedGenerationMethods);
    if (!id || !id.startsWith('gemini-') || GEMINI_NON_CHAT_ID.test(id) || !methods?.includes('generateContent')) return [];
    return [compact({ id, name: text(entry.displayName), contextSize: count(entry.inputTokenLimit),
      maxOutputTokens: count(entry.outputTokenLimit), inputs: ['text', 'image'] })];
  });
}

/** API-key providers whose model lists Box queries directly. */
export const KEY_MODEL_PROVIDERS = new Set(['anthropic-api', 'openai', 'mistral-eu', 'google']);

/** Auth headers for an API-key account in `KEY_MODEL_PROVIDERS`, matching the key check. */
export function keyModelHeaders(provider: string, key: string, workspaceId?: string): Record<string, string> | undefined {
  if (provider === 'anthropic-api') {
    return { 'x-api-key': key, ...(workspaceId ? { 'anthropic-workspace-id': workspaceId } : {}) };
  }
  if (provider === 'openai' || provider === 'mistral-eu') {
    return { authorization: `Bearer ${key}` };
  }
  if (provider === 'google') return { 'x-goog-api-key': key };
  return undefined;
}

type Spec = { url: string; init?: RequestInit; headers?: Record<string, string>; parse: (body: any) => DiscoveredModel[] };
function specFor(provider: string, credential: any): Spec | undefined {
  if (provider === 'anthropic' || provider === 'anthropic-api') return { url: 'https://api.anthropic.com/v1/models?limit=1000',
    headers: { 'anthropic-version': '2023-06-01' }, parse: parseAnthropicModels };
  if (provider === 'openai') return { url: 'https://api.openai.com/v1/models', parse: parseOpenAiModels };
  if (provider === 'mistral-eu') return { url: 'https://api.eu.mistral.ai/v1/models', parse: parseMistralModels };
  if (provider === 'google') return { url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', parse: parseGeminiModels };
  // Codex omits models newer than the client; ask as the newest client and
  // report each model's minimum version instead.
  if (provider === 'codex') return { url: 'https://chatgpt.com/backend-api/codex/models?client_version=999.0.0', parse: parseCodexModels };
  if (provider === 'antigravity') {
    const call = antigravityModelsRequest(credential);
    return call && { ...call, parse: parseAntigravityModels };
  }
}

export async function fetchAccountModels(provider: string, headers: Record<string, string>, request: typeof fetch = fetch,
  credential?: any, proxy = process.env.PROVIDER_USAGE_PROXY): Promise<AccountModels> {
  const fetchedAt = Date.now();
  const spec = specFor(provider, credential);
  // Grok and Muse report their models through their harness instead.
  if (!spec) return { error: provider === 'antigravity' ? 'Antigravity onboarding is incomplete' : 'Model list is not available for this provider', fetchedAt };
  try {
    const { status, body } = await providerJson(spec.url, spec.init, { ...headers, ...spec.headers }, request, proxy);
    if (!body) return { error: `Provider returned ${status}`, fetchedAt };
    const models = spec.parse(body);
    return models.length ? { models, fetchedAt } : { error: 'Provider returned no models', fetchedAt };
  } catch { return { error: 'Model lookup failed', fetchedAt }; }
}
