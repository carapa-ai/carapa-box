import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const transcript = process.env.TEST_PROTOCOL_TRANSCRIPT!;
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
let sessionId = `native-agy-${process.pid}`;
// Like the real CLI: storage follows --gemini-dir, never GEMINI_HOME.
const geminiDir = process.argv[process.argv.indexOf('--gemini-dir') + 1];
const conversations = join(geminiDir, 'antigravity-cli', 'conversations');
mkdirSync(conversations, { recursive: true });
// Like the real CLI: configured MCP servers connect in the background, then each tool's schema file appears.
const mcpConfig = join(geminiDir, 'config', 'mcp_config.json');
const configuredMcp = existsSync(mcpConfig) ? Object.keys(JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers) : [];
const schemaDir = (name: string) => join(geminiDir, 'antigravity-cli', 'mcp', name);
setTimeout(() => {
  for (const name of configuredMcp) {
    mkdirSync(schemaDir(name), { recursive: true });
    writeFileSync(join(schemaDir(name), 'tool.json'), '{}');
  }
}, 500);
let promptId: unknown;
// Whether the current prompt sent the `ask_question` tool call together with its form request.
let withTool = false;
// The model the session runs on: the CLI default until set_config_option changes it.
let currentModel = 'gemini-default';
appendFileSync(transcript, JSON.stringify({ startup: true, pid: process.pid,
  argv: process.argv.slice(2), googleKeyPresent: !!process.env.GOOGLE_API_KEY,
  googleProjectPresent: !!process.env.GOOGLE_CLOUD_PROJECT,
  hasGeminiKey: !!process.env.GEMINI_API_KEY, geminiHome: process.env.GEMINI_HOME,
  dummyGeminiKey: process.env.GEMINI_API_KEY === 'carapa-relay-placeholder',
  endpoint: process.env.GOOGLE_GEMINI_BASE_URL, noProxy: process.env.NO_PROXY }) + '\n');
const update = (value: unknown) => send({ method: 'session/update', params: { sessionId, update: value } });
function complete() {
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: 'ok' });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished' } });
  update({ sessionUpdate: 'usage_update', inputTokens: 10, outputTokens: 2 });
  send({ id: promptId, result: { stopReason: 'end_turn' } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(transcript, JSON.stringify(request) + '\n');
  if (request.id === 'permission-1' && request.result) { complete(); continue; }
  if (request.id === 'elicit-1' && request.result && withTool) {
    // The real CLI also sent the question as an `ask_question` tool call; after the answer the turn goes on for a while.
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-call_1', title: 'Run ask_question', status: 'completed' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Thanks, continuing' } });
    setTimeout(() => send({ id: promptId, result: { stopReason: 'end_turn' } }), 1_500);
    continue;
  }
  if (request.id === 'elicit-1' && (request.result || request.error)) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: request.error ? 'asked in chat' : 'continued' } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    continue;
  }
  switch (request.method) {
    case 'initialize': send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } }); break;
    case 'authenticate': send({ id: request.id, result: {} }); break;
    case 'session/new':
      writeFileSync(join(conversations, `${sessionId}.db`), sessionId);
      send({ id: request.id, result: { sessionId, models: { currentModelId: currentModel, availableModels: [] } } }); break;
    case 'session/resume':
      if (!existsSync(join(conversations, `${request.params.sessionId}.db`))) send({ id: request.id, error: { code: -32000, message: 'Session not found in the current GEMINI_HOME' } });
      else { sessionId = request.params.sessionId; send({ id: request.id, result: {} }); }
      break;
    case 'session/set_config_option':
      if (request.params.configId === 'model') currentModel = request.params.value;
      send({ id: request.id, result: { configOptions: [] } }); break;
    case 'session/prompt': {
      promptId = request.id;
      appendFileSync(transcript, JSON.stringify({ promptMcpConnected: configuredMcp.filter(name => existsSync(schemaDir(name))) }) + '\n');
      const text = request.params.prompt[0].text;
      if (text === 'hold') break;
      if (text === 'provider-error') {
        // The real CLI (1.5.9) streams this error as assistant text, then resolves successfully.
        for (const chunk of ['\n⚠ agent executor ', 'error: generating and executing: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []\n']) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
        }
        send({ id: promptId, result: { stopReason: 'end_turn' } });
        break;
      }
      // The CLI's form request for questions: it takes no reply until answered, and a rejected one is asked in chat.
      withTool = text === 'ask-elicit' || text === 'elicit-ask';
      const askTool = { sessionUpdate: 'tool_call', toolCallId: 'tool-call_1', title: 'Run ask_question', status: 'in_progress',
        rawInput: { questions: [{ question: 'Which layout?', options: ['Rows', 'Columns'], is_multi_select: false }] } };
      if (withTool) {
        if (text === 'ask-elicit') update(askTool);
        send({ jsonrpc: '2.0', id: 'elicit-1', method: 'elicitation/create', params: {
          mode: 'form', message: 'Questions', requestedSchema: { type: 'object', required: ['layout'], properties: {
            layout: { type: 'string', title: 'Which layout?', oneOf: [{ const: 'rows', title: 'Rows' }, { const: 'cols', title: 'Columns' }] },
          } },
        } });
        if (text === 'elicit-ask') update(askTool);
        break;
      }
      if (text === 'elicit' || text === 'elicit-url') {
        send({ jsonrpc: '2.0', id: 'elicit-1', method: 'elicitation/create', params: text === 'elicit' ? {
          mode: 'form', message: 'Questions', requestedSchema: { type: 'object', required: ['extras'], properties: {
            layout: { type: 'string', title: 'Which layout?', oneOf: [{ const: 'rows', title: 'Rows' }, { const: 'cols', title: 'Columns' }] },
            layout_other: { type: 'string', title: 'Other' },
            extras: { type: 'array', title: 'Which extras?', items: { enum: ['tests', 'docs'] } },
          } },
        } : { mode: 'url', message: 'Sign in', url: 'https://example.com', elicitationId: 'e1' } });
        break;
      }
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'read', rawInput: { path: 'file' } });
      send({ id: 'permission-1', method: 'session/request_permission', params: {
        sessionId, toolCall: { toolCallId: text === 'question' ? 'interaction_1' : 'tool-1' },
        options: [{ kind: 'allow_always', optionId: 'persistent' }, { kind: 'allow_once', optionId: 'native-once-opaque' }],
      } });
      break;
    }
    case 'session/cancel': send({ id: promptId, result: { stopReason: 'cancelled' } }); break;
    default: send({ id: request.id, error: { code: -32601, message: 'Unknown method' } });
  }
}
