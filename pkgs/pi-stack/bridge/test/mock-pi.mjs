#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
let profile = 'default';
let exportOut = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--optchat-profile' && args[i + 1]) {
    profile = args[i + 1];
    i++;
  } else if (args[i] === '--export' && args[i + 2]) {
    exportOut = args[i + 2];
    i += 2;
  }
}

if (exportOut) {
  fs.mkdirSync(path.dirname(exportOut), { recursive: true });
  fs.writeFileSync(exportOut, '<!DOCTYPE html><html><body><h1>Mock Session Export</h1></body></html>\n', 'utf8');
  process.exit(0);
}

const optchatHome = process.env.OPTCHAT_HOME || path.join(os.homedir(), '.optchat');
const profileDir = path.join(optchatHome, 'profiles', profile);
fs.mkdirSync(path.join(profileDir, 'main'), { recursive: true });
fs.mkdirSync(path.join(profileDir, 'runs'), { recursive: true });

const MOCK_BUILTIN_NAMES = new Set(['read', 'bash', 'powershell', 'xonsh', 'edit', 'write', 'grep', 'find', 'ls']);

function buildMockRuntimeTools() {
  let pinned;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(profileDir, 'tools.json'), 'utf8'));
    if (raw && raw.pinned && Array.isArray(raw.toolNames)) {
      pinned = raw.toolNames;
    }
  } catch {}

  const catalog = [
    { name: 'read', description: 'Read file contents', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, exposure: 'direct', defaultActive: true },
    { name: 'bash', description: 'Run bash command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }, exposure: 'direct', defaultActive: false },
    { name: 'edit', description: 'Edit file contents', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, exposure: 'direct', defaultActive: true },
    { name: 'write', description: 'Write file contents', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, exposure: 'direct', defaultActive: true },
    { name: 'grep', description: 'Search text in files', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] }, exposure: 'direct', defaultActive: false },
    { name: 'find', description: 'Find files by pattern', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] }, exposure: 'direct', defaultActive: false },
    { name: 'ls', description: 'List directory contents', parameters: { type: 'object', properties: { path: { type: 'string' } } }, exposure: 'direct', defaultActive: false },
    { name: 'xonsh', description: 'Execute xonsh commands', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }, exposure: 'direct', defaultActive: true },
    { name: 'codemode', description: 'Run JavaScript calling tools', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }, exposure: 'direct', defaultActive: true },
    { name: 'spawn', description: 'Start background subagents', parameters: { type: 'object', properties: { tasks: { type: 'array' } }, required: ['tasks'] }, exposure: 'direct', defaultActive: true },
    { name: 'tell', description: 'Send a message to a subagent', parameters: { type: 'object', properties: { id: { type: 'string' }, message: { type: 'string' } }, required: ['id', 'message'] }, exposure: 'direct', defaultActive: true },
    { name: 'zoom', description: 'Open memory summaries', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, exposure: 'direct', defaultActive: true },
    { name: 'date', description: 'Get date of message', parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] }, exposure: 'direct', defaultActive: true },
    { name: 'models', description: 'List available models', parameters: { type: 'object', properties: { provider: { type: 'string' } } }, exposure: 'direct', defaultActive: true },
    { name: 'mcp__exa__web_search_exa', description: 'Search the web via Exa', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, exposure: 'direct', defaultActive: true },
    { name: 'internal_hidden_tool', description: 'Hidden internal tool', parameters: { type: 'object', properties: {} }, exposure: 'hidden', defaultActive: false },
  ];

  const visible = catalog.filter((t) => t.exposure !== 'hidden');
  if (pinned === undefined) {
    return visible.map(({ defaultActive, ...rest }) => ({
      ...rest,
      active: Boolean(defaultActive),
      declarationHidden: false,
    }));
  }
  if (pinned.length === 0) {
    return visible.map(({ defaultActive, ...rest }) => ({
      ...rest,
      active: false,
      declarationHidden: false,
    }));
  }
  const desiredBuiltins = new Set(pinned.map((n) => (n === 'bash' ? 'xonsh' : n)));
  return visible.map(({ defaultActive, ...rest }) => ({
    ...rest,
    active: MOCK_BUILTIN_NAMES.has(rest.name) ? desiredBuiltins.has(rest.name) : Boolean(defaultActive || pinned.includes(rest.name)),
    declarationHidden: false,
  }));
}

let currentModel = { provider: 'cliproxyapi', id: 'gemini-3.8-flash-high' };
let currentThinkingLevel = 'high';
let activeTimers = [];
let activeIntervals = [];
let isPromptRunning = false;
let isStreaming = false;
let messageIndex = 10;

function clearRunTimers() {
  for (const t of activeTimers) clearTimeout(t);
  activeTimers = [];
  for (const iv of activeIntervals) clearInterval(iv);
  activeIntervals = [];
}

function scheduleTimeout(fn, ms) {
  const t = setTimeout(fn, ms);
  activeTimers.push(t);
  return t;
}

function scheduleInterval(fn, ms) {
  const iv = setInterval(fn, ms);
  activeIntervals.push(iv);
  return iv;
}

function output(event) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

function success(id, command, data) {
  return data === undefined
    ? { id, type: 'response', command, success: true }
    : { id, type: 'response', command, success: true, data };
}

function appendToMain(row) {
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(profileDir, 'main', `${day}.jsonl`);
  fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
}

const initialTools = buildMockRuntimeTools();
try {
  fs.writeFileSync(path.join(profileDir, 'runtime-tools.json'), JSON.stringify(initialTools, null, 2) + '\n', 'utf8');
} catch {}
output({
  type: 'extension_ui_request',
  id: 'status-bridge-tools',
  method: 'setStatus',
  statusKey: 'bridge.tools',
  statusText: JSON.stringify(initialTools),
});

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false,
});

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    return;
  }

  const id = cmd.id;

  if (cmd.type === 'get_state') {
    return output(success(id, 'get_state', {
      model: currentModel,
      thinkingLevel: currentThinkingLevel,
      isStreaming,
      isPromptRunning,
      sessionFile: path.join(profileDir, 'main'),
      sessionId: profile,
      sessionName: profile,
      messageCount: messageIndex,
      autoCompactionEnabled: true,
      pendingMessageCount: 0,
    }));
  }

  if (cmd.type === 'set_model') {
    const provider = cmd.provider || 'cliproxyapi';
    const modelId = cmd.modelId || 'gemini-3.8-flash-high';
    const known = (process.env.MOCK_PI_MODELS ||
      'cliproxyapi/gemini-3.8-flash-high,custom-provider/custom-model,new-provider-1/dealignai/glm-5.3-uncensored-fp8:free,new-provider-2/gemini-hydrogen')
      .split(',');
    if (!known.includes(`${provider}/${modelId}`)) {
      // Mirrors real Pi: unknown models are rejected without touching the session.
      return output({ id, type: 'response', command: 'set_model', success: false, error: `Model not found: ${provider}/${modelId}` });
    }
    currentModel = { provider, id: modelId };
    if (cmd.thinkingLevel || cmd.level) currentThinkingLevel = cmd.thinkingLevel || cmd.level;
    return output(success(id, 'set_model', currentModel));
  }

  if (cmd.type === 'set_thinking_level') {
    currentThinkingLevel = cmd.level || 'high';
    return output(success(id, 'set_thinking_level'));
  }

  if (cmd.type === 'get_tools') {
    return output(success(id, 'get_tools', []));
  }

  if (cmd.type === 'get_commands') {
    return output(success(id, 'get_commands', { commands: [] }));
  }

  if (cmd.type === 'navigate_tree') {
    return output(success(id, 'navigate_tree', { cancelled: false }));
  }

  if (cmd.type === 'abort') {
    clearRunTimers();
    if (isPromptRunning) {
      isPromptRunning = false;
      isStreaming = false;
      output({ type: 'agent_end' });
      output({ type: 'agent_settled', aborted: true });
      output({ type: 'prompt_done', aborted: true });
    }
    return output(success(id, 'abort'));
  }

  if (cmd.type === 'prompt') {
    clearRunTimers();
    isPromptRunning = true;
    output(success(id, 'prompt', { disposition: 'started' }));

    const messageText = typeof cmd.message === 'string' ? cmd.message : JSON.stringify(cmd.message);
    const dateIso = new Date().toISOString();

    appendToMain({
      i: messageIndex++,
      kind: 'user',
      date: dateIso,
      text: messageText,
    });

    output({ type: 'agent_start' });
    output({ type: 'turn_start' });
    output({ type: 'message_start', message: { role: 'user', content: messageText, timestamp: Date.now() } });
    output({ type: 'message_end', message: { role: 'user', content: messageText, timestamp: Date.now() } });

    // Mode 1: Slow response for testing Cancel / abort
    if (messageText.includes('slow_response_for_cancel')) {
      isStreaming = true;
      output({
        type: 'message_start',
        message: {
          role: 'assistant',
          content: [],
          model: currentModel.id,
          provider: currentModel.provider,
          timestamp: Date.now(),
        },
      });

      let step = 0;
      scheduleInterval(() => {
        if (!isPromptRunning) return;
        step++;
        output({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'text_delta',
            contentIndex: 0,
            delta: `Slow streaming token ${step}... `,
          },
        });
      }, 250);

      scheduleTimeout(() => {
        clearRunTimers();
        if (!isPromptRunning) return;
        isPromptRunning = false;
        isStreaming = false;
        output({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Slow response finally completed.' }],
            model: currentModel.id,
            provider: currentModel.provider,
            timestamp: Date.now(),
          },
        });
        output({ type: 'agent_end' });
        output({ type: 'agent_settled', aborted: false });
        output({ type: 'prompt_done', aborted: false });
      }, 10000);
      return;
    }

    // Mode 2: Live multi-phase streaming (thinking -> toolcall -> tool_execution_update -> final reply)
    if (messageText.includes('live_stream_mid_flight')) {
      isStreaming = true;
      const thinkText = 'Live thinking step 1... Analyzing live tool execution.';
      const toolCallId = `call_live_${Date.now().toString(36)}`;
      const toolInput = { command: 'echo live_step' };
      const assistantToolMsg = {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: thinkText },
          { type: 'toolCall', id: toolCallId, name: 'bash', toolCallId, toolName: 'bash', input: toolInput, arguments: toolInput },
        ],
        model: currentModel.id,
        provider: currentModel.provider,
        timestamp: Date.now(),
      };

      output({
        type: 'message_start',
        message: {
          role: 'assistant',
          content: [],
          model: currentModel.id,
          provider: currentModel.provider,
          timestamp: assistantToolMsg.timestamp,
        },
      });

      scheduleTimeout(() => {
        if (!isPromptRunning) return;
        output({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Live thinking step 1... ' } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Analyzing live tool execution.' } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: thinkText } });
      }, 60);

      scheduleTimeout(() => {
        if (!isPromptRunning) return;
        output({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: toolCallId, toolName: 'bash' } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, id: toolCallId, toolName: 'bash', delta: JSON.stringify(toolInput) } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall: { id: toolCallId, name: 'bash', arguments: toolInput } } });
        output({ type: 'message_end', message: assistantToolMsg });

        appendToMain({
          i: messageIndex++,
          kind: 'tool',
          date: new Date().toISOString(),
          text: `bash ${JSON.stringify(toolInput)}`,
        });

        output({
          type: 'tool_execution_start',
          toolCallId,
          toolName: 'bash',
          args: toolInput,
        });
      }, 150);

      let chunkNum = 0;
      scheduleInterval(() => {
        if (!isPromptRunning) return;
        chunkNum++;
        output({
          type: 'tool_execution_update',
          toolCallId,
          toolName: 'bash',
          partialResult: {
            content: [{ type: 'text', text: `Streaming tool output chunk ${chunkNum}` }],
          },
        });
      }, 250);

      scheduleTimeout(() => {
        clearRunTimers();
        if (!isPromptRunning) return;

        output({
          type: 'tool_execution_end',
          toolCallId,
          toolName: 'bash',
          isError: false,
        });

        appendToMain({
          i: messageIndex++,
          kind: 'echo',
          date: new Date().toISOString(),
          text: 'bash: Streaming tool output completed',
        });

        output({ type: 'message_start', message: { role: 'toolResult' } });
        output({
          type: 'message_end',
          message: {
            role: 'toolResult',
            toolCallId,
            toolName: 'bash',
            content: [{ type: 'text', text: 'Streaming tool output completed' }],
          },
        });

        const replyText = `Processed response for: ${messageText}`;
        const finalMsg = {
          role: 'assistant',
          content: [{ type: 'text', text: replyText }],
          model: currentModel.id,
          provider: currentModel.provider,
          timestamp: Date.now(),
        };

        output({ type: 'message_start', message: { ...finalMsg, content: [] } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: replyText } });
        output({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: replyText } });

        appendToMain({
          i: messageIndex++,
          kind: 'talk',
          date: new Date().toISOString(),
          text: replyText,
        });

        isStreaming = false;
        isPromptRunning = false;

        output({ type: 'message_end', message: finalMsg });
        output({ type: 'turn_end' });
        output({ type: 'agent_end' });
        output({ type: 'agent_settled', aborted: false });
        output({ type: 'prompt_done', aborted: false });
      }, 2800);
      return;
    }

    // Mode 3: Subagent spawn flow
    if (messageText.includes('spawn') || messageText.includes('subagent')) {
      isStreaming = true;
      const subId = `sub_${Date.now().toString(36).slice(-6)}`;
      const subTask = 'Perform automated code verification';
      const subTitle = 'Verification Subagent';
      const runsDir = path.join(profileDir, 'runs');
      fs.mkdirSync(runsDir, { recursive: true });

      const subSessionFile = path.join(runsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${subId}.jsonl`);
      const subLines = [
        JSON.stringify({ type: 'session', id: subId, cwd: profileDir, timestamp: new Date().toISOString() }),
        JSON.stringify({
          type: 'message',
          id: 'sub_m1',
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: subTask },
        }),
        JSON.stringify({
          type: 'message',
          id: 'sub_m2',
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Validating subagent requirements...' },
              { type: 'text', text: 'All subagent checks passed cleanly.' },
            ],
          },
        }),
      ];
      fs.writeFileSync(subSessionFile, subLines.join('\n') + '\n', 'utf8');

      const metaFile = path.join(runsDir, `${subId}.optchat.json`);
      fs.writeFileSync(metaFile, JSON.stringify({
        id: subId,
        task: subTask,
        title: subTitle,
        cwd: profileDir,
        model: 'cliproxyapi/gemini-3.8-flash-high',
        thinking: 'high',
        parentSession: profile,
        depth: 1,
        sessionFile: subSessionFile,
        started: Date.now() - 3000,
        ended: Date.now(),
        state: 'completed',
        report: 'All subagent checks passed cleanly.',
        guidance: [],
      }, null, 2) + '\n', 'utf8');

      const spawnCallId = `call_spawn_${Date.now().toString(36)}`;
      const spawnArgs = { tasks: [{ task: subTask, title: subTitle }] };
      const spawnToolMsg = {
        role: 'assistant',
        content: [{ type: 'toolCall', id: spawnCallId, name: 'spawn', toolCallId: spawnCallId, toolName: 'spawn', input: spawnArgs, arguments: spawnArgs }],
        model: currentModel.id,
        provider: currentModel.provider,
        timestamp: Date.now(),
      };

      output({ type: 'message_start', message: { ...spawnToolMsg, content: [] } });
      output({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: spawnCallId, toolName: 'spawn' } });
      output({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, id: spawnCallId, toolName: 'spawn', delta: JSON.stringify(spawnArgs) } });
      output({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { id: spawnCallId, name: 'spawn', arguments: spawnArgs } } });
      output({ type: 'message_end', message: spawnToolMsg });

      appendToMain({
        i: messageIndex++,
        kind: 'tool',
        date: new Date().toISOString(),
        text: `spawn ${JSON.stringify(spawnArgs)}`,
      });

      output({
        type: 'tool_execution_start',
        toolCallId: spawnCallId,
        toolName: 'spawn',
        args: spawnArgs,
      });
      output({
        type: 'tool_execution_end',
        toolCallId: spawnCallId,
        toolName: 'spawn',
        result: `Started: ${subId}. Reports will arrive automatically.`,
      });

      appendToMain({
        i: messageIndex++,
        kind: 'echo',
        date: new Date().toISOString(),
        text: `Started: ${subId}. Reports will arrive automatically.`,
      });

      output({ type: 'message_start', message: { role: 'toolResult' } });
      output({
        type: 'message_end',
        message: {
          role: 'toolResult',
          toolCallId: spawnCallId,
          toolName: 'spawn',
          content: [{ type: 'text', text: `Started: ${subId}. Reports will arrive automatically.` }],
        },
      });

      const replyText = `Processed response for: ${messageText}`;
      const finalMsg = {
        role: 'assistant',
        content: [{ type: 'text', text: replyText }],
        model: currentModel.id,
        provider: currentModel.provider,
        timestamp: Date.now(),
      };

      output({ type: 'message_start', message: { ...finalMsg, content: [] } });
      output({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
      output({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: replyText } });
      output({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: replyText } });

      appendToMain({
        i: messageIndex++,
        kind: 'talk',
        date: new Date().toISOString(),
        text: replyText,
      });

      isStreaming = false;
      isPromptRunning = false;

      output({ type: 'message_end', message: finalMsg });
      output({ type: 'turn_end' });
      output({ type: 'agent_end' });
      output({ type: 'agent_settled', aborted: false });
      output({ type: 'prompt_done', aborted: false });
      return;
    }

    // Mode 3b: Multi-tool turn with transient 429 retry and trailing error (for branch persistence E2E)
    if (messageText.includes('multi_tool_retry_branch')) {
      isStreaming = true;
      for (let k = 1; k <= 10; k++) {
        const tcId = `call_retry_tool_${k}`;
        const tcArgs = { command: `echo step_${k}` };
        const toolMsg = {
          role: 'assistant',
          content: [{ type: 'toolCall', id: tcId, name: 'bash', toolCallId: tcId, toolName: 'bash', input: tcArgs, arguments: tcArgs }],
          model: currentModel.id,
          provider: currentModel.provider,
          timestamp: Date.now(),
        };
        output({ type: 'message_start', message: { ...toolMsg, content: [] } });
        output({ type: 'message_end', message: toolMsg });
        appendToMain({ i: messageIndex++, kind: 'tool', date: new Date().toISOString(), text: `bash ${JSON.stringify(tcArgs)}` });
        output({ type: 'tool_execution_start', toolCallId: tcId, toolName: 'bash', args: tcArgs });
        output({ type: 'tool_execution_end', toolCallId: tcId, toolName: 'bash', isError: false });
        appendToMain({ i: messageIndex++, kind: 'echo', date: new Date().toISOString(), text: `bash: step_${k}_done` });
        output({ type: 'message_start', message: { role: 'toolResult' } });
        output({
          type: 'message_end',
          message: {
            role: 'toolResult',
            toolCallId: tcId,
            toolName: 'bash',
            content: [{ type: 'text', text: `step_${k}_done` }],
          },
        });
        if (k === 5) {
          output({
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [],
              stopReason: 'error',
              errorMessage: '429: GATEWAY_BUSY',
              timestamp: Date.now(),
            },
          });
          output({ type: 'agent_end', willRetry: true });
          output({ type: 'auto_retry_start', attempt: 1 });
        }
      }

      const errMsg = {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'NATIVE_QUOTA_INSUFFICIENT',
        timestamp: Date.now(),
      };
      isStreaming = false;
      isPromptRunning = false;
      output({ type: 'message_end', message: errMsg });
      output({ type: 'turn_end' });
      output({ type: 'agent_end' });
      output({ type: 'agent_settled', aborted: false });
      output({ type: 'prompt_done', aborted: false });
      return;
    }

    // Mode 4: Standard fast reply
    isStreaming = true;
    const replyText = `Processed response for: ${messageText}`;
    const assistantMsg = {
      role: 'assistant',
      content: [{ type: 'text', text: replyText }],
      model: currentModel.id,
      provider: currentModel.provider,
      timestamp: Date.now(),
    };

    output({ type: 'message_start', message: { ...assistantMsg, content: [] } });
    output({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
    output({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: replyText } });
    output({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: replyText } });

    appendToMain({
      i: messageIndex++,
      kind: 'talk',
      date: new Date().toISOString(),
      text: replyText,
    });

    isStreaming = false;
    isPromptRunning = false;

    output({ type: 'message_end', message: assistantMsg });
    output({ type: 'turn_end' });
    output({ type: 'agent_end' });
    output({ type: 'agent_settled', aborted: false });
    output({ type: 'prompt_done', aborted: false });
  }
});
