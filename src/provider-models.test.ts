import { expect, test } from 'bun:test';
import { fetchAccountModels, keyModelHeaders } from './provider-models.js';

const respond = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;

test('Codex and Claude lists drop hidden helpers and keep the limits each provider reports', async () => {
  const codex = await fetchAccountModels('codex', {}, respond({ models: [
    { slug: 'gpt-6-luna', visibility: 'list', context_window: 272000, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }],
      default_reasoning_level: 'medium', input_modalities: ['text', 'image'], minimal_client_version: '0.155.0' },
    { slug: 'codex-auto-review', visibility: 'hide' }] }));
  expect('models' in codex && codex.models).toEqual([{ id: 'gpt-6-luna', contextSize: 272000, reasoning: ['low', 'max'],
    defaultReasoning: 'medium', inputs: ['text', 'image'], minClientVersion: '0.155.0' }]);
  const allEfforts = {
    high: { supported: true }, low: { supported: true }, max: { supported: true },
    medium: { supported: true }, supported: true, xhigh: { supported: true } };
  const claude = await fetchAccountModels('anthropic', {}, respond({ data: [
    { id: 'claude-fable-5-2', display_name: 'Claude Fable 5.2', max_input_tokens: 1000000, max_tokens: 128000, capabilities: { effort: allEfforts } },
    { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_input_tokens: 1000000, max_tokens: 128000, capabilities: { effort: allEfforts } },
    { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', max_input_tokens: 1000000, max_tokens: 128000, capabilities: { effort: allEfforts } },
    { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', max_input_tokens: 1000000, max_tokens: 128000, capabilities: { effort: allEfforts } },
    { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', capabilities: { effort: {
      high: { supported: true }, low: { supported: true }, max: { supported: true },
      medium: { supported: true }, supported: true, xhigh: null } } },
    { id: 'claude-legacy-1', display_name: 'Claude Legacy', capabilities: { effort: { supported: false, low: { supported: true } } } },
    { id: 'claude-unknown-9', display_name: 'Claude Unknown' },
    { id: 'claude-malformed', display_name: 'Claude Malformed', capabilities: { effort: 'high' } }] }));
  const fullReasoning = ['low', 'medium', 'high', 'xhigh', 'max'];
  expect('models' in claude && claude.models).toEqual([
    { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextSize: 1000000, maxOutputTokens: 128000, reasoning: fullReasoning },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextSize: 1000000, maxOutputTokens: 128000, reasoning: fullReasoning },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextSize: 1000000, maxOutputTokens: 128000, reasoning: fullReasoning },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextSize: 1000000, maxOutputTokens: 128000, reasoning: fullReasoning },
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', reasoning: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-legacy-1', name: 'Claude Legacy' },
    { id: 'claude-unknown-9', name: 'Claude Unknown' },
    { id: 'claude-malformed', name: 'Claude Malformed' }]);
});

test('Antigravity hides helper models and calls only native backends', async () => {
  let called = '';
  const request = (async (url: string) => { called = url; return new Response(JSON.stringify({ models: {
    'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', maxTokens: 1048576, supportsImages: true },
    'gemini-3.1-flash-lite': { displayName: 'Gemini 3.1 Flash Lite' },
    'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)' },
    'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)' },
    'gemini-3.8-flash-tiered': { maxTokens: 1048576 },
    chat_20706: { displayName: 'helper' }, internal: { displayName: 'x', isInternal: true } } })); }) as unknown as typeof fetch;
  const result = await fetchAccountModels('antigravity', {}, request, { project_id: 'p', relayEndpoint: 'daily-cloudcode-pa.googleapis.com' });
  expect('models' in result && result.models).toEqual([
    { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)', contextSize: 1048576, inputs: ['text', 'image'] },
    { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
    { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
    { id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' }]);
  expect(called).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels');
  const stored = await fetchAccountModels('antigravity', {}, request, { project_id: 'p', relayEndpoint: 'evil.example' });
  expect('error' in stored).toBe(true);
});

test('Anthropic API models send the key and optional workspace header and parse the baseline shape', async () => {
  let seen: { url: string; headers: Record<string, string> } | undefined;
  const request = (async (url: string, init?: RequestInit) => {
    seen = { url, headers: init?.headers as Record<string, string> };
    return new Response(JSON.stringify({ data: [
      { type: 'model', id: 'claude-fable-5-2', display_name: 'Claude Fable 5.2', max_input_tokens: 1000000, max_tokens: 128000,
        capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: true } } } }] }));
  }) as unknown as typeof fetch;
  const headers = keyModelHeaders('anthropic-api', 'sk-ant-secret-key', 'wrkspc_Test123')!;
  const result = await fetchAccountModels('anthropic-api', headers, request);
  expect(seen?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
  expect(seen?.headers).toMatchObject({ 'x-api-key': 'sk-ant-secret-key', 'anthropic-version': '2023-06-01', 'anthropic-workspace-id': 'wrkspc_Test123' });
  expect('models' in result && result.models).toEqual([
    { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextSize: 1000000, maxOutputTokens: 128000, reasoning: ['low', 'high'] }]);
  const unauthorized = (async () => new Response('invalid sk-ant-secret-key', { status: 401 })) as unknown as typeof fetch;
  const failed = await fetchAccountModels('anthropic-api', headers, unauthorized);
  expect(failed).toEqual({ error: 'Provider returned 401', fetchedAt: expect.any(Number) });
  expect(JSON.stringify(failed)).not.toContain('sk-ant-secret-key');
});

test('OpenAI API models keep chat prefixes and drop non-chat ids', async () => {
  let seen: { url: string; headers: Record<string, string> } | undefined;
  const request = (async (url: string, init?: RequestInit) => {
    seen = { url, headers: init?.headers as Record<string, string> };
    return new Response(JSON.stringify({ object: 'list', data: [
      { id: 'gpt-4o', object: 'model', owned_by: 'openai' },
      { id: 'chatgpt-4o-latest', object: 'model', owned_by: 'openai' },
      { id: 'o3-mini', object: 'model', owned_by: 'openai' },
      { id: 'text-embedding-3-large', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-audio-preview', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-realtime-preview', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-transcribe', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-mini-tts', object: 'model', owned_by: 'openai' },
      { id: 'gpt-image-1', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-search-preview', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-moderation', object: 'model', owned_by: 'openai' },
      { id: 'gpt-3.5-turbo-instruct', object: 'model', owned_by: 'openai' },
      { id: 'omni-moderation-latest', object: 'model', owned_by: 'openai' },
      { id: 'dall-e-3', object: 'model', owned_by: 'openai' }] }));
  }) as unknown as typeof fetch;
  const result = await fetchAccountModels('openai', keyModelHeaders('openai', 'sk-openai-secret')!, request);
  expect(seen?.url).toBe('https://api.openai.com/v1/models');
  expect(seen?.headers).toMatchObject({ authorization: 'Bearer sk-openai-secret' });
  expect('models' in result && result.models).toEqual([{ id: 'gpt-4o' }, { id: 'chatgpt-4o-latest' }, { id: 'o3-mini' }]);
});

test('Mistral API models keep only chat-capable -latest aliases with limits and vision', async () => {
  let seen: { url: string; headers: Record<string, string> } | undefined;
  const request = (async (url: string, init?: RequestInit) => {
    seen = { url, headers: init?.headers as Record<string, string> };
    return new Response(JSON.stringify({ object: 'list', data: [
      { id: 'pixtral-large-latest', name: 'Pixtral Large', max_context_length: 131072,
        capabilities: { completion_chat: true, function_calling: true, vision: true }, aliases: ['pixtral-large-2411'] },
      { id: 'mistral-small-latest', max_context_length: 32768,
        capabilities: { completion_chat: true, vision: false } },
      { id: 'codestral-2508', name: 'Codestral', max_context_length: 256000,
        capabilities: { completion_chat: true, function_calling: true, vision: false } },
      { id: 'mistral-embed-latest', name: 'Mistral Embed', max_context_length: 8192,
        capabilities: { completion_chat: false, vision: false } }] }));
  }) as unknown as typeof fetch;
  const result = await fetchAccountModels('mistral-eu', keyModelHeaders('mistral-eu', 'mistral-secret')!, request);
  expect(seen?.url).toBe('https://api.eu.mistral.ai/v1/models');
  expect(seen?.headers).toMatchObject({ authorization: 'Bearer mistral-secret' });
  expect('models' in result && result.models).toEqual([
    { id: 'pixtral-large-latest', name: 'Pixtral Large', contextSize: 131072, inputs: ['text', 'image'] },
    { id: 'mistral-small-latest', contextSize: 32768 }]);
});

test('Gemini API models send the key header and keep only Gemini chat models', async () => {
  let seen: { url: string; headers: Record<string, string> } | undefined;
  const request = (async (url: string, init?: RequestInit) => {
    seen = { url, headers: init?.headers as Record<string, string> };
    return new Response(JSON.stringify({ models: [
      { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', inputTokenLimit: 1048576, outputTokenLimit: 65536,
        supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/gemini-3.8-flash-preview-tts', displayName: 'TTS', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash-image', displayName: 'Image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-nano-banana-2.1', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-002', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemma-4-31b-it', supportedGenerationMethods: ['generateContent'] }] }));
  }) as unknown as typeof fetch;
  const result = await fetchAccountModels('google', keyModelHeaders('google', 'gemini-secret')!, request);
  expect(seen?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
  expect(seen?.headers).toMatchObject({ 'x-goog-api-key': 'gemini-secret' });
  expect('models' in result && result.models).toEqual([{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash',
    contextSize: 1048576, maxOutputTokens: 65536, inputs: ['text', 'image'] }]);
});
