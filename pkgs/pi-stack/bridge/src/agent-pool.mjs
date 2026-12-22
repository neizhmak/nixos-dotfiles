import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { config, getProfilesDir } from './config.mjs';
import { bumpSessionListVersion } from './state-versions.mjs';
import {
  getSubagentRunInfo,
  hasUnsettledSubagents,
  getRunningSubagentIds,
  getProfilesWithActiveSubagents,
} from './subagents.mjs';
import {
  getProfileCwd,
  getProfileRuntimeTools,
  getProfileSystemPrompt,
  getProfileToolNames,
  getProfileToolsPinnedMtime,
  setProfileToolNames,
  readProfileModelConfig,
  syncModelAndCompactor,
  readBranchState,
  writeBranchState,
  navigateProfileTree,
  addBranchEntry,
  forkProfile,
  renameProfile,
  getProfileTranscript,
  getSessionStats,
  takeMatchingToolCall,
  IMAGE_REF_REGEX,
  PI_IMAGE_NOTE_REGEX,
} from './profiles.mjs';

export const CORE_TOOLS = [
  {
    name: 'read',
    description: 'Read the contents of a file (text or image) with pagination.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to read' },
        offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
        limit: { type: 'number', description: 'Maximum number of lines to read' },
      },
      required: ['path'],
    },
  },
  {
    name: 'bash',
    description: 'Execute a command in workspace shell and return output.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        timeout: { type: 'number', description: 'Timeout in seconds' },
      },
      required: ['command'],
    },
  },
  {
    name: 'edit',
    description: 'Edit a single file using exact text replacement.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to edit' },
        edits: {
          type: 'array',
          description: 'One or more targeted replacements',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string', description: 'Exact text to replace' },
              newText: { type: 'string', description: 'Replacement text' },
            },
            required: ['oldText', 'newText'],
          },
        },
      },
      required: ['path', 'edits'],
    },
  },
  {
    name: 'write',
    description: 'Write content to a file, creating parent directories if needed.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to write' },
        content: { type: 'string', description: 'Content to write to the file' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'grep',
    description: 'Search text pattern in files.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern' },
        path: { type: 'string', description: 'Directory or file path' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'find',
    description: 'Find files matching pattern.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern' },
        path: { type: 'string', description: 'Search directory' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'ls',
    description: 'List files in directory.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path' },
      },
    },
  },
  {
    name: 'spawn',
    description: 'Start background subagents, returning IDs immediately.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'List of subagent tasks to spawn',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Task description' },
              cwd: { type: 'string', description: 'Working directory' },
              title: { type: 'string', description: 'Short label' },
            },
            required: ['task'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'tell',
    description: 'Send a message to a subagent.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Subagent ID' },
        message: { type: 'string', description: 'Message to send' },
      },
      required: ['id', 'message'],
    },
  },
  {
    name: 'zoom',
    description: 'Open compressed memory summaries and chat tree.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Message ID or subagent run ID' },
        n: { type: 'integer', description: 'Block size (default 1)' },
        offset: { type: 'integer', description: 'Character offset' },
        limit: { type: 'integer', description: 'Character limit' },
      },
      required: ['id'],
    },
  },
  {
    name: 'date',
    description: 'The date and time of message id.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Message ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'models',
    description: 'The models a spawn task may name, as provider/id.',
    active: true,
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Filter by provider' },
      },
    },
  },
];

const BUILTIN_TOOL_NAMES = new Set([
  'read',
  'bash',
  'powershell',
  'xonsh',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
]);

function modelExistsInCatalogFile(provider, modelId) {
  try {
    const files = [
      path.join(config.piAgentDir, 'models.json'),
      path.join(os.homedir(), '.pi', 'agent', 'models.json'),
    ];
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const entry = parsed?.providers?.[provider];
      if (!entry) continue;
      const models = Array.isArray(entry.models) ? entry.models : [];
      if (models.some((m) => m && (m.id === modelId || m.id === modelId.replace(/^.*\//, '')))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeRuntimeToolList(rawTools) {
  if (!Array.isArray(rawTools)) return null;
  return rawTools
    .filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.exposure !== 'hidden')
    .map((t) => ({
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      parameters: (t.parameters && typeof t.parameters === 'object') ? t.parameters : { type: 'object', properties: {} },
      ...(Array.isArray(t.promptGuidelines) && t.promptGuidelines.length > 0 ? { promptGuidelines: t.promptGuidelines } : {}),
      ...(typeof t.exposure === 'string' ? { exposure: t.exposure } : {}),
      ...(typeof t.namespace === 'string' ? { namespace: t.namespace } : {}),
      active: Boolean(t.active),
      declarationHidden: Boolean(t.declarationHidden),
    }));
}

function applyPinnedOverlayToTools(tools, pinned) {
  if (pinned === undefined) return tools;
  if (pinned.length === 0) {
    return tools.map((t) => ({ ...t, active: false }));
  }
  const registeredNames = new Set(tools.map((t) => t.name));
  const desiredBuiltins = new Set();
  for (const name of pinned) {
    if (name === 'bash' && registeredNames.has('xonsh')) {
      desiredBuiltins.add('xonsh');
    } else if (BUILTIN_TOOL_NAMES.has(name)) {
      desiredBuiltins.add(name);
    }
  }
  const explicitExtra = new Set(pinned.filter((name) => !BUILTIN_TOOL_NAMES.has(name)));
  return tools.map((t) => {
    if (BUILTIN_TOOL_NAMES.has(t.name)) {
      return { ...t, active: desiredBuiltins.has(t.name) };
    }
    return { ...t, active: t.active || explicitExtra.has(t.name) };
  });
}

function getToolsForProfile(profile, session = null) {
  const liveTools = session?.runtimeTools;
  const diskTools = getProfileRuntimeTools(profile);
  const baseTools = Array.isArray(liveTools) ? liveTools : diskTools;
  const pinned = getProfileToolNames(profile);

  if (Array.isArray(baseTools) && baseTools.length > 0) {
    const pinnedMtime = getProfileToolsPinnedMtime(profile);
    const snapshotUpdatedAt = session?.runtimeToolsUpdatedAt || 0;
    if (pinned !== undefined && (!liveTools || pinnedMtime > snapshotUpdatedAt)) {
      return applyPinnedOverlayToTools(baseTools, pinned);
    }
    return baseTools.map((t) => ({ ...t }));
  }

  if (pinned === undefined) {
    return CORE_TOOLS.map((t) => ({ ...t, active: true }));
  }
  const activeSet = new Set(pinned);
  return CORE_TOOLS.map((t) => ({
    ...t,
    active: activeSet.has(t.name),
  }));
}

function normalizeToolCallBlock(block) {
  if (!block || typeof block !== 'object' || block.type !== 'toolCall') return block;
  const toolCallId = block.toolCallId || block.id || '';
  const toolName = block.toolName || block.name || '';
  const input = (block.input && typeof block.input === 'object' && !Array.isArray(block.input))
    ? block.input
    : ((block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)) ? block.arguments : {});
  return {
    ...block,
    type: 'toolCall',
    id: toolCallId,
    name: toolName,
    toolCallId,
    toolName,
    input,
    arguments: input,
  };
}

function normalizeAssistantMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  if (msg.role !== 'assistant') return msg;
  const rawContent = typeof msg.content === 'string'
    ? [{ type: 'text', text: msg.content }]
    : Array.isArray(msg.content) ? msg.content : [];
  return {
    ...msg,
    content: rawContent.map((block) => {
      if (!block || typeof block !== 'object') return block;
      if (block.type === 'toolCall') return normalizeToolCallBlock(block);
      return block;
    }),
  };
}

function applyAssistantDeltaToSnapshot(snapshot, deltaEvent, fallbackModel) {
  const base = snapshot || {
    role: 'assistant',
    content: [],
    provider: fallbackModel?.provider || 'cliproxyapi',
    model: fallbackModel?.modelId || 'gemini-helium-pool',
    timestamp: Date.now(),
  };
  const content = [...(Array.isArray(base.content) ? base.content : [])];
  const idx = Number.isInteger(deltaEvent?.contentIndex) && deltaEvent.contentIndex >= 0 ? deltaEvent.contentIndex : 0;

  switch (deltaEvent?.type) {
    case 'text_start':
      content[idx] = { type: 'text', text: '' };
      break;
    case 'text_delta': {
      const curr = content[idx]?.type === 'text' ? content[idx] : { type: 'text', text: '' };
      content[idx] = { ...curr, type: 'text', text: curr.text + (deltaEvent.delta || '') };
      break;
    }
    case 'text_end':
      content[idx] = { type: 'text', text: typeof deltaEvent.content === 'string' ? deltaEvent.content : (content[idx]?.text || '') };
      break;
    case 'thinking_start':
      content[idx] = { type: 'thinking', thinking: '' };
      break;
    case 'thinking_delta': {
      const curr = content[idx]?.type === 'thinking' ? content[idx] : { type: 'thinking', thinking: '' };
      content[idx] = { ...curr, type: 'thinking', thinking: curr.thinking + (deltaEvent.delta || '') };
      break;
    }
    case 'thinking_end':
      content[idx] = { type: 'thinking', thinking: typeof deltaEvent.content === 'string' ? deltaEvent.content : (content[idx]?.thinking || '') };
      break;
    case 'toolcall_start': {
      const tc = deltaEvent.partial?.content?.[idx];
      const id = deltaEvent.id || tc?.id || tc?.toolCallId || '';
      const toolName = deltaEvent.toolName || tc?.name || tc?.toolName || 'tool';
      content[idx] = { type: 'toolCall', id, name: toolName, toolCallId: id, toolName, input: {}, arguments: {}, rawInput: '' };
      break;
    }
    case 'toolcall_delta': {
      const curr = content[idx]?.type === 'toolCall'
        ? content[idx]
        : { type: 'toolCall', id: deltaEvent.id || '', name: deltaEvent.toolName || 'tool', toolCallId: deltaEvent.id || '', toolName: deltaEvent.toolName || 'tool', input: {}, arguments: {}, rawInput: '' };
      content[idx] = {
        ...curr,
        toolCallId: deltaEvent.id || curr.toolCallId,
        id: deltaEvent.id || curr.id,
        toolName: deltaEvent.toolName || curr.toolName,
        name: deltaEvent.toolName || curr.name,
        rawInput: (curr.rawInput || '') + (deltaEvent.delta || ''),
      };
      break;
    }
    case 'toolcall_end': {
      const tc = deltaEvent.toolCall || {};
      const id = tc.id || tc.toolCallId || content[idx]?.toolCallId || '';
      const toolName = tc.name || tc.toolName || content[idx]?.toolName || 'tool';
      const input = tc.arguments || tc.input || {};
      content[idx] = { type: 'toolCall', id, name: toolName, toolCallId: id, toolName, input, arguments: input };
      break;
    }
    default:
      break;
  }

  return { ...base, content };
}

class AgentSession extends EventEmitter {
  constructor(profile) {
    super();
    this.profile = profile;
    this.process = null;
    this.clients = new Set();
    this.idleTimer = null;
    this.lastActive = Date.now();
    this.createdAt = Date.now();
    this.startedAt = null;
    this.startsCount = 0;
    this.isAlive = false;
    this.currentToolCalls = new Map();
    this.activeToolEvents = new Map();
    this.toolCallDetails = new Map();
    this.pendingUiRequests = new Map();
    this.recentEvents = [];
    this.maxRecentEvents = 100;
    this.streamingMessage = null;
    this.lastTurnSnapshot = null;
    this.inFlightUserMessage = null;
    this.agentEndFallbackTimer = null;
    this.lastAssistantText = '';
    this.currentStreamingText = '';
    this.isPromptRunning = false;
    this.isStreaming = false;
    this.isBashRunning = false;
    this.isCompacting = false;
    this.awaitingInput = false;
    this.externalActive = false;
    this.lastExternalActivityAt = 0;
    this.lastRunAborted = false;
    this.heartbeatTimer = null;
    this.requestSeq = 0;
    this.pendingRequests = new Map();
    this.queuedMessages = { steering: [], followUp: [] };
    this.branchTurnCapture = null;
    this.runtimeTools = null;
    this.runtimeToolsUpdatedAt = 0;
    this.runtimeToolsWaiters = [];
    this.stateRequestInFlight = null;
  }

  resolveRuntimeToolsWaiters(tools = this.runtimeTools) {
    if (this.runtimeToolsWaiters.length === 0) return;
    const remaining = [];
    for (const waiter of this.runtimeToolsWaiters) {
      if (!this.isAlive || this.runtimeToolsUpdatedAt >= waiter.minUpdatedAt) {
        clearTimeout(waiter.timer);
        waiter.resolve(tools);
      } else {
        remaining.push(waiter);
      }
    }
    this.runtimeToolsWaiters = remaining;
  }

  applyModelToConfig(provider, modelId, thinkingLevel) {
    syncModelAndCompactor(this.profile, { provider, modelId, thinkingLevel });
    return { provider, id: modelId };
  }

  async getLiveThinkingLevel() {
    if (!this.process || !this.isAlive) return null;
    // Shares the in-flight get_state reply when there is one (pi-web asks for state
    // right after a switch), so a switch never costs two round trips.
    if (this.stateRequestInFlight) {
      try {
        const state = await this.stateRequestInFlight;
        const level = state?.thinkingLevel ?? state?.thinking;
        return typeof level === 'string' && level ? level : null;
      } catch {
        return null;
      }
    }
    try {
      const state = await this.rawSend({ type: 'get_state' }, 3000);
      const level = state?.thinkingLevel ?? state?.thinking;
      return typeof level === 'string' && level ? level : null;
    } catch {
      return null;
    }
  }

  sendStateCommand(command, timeoutMs = 10000) {
    const pending = this.rawSend(command, timeoutMs);
    this.stateRequestInFlight = pending;
    const clear = () => { if (this.stateRequestInFlight === pending) this.stateRequestInFlight = null; };
    pending.then(clear, clear);
    return pending;
  }

  waitForRuntimeTools(minUpdatedAt = 0, timeoutMs = 2500) {
    if (Array.isArray(this.runtimeTools) && this.runtimeToolsUpdatedAt >= minUpdatedAt) {
      return Promise.resolve(this.runtimeTools);
    }
    if (!this.process || !this.isAlive) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const waiter = { minUpdatedAt, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.runtimeToolsWaiters = this.runtimeToolsWaiters.filter((w) => w !== waiter);
        resolve(this.runtimeTools);
      }, timeoutMs);
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      this.runtimeToolsWaiters.push(waiter);
    });
  }

  // Pi announces itself with setStatus calls and only answers RPC commands once its session
  // finished booting. Probing get_state is the cheapest way to learn that it is listening.
  async waitUntilReady(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.process || !this.isAlive) return false;
      try {
        await this.rawSend({ type: 'get_state' }, Math.min(5000, Math.max(1000, deadline - Date.now())));
        return true;
      } catch (err) {
        if (!this.process || !this.isAlive) return false;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    return false;
  }

  // Restart the Pi child so it re-reads models.json (the catalog is loaded once at startup).
  async restartRuntime() {
    if (this.isRunning()) {
      throw new Error('Wait for the current response to finish before restarting the runtime.');
    }
    this.stop();
    this.start();
    await this.waitUntilReady(15000);
  }

  start() {
    if (this.process && this.isAlive) return;

    const profileCwd = getProfileCwd(this.profile);
    const spawnCwd = fs.existsSync(profileCwd) && fs.statSync(profileCwd).isDirectory()
      ? profileCwd
      : os.homedir();

    const { model, thinkingLevel } = readProfileModelConfig(this.profile);

    const args = ['--mode', 'rpc', '--optchat-profile', this.profile];
    if (model?.provider) args.push('--provider', model.provider);
    if (model?.modelId) args.push('--model', model.modelId);
    if (thinkingLevel) args.push('--thinking', thinkingLevel);

    const env = {
      ...process.env,
      OPTCHAT_HOME: config.optchatHome,
      PI_CODING_AGENT_DIR: config.piAgentDir,
    };

    const child = spawn(config.piBin, args, {
      cwd: spawnCwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.process = child;
    this.isAlive = true;
    this.startedAt = Date.now();
    this.startsCount += 1;

    const rl = readline.createInterface({
      input: child.stdout,
      terminal: false,
    });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line);
        this.handleEvent(event);
      } catch {
        // Ignore non-JSON output
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      if (text.trim()) {
        process.stderr.write(`[pi-rpc:${this.profile}] ${text}`);
      }
    });

    child.on('error', (err) => {
      if (this.process !== child) return;
      this.isAlive = false;
      this.isPromptRunning = false;
      this.isStreaming = false;
      this.rejectAllPending(err);
      this.emit('error', err);
    });

    child.on('exit', (code, signal) => {
      if (this.process !== child) return;
      const wasRunning = this.isPromptRunning;
      this.isAlive = false;
      this.process = null;
      this.isPromptRunning = false;
      this.isStreaming = false;
      this.isBashRunning = false;
      this.isCompacting = false;
      this.streamingMessage = null;
      this.inFlightUserMessage = null;
      this.activeToolEvents.clear();
      this.pendingUiRequests.clear();
      this.resolveRuntimeToolsWaiters(null);
      this.rejectAllPending(new Error(`Agent process exited (code=${code}, signal=${signal})`));
      if (wasRunning) {
        this.broadcast({ type: 'agent_end' });
        this.broadcast({
          type: 'agent_settled',
          aborted: this.lastRunAborted,
          subagentsActive: hasUnsettledSubagents(this.profile),
        });
        this.broadcast({
          type: 'prompt_done',
          aborted: this.lastRunAborted,
          subagentsActive: hasUnsettledSubagents(this.profile),
        });
      }
      this.emit('exit', { code, signal });
    });

    this.touch();
  }

  rejectAllPending(err) {
    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRequests.delete(id);
    }
  }

  handleEvent(rawEvent) {
    this.touch();

    // Correlated RPC command response
    if (rawEvent.type === 'response') {
      if (rawEvent.error && typeof rawEvent.error === 'string' && rawEvent.error.includes('Profile already running')) {
        this.stop();
      }
      const pending = rawEvent.id ? this.pendingRequests.get(rawEvent.id) : null;
      if (pending) {
        this.pendingRequests.delete(rawEvent.id);
        clearTimeout(pending.timer);
        if (rawEvent.success === false) {
          pending.reject(new Error(rawEvent.error || `Command ${rawEvent.command || 'rpc'} failed`));
        } else {
          pending.resolve(rawEvent.result ?? rawEvent.data ?? rawEvent);
        }
        return;
      }
      this.emit('event', rawEvent);
      return;
    }

    let event = rawEvent;

    if (event.type === 'agent_start') {
      if (this.agentEndFallbackTimer) {
        clearTimeout(this.agentEndFallbackTimer);
        this.agentEndFallbackTimer = null;
      }
      this.isPromptRunning = true;
      this.lastRunAborted = false;
      this.streamingMessage = null;
      this.lastTurnSnapshot = null;
      this.toolCallDetails.clear();
      this.currentStreamingText = '';
    } else if (event.type === 'turn_start') {
      this.isPromptRunning = true;
      this.currentStreamingText = '';
    } else if (event.type === 'agent_end') {
      this.isStreaming = false;
      this.streamingMessage = null;
      this.lastTurnSnapshot = null;
      this.recordAndBroadcast({ type: 'agent_end' });
      if (event.willRetry) {
        return;
      }
      if (this.agentEndFallbackTimer) clearTimeout(this.agentEndFallbackTimer);
      this.agentEndFallbackTimer = setTimeout(() => {
        this.agentEndFallbackTimer = null;
        if (this.isPromptRunning) {
          this.settleRun(this.lastRunAborted);
        }
      }, 40);
      this.agentEndFallbackTimer.unref?.();
      return;
    } else if (event.type === 'auto_retry_start') {
      if (this.agentEndFallbackTimer) {
        clearTimeout(this.agentEndFallbackTimer);
        this.agentEndFallbackTimer = null;
      }
      this.isPromptRunning = true;
      if (!this.branchTurnCapture) {
        const branchState = readBranchState(path.join(getProfilesDir(), this.profile));
        if (branchState.mode === 'branch' && branchState.activeLeafId) {
          this.branchTurnCapture = {
            userEntryId: branchState.activeLeafId,
            entries: [],
            wroteAny: false,
            skipFirstUserMessage: false,
          };
        }
      }
    } else if (event.type === 'agent_settled') {
      if (this.agentEndFallbackTimer) {
        clearTimeout(this.agentEndFallbackTimer);
        this.agentEndFallbackTimer = null;
      }
      this.settleRun(Boolean(event.aborted || this.lastRunAborted));
      return;
    }

    // Fatal extension errors on startup
    if (
      event.type === 'extension_error' &&
      (event.event === 'session_start' || (event.error && String(event.error).includes('Profile already running')))
    ) {
      this.stop();
    }

    if (event.type === 'extension_ui_request') {
      if (event.method === 'setStatus' && event.statusKey === 'auto-continue') {
        if (this.agentEndFallbackTimer) {
          clearTimeout(this.agentEndFallbackTimer);
          this.agentEndFallbackTimer = null;
        }
        return;
      }
      if (event.method === 'setStatus' && event.statusKey === 'bridge.tools') {
        if (typeof event.statusText === 'string' && event.statusText.trim()) {
          try {
            const parsed = normalizeRuntimeToolList(JSON.parse(event.statusText));
            if (parsed) {
              this.runtimeTools = parsed;
              this.runtimeToolsUpdatedAt = Date.now();
              this.resolveRuntimeToolsWaiters(parsed);
            }
          } catch {
            // Ignore malformed runtime tools payload
          }
        }
        return;
      }
      if (event.id && ['select', 'confirm', 'input', 'editor', 'custom'].includes(event.method)) {
        this.pendingUiRequests.set(event.id, event);
        this.awaitingInput = true;
      }
    } else if (event.type === 'extension_ui_response' || event.type === 'extension_ui_closed') {
      if (event.id) this.pendingUiRequests.delete(event.id);
      this.awaitingInput = this.pendingUiRequests.size > 0;
    } else if (event.type === 'turn_end') {
      this.awaitingInput = this.pendingUiRequests.size > 0;
    }

    if (event.type === 'compaction_start' || event.type === 'auto_compaction_start') {
      this.isCompacting = true;
    } else if (event.type === 'compaction_end' || event.type === 'auto_compaction_end') {
      this.isCompacting = false;
      bumpSessionListVersion();
    }

    if (event.type === 'queue_update') {
      this.queuedMessages = {
        steering: Array.isArray(event.steering) ? [...event.steering] : [],
        followUp: Array.isArray(event.followUp) ? [...event.followUp] : [],
      };
    }

    // Filter system transcript messages
    if ((event.type === 'message_start' || event.type === 'message_end') && event.message?.role === 'system') {
      return;
    }

    if (event.type === 'message_start') {
      if (event.message?.role === 'assistant') {
        this.isStreaming = true;
        this.streamingMessage = normalizeAssistantMessage(event.message);
        this.lastTurnSnapshot = this.streamingMessage;
        event = { type: 'message_start', message: this.streamingMessage };
      } else if (event.message?.role === 'user') {
        this.inFlightUserMessage = event.message;
        event = { type: 'message_start', message: { role: 'user' } };
      }
    } else if (event.type === 'message_update') {
      this.isStreaming = true;
      const { model } = readProfileModelConfig(this.profile);
      const hadSnapshot = Boolean(this.streamingMessage);
      if (event.assistantMessageEvent && typeof event.assistantMessageEvent === 'object') {
        let ame = { ...event.assistantMessageEvent };
        if ((ame.type === 'toolcall_start' || ame.type === 'toolcall_delta') && ame.partial?.content) {
          const idx = ame.contentIndex ?? 0;
          const blk = ame.partial.content[idx];
          if (blk && typeof blk === 'object') {
            if (blk.id || blk.toolCallId) ame.id = blk.id || blk.toolCallId;
            if (blk.name || blk.toolName) ame.toolName = blk.name || blk.toolName;
          }
        }
        delete ame.partial;
        if (ame.type === 'text_delta' && typeof ame.delta === 'string') {
          this.currentStreamingText += ame.delta;
        }
        this.streamingMessage = applyAssistantDeltaToSnapshot(this.streamingMessage, ame, model);
        this.lastTurnSnapshot = this.streamingMessage;
        if (!hadSnapshot) {
          this.recordAndBroadcast({ type: 'message_start', message: this.streamingMessage });
        }
        event = {
          type: 'message_update',
          assistantMessageEvent: ame,
        };
      } else if (typeof event.delta === 'string') {
        this.currentStreamingText += event.delta;
        const ame = { type: 'text_delta', contentIndex: 0, delta: event.delta };
        this.streamingMessage = applyAssistantDeltaToSnapshot(this.streamingMessage, ame, model);
        this.lastTurnSnapshot = this.streamingMessage;
        if (!hadSnapshot) {
          this.recordAndBroadcast({ type: 'message_start', message: this.streamingMessage });
        }
        event = {
          type: 'message_update',
          assistantMessageEvent: ame,
        };
      }
    } else if (event.type === 'message_end') {
      if (event.message?.role === 'assistant') {
        this.isStreaming = false;
        this.streamingMessage = null;
        const normalized = normalizeAssistantMessage(event.message);
        const hasToolCalls = Array.isArray(normalized.content) && normalized.content.some((b) => b && b.type === 'toolCall');
        this.lastTurnSnapshot = hasToolCalls ? normalized : null;
        const textBlocks = (normalized.content || []).filter((b) => b && b.type === 'text');
        if (textBlocks.length > 0) {
          this.lastAssistantText = textBlocks.map((b) => b.text).join('\n');
        }
        if (this.branchTurnCapture) {
          this.branchTurnCapture.entries.push({
            type: 'message',
            timestamp: new Date().toISOString(),
            message: normalized,
          });
          this.flushBranchTurnCapture(true);
        }
        event = { ...event, message: normalized };
      } else if (event.message?.role === 'toolResult') {
        const callId = event.message.toolCallId || event.message.id;
        const storedDetails = callId ? this.toolCallDetails.get(callId) : undefined;
        const enrichedToolResult = storedDetails && !event.message.details
          ? { ...event.message, details: storedDetails }
          : event.message;
        if (this.branchTurnCapture) {
          this.branchTurnCapture.entries.push({
            type: 'message',
            timestamp: new Date().toISOString(),
            message: enrichedToolResult,
          });
          this.flushBranchTurnCapture(true);
        }
        event = { ...event, message: enrichedToolResult };
      } else if (event.message?.role === 'user') {
        this.inFlightUserMessage = event.message;
        if (this.branchTurnCapture) {
          if (this.branchTurnCapture.skipFirstUserMessage) {
            this.branchTurnCapture.skipFirstUserMessage = false;
          } else {
            this.branchTurnCapture.entries.push({
              type: 'message',
              timestamp: new Date().toISOString(),
              message: event.message,
            });
            this.flushBranchTurnCapture(true);
          }
        }
      }
    } else if (event.type === 'tool_execution_start') {
      this.isPromptRunning = true;
      this.isStreaming = false;
      const callId = event.toolCallId || event.id;
      if (callId) {
        this.currentToolCalls.set(callId, {
          toolName: event.toolName,
          args: event.args || {},
        });
        this.activeToolEvents.set(callId, event);
      }
    } else if (event.type === 'tool_execution_update') {
      const callId = event.toolCallId || event.id;
      if (callId) {
        this.activeToolEvents.set(callId, event);
      }
    } else if (event.type === 'tool_execution_end') {
      this.isPromptRunning = true;
      const callId = event.toolCallId || event.id;
      const tracked = callId ? this.currentToolCalls.get(callId) : null;
      if (callId) {
        this.activeToolEvents.delete(callId);
        this.currentToolCalls.delete(callId);
      }

      let details = event.details;
      if (tracked?.toolName === 'spawn' || event.toolName === 'spawn') {
        bumpSessionListVersion();
        const text = typeof event.result === 'string'
          ? event.result
          : (Array.isArray(event.result?.content) ? event.result.content.map((c) => c.text || '').join('\n') : (event.result?.text || ''));
        const match = text.match(/Started:\s*([a-zA-Z0-9-,\s]+)/i);
        if (match) {
          const ids = match[1].split(',').map((s) => s.trim()).filter(Boolean);
          if (ids.length > 0) {
            const firstId = ids[0];
            const info = getSubagentRunInfo(firstId);
            const task = tracked?.args?.tasks?.[0]?.task || tracked?.args?.task || 'Subagent task';
            details = {
              kind: 'pi-web-subagent',
              sessionId: firstId,
              profile: 'optchat',
              description: info?.description || task.slice(0, 100),
              status: info?.status || 'running',
              runInBackground: true,
              createdAt: info?.createdAt || new Date().toISOString(),
            };
          }
        }
      }

      if (callId && details) {
        this.toolCallDetails.set(callId, details);
      }

      event = {
        type: 'tool_execution_end',
        toolCallId: callId,
        toolName: event.toolName || tracked?.toolName || 'tool',
        isError: Boolean(event.isError),
        ...(details ? { details } : {}),
      };
    }

    if (event.type === 'turn_end') {
      return;
    }

    this.recordAndBroadcast(event);
  }

  settleRun(aborted = false) {
    if (this.agentEndFallbackTimer) {
      clearTimeout(this.agentEndFallbackTimer);
      this.agentEndFallbackTimer = null;
    }
    this.isPromptRunning = false;
    this.isStreaming = false;
    this.streamingMessage = null;
    this.lastTurnSnapshot = null;
    this.inFlightUserMessage = null;
    this.activeToolEvents.clear();
    this.toolCallDetails.clear();
    this.flushBranchTurnCapture();
    bumpSessionListVersion();
    const settledPayload = {
      type: 'agent_settled',
      aborted: Boolean(aborted),
      subagentsActive: hasUnsettledSubagents(this.profile),
    };
    const promptDonePayload = {
      type: 'prompt_done',
      aborted: Boolean(aborted),
      subagentsActive: hasUnsettledSubagents(this.profile),
    };
    this.recordAndBroadcast(settledPayload);
    this.recordAndBroadcast(promptDonePayload);
  }

  flushBranchTurnCapture(keepOpen = false) {
    const capture = this.branchTurnCapture;
    if (!keepOpen) {
      this.branchTurnCapture = null;
    }
    if (!capture) return;

    let parentId = capture.userEntryId;
    if (capture.entries.length > 0) {
      const pending = capture.entries.splice(0, capture.entries.length);
      for (const item of pending) {
        const entryId = `entry_b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        addBranchEntry(this.profile, {
          id: entryId,
          parentId,
          type: item.type,
          timestamp: item.timestamp,
          message: item.message,
        });
        parentId = entryId;
      }
      capture.userEntryId = parentId;
      capture.wroteAny = true;
    } else if (!keepOpen && !capture.wroteAny && this.currentStreamingText.trim()) {
      const entryId = `entry_b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      addBranchEntry(this.profile, {
        id: entryId,
        parentId,
        type: 'message',
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: this.currentStreamingText.trim() }],
          timestamp: Date.now(),
        },
      });
    }
  }

  recordAndBroadcast(event) {
    this.recentEvents.push(event);
    if (this.recentEvents.length > this.maxRecentEvents) {
      this.recentEvents.shift();
    }
    this.broadcast(event);
  }

  rawSend(command, timeoutMs = 30000) {
    this.touch();
    if (!this.process || !this.isAlive) {
      this.start();
    }

    const id = `req_${++this.requestSeq}_${Date.now().toString(36)}`;
    const payload = { ...command, id };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`Timeout waiting for response to ${command.type}`));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pendingRequests.set(id, { resolve, reject, timer });

      const line = JSON.stringify(payload) + '\n';
      this.process.stdin.write(line, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  async send(command) {
    this.touch();

    // 1. Tools tab & preset support
    if (command.type === 'get_tools') {
      if (!this.process || !this.isAlive) {
        if (!Array.isArray(this.runtimeTools) && !getProfileRuntimeTools(this.profile)) {
          this.start();
        }
      }
      if (this.process && this.isAlive && !Array.isArray(this.runtimeTools)) {
        await this.waitForRuntimeTools(this.startedAt || 0, 2500);
      }
      return getToolsForProfile(this.profile, this);
    }
    if (command.type === 'set_tools') {
      setProfileToolNames(this.profile, command.toolNames);
      let recreated = false;
      if (this.process && this.isAlive && !this.isRunning()) {
        const beforeRestart = Date.now();
        this.stop();
        this.start();
        recreated = true;
        await this.waitForRuntimeTools(beforeRestart, 2500);
      }
      return { sessionId: this.profile, recreated };
    }

    // 2. Tree navigation (Edit from here / branch switch)
    if (command.type === 'navigate_tree') {
      if (this.isRunning()) {
        throw new Error('Wait for the current response to finish before navigating the session tree.');
      }
      const result = navigateProfileTree(this.profile, command.targetId);
      if (this.process && this.isAlive) {
        await this.rawSend({ type: 'navigate_tree', targetId: command.targetId }, 5000).catch(() => {});
      }
      return { cancelled: Boolean(result.cancelled) };
    }

    // 3. Forking (message-level fork, fork_branch, clone)
    if (command.type === 'fork') {
      if (this.isBashRunning) throw new Error('Cannot fork while a shell command is running');
      const newSessionId = forkProfile(this.profile, { upToEntryId: command.entryId });
      if (!newSessionId) return { cancelled: true };
      return { cancelled: false, newSessionId };
    }
    if (command.type === 'fork_branch') {
      if (this.isBashRunning) throw new Error('Cannot fork while a shell command is running');
      const newSessionId = forkProfile(this.profile, { includeEntryId: command.entryId });
      if (!newSessionId) return { cancelled: true };
      return { cancelled: false, newSessionId };
    }
    if (command.type === 'clone') {
      if (this.isRunning()) throw new Error('Cannot clone while the session is running');
      const transcript = getProfileTranscript(this.profile);
      const leafId = typeof command.leafId === 'string' ? command.leafId : transcript?.leafId;
      if (!leafId || leafId === 'root') return { cancelled: true };
      const newSessionId = forkProfile(this.profile, { includeEntryId: leafId });
      if (!newSessionId) return { cancelled: true };
      return { cancelled: false, newSessionId };
    }

    // 4. Model switching (sync main and compactor)
    if (command.type === 'set_model') {
      let p = command.provider || 'cliproxyapi';
      let m = command.modelId || 'gemini-helium-pool';
      if (!command.provider && command.modelId && m.includes('/')) {
        const slash = m.indexOf('/');
        p = m.slice(0, slash);
        m = m.slice(slash + 1);
      } else if (p && m.startsWith(`${p}/`)) {
        m = m.slice(p.length + 1);
      }
      const requestedLevel = command.thinkingLevel || command.level || command.thinking;
      // A live Pi is the source of truth: switch it first, then record what it actually runs.
      // (Writing config first used to persist a model Pi had rejected, so the UI showed a
      // switch that never happened and the profile failed on its next start.)
      if (!this.process || !this.isAlive) {
        // An idle profile has no Pi yet; start one so the switch is validated against the
        // real model catalog (a bogus choice must fail here, not on the next start).
        if (!fs.existsSync(getProfileCwd(this.profile))) return this.applyModelToConfig(p, m, requestedLevel);
        this.start();
        // start() only spawns the process: Pi loads models.json while it boots, so give the
        // runtime a moment to come up before pushing set_model.
        await this.waitUntilReady(15000).catch(() => {});
      }
      let res;
      try {
        res = await this.rawSend({ type: 'set_model', provider: p, modelId: m }, 15000);
      } catch (err) {
        const message = err?.message || String(err);
        // Pi reads models.json once at boot. A provider added or edited afterwards (for example
        // the local balancer) is invisible until the runtime restarts, and the RPC answers
        // `Model not found` even though the catalog on disk has it. Restart once and retry.
        if (!/Model not found/i.test(message) || !modelExistsInCatalogFile(p, m)) {
          // Pi rejected the switch (unknown model / no auth): leave both Pi and config on the
          // previous choice and report it, instead of pretending success.
          throw new Error(`Model switch failed in Pi: ${message}`);
        }
        await this.restartRuntime();
        try {
          res = await this.rawSend({ type: 'set_model', provider: p, modelId: m }, 20000);
        } catch (retryErr) {
          throw new Error(`Model switch failed in Pi: ${retryErr?.message || String(retryErr)}`);
        }
      }
      if (res && (res.provider || res.id)) {
        p = res.provider || p;
        m = res.id || m;
      }
      let level = requestedLevel;
      if (level) {
        try {
          await this.rawSend({ type: 'set_thinking_level', level }, 10000);
        } catch (err) {
          console.error(`[pi-rpc:${this.profile}] set_thinking_level failed:`, err?.message || err);
          level = undefined;
        }
      }
      // Pi may also apply the new model's own thinking level; keep config on what Pi reports.
      const actualLevel = (await this.getLiveThinkingLevel()) || level || requestedLevel;
      return this.applyModelToConfig(p, m, actualLevel);
    }

    // 5. Thinking level change (sync main and compactor)
    if (command.type === 'set_thinking_level') {
      const level = command.level || command.thinkingLevel;
      if (!level) throw new Error('Thinking level is required');
      if (this.process && this.isAlive) {
        try {
          await this.rawSend({ type: 'set_thinking_level', level }, 10000);
        } catch (err) {
          throw new Error(`Thinking level switch failed in Pi: ${err?.message || String(err)}`);
        }
      }
      syncModelAndCompactor(this.profile, { thinkingLevel: level });
      return null;
    }

    // 6. Session name, stats, last assistant text, commands
    if (command.type === 'set_session_name') {
      const name = String(command.name || '').trim();
      if (!name) throw new Error('Session name cannot be empty');
      renameProfile(this.profile, name);
      if (this.process && this.isAlive) {
        await this.rawSend({ type: 'set_session_name', name }, 5000).catch(() => {});
      }
      return null;
    }

    if (command.type === 'get_session_stats') {
      const stats = getSessionStats(this.profile) || {};
      const transcript = getProfileTranscript(this.profile, { tail: 1 });
      return {
        sessionId: this.profile,
        sessionFile: path.join(getProfilesDir(), this.profile, 'main'),
        sessionName: transcript?.info?.name,
        ...(transcript?.stats || {}),
        tokens: stats.tokens || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: stats.cost || 0,
        totalActiveMs: 0,
      };
    }

    if (command.type === 'get_last_assistant_text') {
      if (this.lastAssistantText) return { text: this.lastAssistantText };
      const transcript = getProfileTranscript(this.profile, { tail: 20 });
      const msgs = transcript?.context?.messages || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'assistant' && Array.isArray(msgs[i].content)) {
          const text = msgs[i].content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
          if (text) return { text };
        }
      }
      return { text: '' };
    }

    if (command.type === 'get_commands') {
      if (this.process && this.isAlive) {
        try {
          const res = await this.rawSend(command, 5000);
          if (res && Array.isArray(res.commands)) return res;
        } catch {}
      }
      return { commands: [] };
    }

    // 7. System Prompt & State tab support
    if (command.type === 'get_state') {
      let baseState = {};
      if (this.process && this.isAlive) {
        try {
          baseState = await this.sendStateCommand(command, 10000);
        } catch {}
        if (!Array.isArray(this.runtimeTools)) {
          await this.waitForRuntimeTools(this.startedAt || 0, 2000);
        }
      }

      const { model, thinkingLevel } = readProfileModelConfig(this.profile);
      const currentModel = baseState?.model?.id
        ? { provider: baseState.model.provider || model.provider, id: baseState.model.id }
        : { provider: model.provider, id: model.modelId };
      const currentThinking = baseState?.thinkingLevel || thinkingLevel;

      const running = this.isRunning();
      const streaming = Boolean(baseState?.isStreaming || this.isStreaming || this.lastTurnSnapshot);

      return {
        ...baseState,
        sessionId: this.profile,
        sessionFile: path.join(getProfilesDir(), this.profile, 'main'),
        model: currentModel,
        thinkingLevel: currentThinking,
        tools: getToolsForProfile(this.profile, this),
        systemPrompt: getProfileSystemPrompt(this.profile),
        isStreaming: streaming,
        isPromptRunning: running,
        isBashRunning: this.isBashRunning,
        isCompacting: this.isCompacting,
        autoCompactionEnabled: baseState?.autoCompactionEnabled ?? true,
        queuedMessages: this.queuedMessages,
      };
    }

    // 8. Abort / Cancel
    if (command.type === 'abort') {
      return await this.abort();
    }

    // 9. Bash execution
    if (command.type === 'bash') {
      this.isBashRunning = true;
      try {
        return await this.rawSend(command, 120000);
      } finally {
        this.isBashRunning = false;
        bumpSessionListVersion();
      }
    }

    // 10. Extension UI response
    if (command.type === 'extension_ui_response') {
      if (command.id) this.pendingUiRequests.delete(command.id);
      this.awaitingInput = this.pendingUiRequests.size > 0;
      if (this.process && this.isAlive) {
        this.process.stdin.write(JSON.stringify(command) + '\n');
      }
      return null;
    }

    // 11. Seamless resume command
    if (command.type === 'resume') {
      return this.send({ type: 'prompt', message: '/resume' });
    }

    // 12. Prompt command (handling branching or trunk)
    if (command.type === 'prompt') {
      const profileCwd = getProfileCwd(this.profile);
      if (profileCwd && !fs.existsSync(profileCwd)) {
        const err = Object.assign(new Error(`Directory does not exist: ${profileCwd}`), {
          reason: 'cwd-missing',
          cwd: profileCwd,
          code: 'prompt_rejected',
          accepted: false,
        });
        throw err;
      }

      const isSeamlessResume =
        typeof command.message === 'string' && command.message.trim() === '/resume';
      const wasAlreadyRunning = this.isPromptRunning;
      this.isPromptRunning = true;
      this.lastRunAborted = false;

      const userMsgObj = {
        role: 'user',
        content: command.message,
        timestamp: Date.now(),
      };
      if (!wasAlreadyRunning && !isSeamlessResume) {
        this.inFlightUserMessage = userMsgObj;
      }

      const profileDir = path.join(getProfilesDir(), this.profile);
      const branchState = readBranchState(profileDir);

      if (branchState.mode === 'branch' && !command.streamingBehavior && !isSeamlessResume) {
        const userEntryId = `entry_b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const userEntry = {
          id: userEntryId,
          parentId: branchState.activeLeafId ?? null,
          type: 'message',
          timestamp: new Date().toISOString(),
          message: userMsgObj,
        };
        addBranchEntry(this.profile, userEntry);
        this.branchTurnCapture = {
          userEntryId,
          entries: [],
          wroteAny: false,
          skipFirstUserMessage: true,
        };
      }

      try {
        const res = await this.rawSend(command, 30000);
        return res;
      } catch (err) {
        if (!wasAlreadyRunning) {
          this.isPromptRunning = false;
          this.inFlightUserMessage = null;
        }
        throw err;
      }
    }

    // Fallback for other commands
    return this.rawSend(command, 30000);
  }

  async abort() {
    this.touch();
    this.lastRunAborted = true;
    const wasRunning = this.isPromptRunning || this.isStreaming;

    if (this.process && this.isAlive) {
      try {
        await this.rawSend({ type: 'abort' }, 2000);
      } catch {
        try {
          this.process.kill('SIGINT');
        } catch {}
      }
    }

    // Ensure UI settles promptly even if the underlying process was blocked
    if (wasRunning && this.isPromptRunning) {
      await new Promise((r) => setTimeout(r, 150));
      if (this.isPromptRunning) {
        this.isPromptRunning = false;
        this.isStreaming = false;
        this.streamingMessage = null;
        this.inFlightUserMessage = null;
        this.activeToolEvents.clear();
        this.flushBranchTurnCapture();
        this.recordAndBroadcast({ type: 'agent_end' });
        this.recordAndBroadcast({
          type: 'agent_settled',
          aborted: true,
          subagentsActive: hasUnsettledSubagents(this.profile),
        });
        this.recordAndBroadcast({
          type: 'prompt_done',
          aborted: true,
          subagentsActive: hasUnsettledSubagents(this.profile),
        });
      }
    }

    return null;
  }

  broadcast(event) {
    for (const client of this.clients) {
      this.sendSseToClient(client, event);
    }
    this.emit('event', event);
  }

  sendSseToClient(client, event) {
    try {
      client.write(`data: ${JSON.stringify(event)}\n\n`);
      if (client._streamMeta) {
        client._streamMeta.lastWriteAt = Date.now();
      }
    } catch {
      this.clients.delete(client);
    }
  }

  startWatching() {
    if (this.watcher) return;
    const mainDir = path.join(getProfilesDir(), this.profile, 'main');
    if (!fs.existsSync(mainDir)) return;

    let debounceTimer = null;
    let lastSeenIndex = 0;
    const pendingExternalToolCalls = [];

    try {
      const files = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort();
      if (files.length > 0) {
        const lastFile = path.join(mainDir, files[files.length - 1]);
        const content = fs.readFileSync(lastFile, 'utf8');
        const lines = content.split('\n');
        let lastKind = null;
        let lastDate = null;
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line);
            if (typeof row.i === 'number' && row.i > lastSeenIndex) {
              lastSeenIndex = row.i;
              lastKind = row.kind;
              lastDate = row.date;
              if (row.kind === 'user' || row.kind === 'talk') {
                pendingExternalToolCalls.length = 0;
              } else if (row.kind === 'tool') {
                const firstSpace = (row.text || '').indexOf(' ');
                const toolName = firstSpace !== -1 ? row.text.slice(0, firstSpace).trim() : (row.text || '').trim();
                pendingExternalToolCalls.push({ toolCallId: `call_${row.i}`, toolName: toolName || 'tool' });
              } else if (row.kind === 'echo') {
                takeMatchingToolCall(pendingExternalToolCalls, row.text || '');
              }
            }
          } catch {}
        }
        if (lastKind === 'user' || lastKind === 'tool' || lastKind === 'echo') {
          const entryTime = lastDate ? new Date(lastDate).getTime() : 0;
          if (Date.now() - entryTime < 120000) {
            this.externalActive = true;
            this.lastExternalActivityAt = Date.now();
          }
        }
      }
    } catch {}

    const checkNewEntries = () => {
      if (this.process && this.isAlive && this.isPromptRunning) return;

      try {
        const files = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort();
        if (files.length === 0) return;
        const lastFile = path.join(mainDir, files[files.length - 1]);
        const content = fs.readFileSync(lastFile, 'utf8');
        const lines = content.split('\n');

        const profileDir = path.join(getProfilesDir(), this.profile);
        const branchState = readBranchState(profileDir);
        if (branchState.mode !== 'branch' && branchState.activeLeafId && (!branchState.branchedEntries || branchState.branchedEntries.length === 0)) {
          branchState.activeLeafId = null;
          try { writeBranchState(profileDir, branchState); } catch {}
        }

        for (const line of lines) {
          if (!line.trim()) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (typeof row.i !== 'number' || row.i <= lastSeenIndex) continue;

          lastSeenIndex = row.i;
          bumpSessionListVersion();

          if (row.kind === 'user') {
            pendingExternalToolCalls.length = 0;
            this.externalActive = true;
            this.lastExternalActivityAt = Date.now();
            const matches = [...(row.text || '').matchAll(IMAGE_REF_REGEX)];
            const hashes = matches.map((m) => m[1]);
            const cleanText = (row.text || '')
              .replace(PI_IMAGE_NOTE_REGEX, '')
              .replace(IMAGE_REF_REGEX, '')
              .trim();

            let msgContent;
            if (hashes.length > 0) {
              const imageBlocks = hashes.map((hash) => ({
                type: 'image',
                source: {
                  type: 'url',
                  url: `/api/sessions/${encodeURIComponent(this.profile)}/images/${hash}`,
                },
              }));
              msgContent = cleanText ? [{ type: 'text', text: cleanText }, ...imageBlocks] : imageBlocks;
            } else {
              msgContent = row.text || '';
            }

            const userMsg = { role: 'user', content: msgContent, timestamp: row.date ? new Date(row.date).getTime() : Date.now() };
            this.broadcast({ type: 'agent_start' });
            this.broadcast({ type: 'message_start', message: { role: 'user' } });
            this.broadcast({ type: 'message_end', message: userMsg });
          } else if (row.kind === 'talk') {
            pendingExternalToolCalls.length = 0;
            this.externalActive = false;
            this.lastExternalActivityAt = Date.now();
            const talkMsg = { role: 'assistant', content: [{ type: 'text', text: row.text || '' }], timestamp: row.date ? new Date(row.date).getTime() : Date.now() };
            this.broadcast({ type: 'message_start', message: talkMsg });
            this.broadcast({ type: 'message_end', message: talkMsg });
            this.broadcast({ type: 'agent_end' });
            this.broadcast({ type: 'agent_settled', aborted: false, subagentsActive: hasUnsettledSubagents(this.profile) });
            this.broadcast({ type: 'prompt_done', aborted: false, subagentsActive: hasUnsettledSubagents(this.profile) });
          } else if (row.kind === 'tool') {
            this.externalActive = true;
            this.lastExternalActivityAt = Date.now();
            let toolName = 'tool';
            let args = {};
            const firstSpace = (row.text || '').indexOf(' ');
            if (firstSpace !== -1) {
              toolName = row.text.slice(0, firstSpace).trim();
              try { args = JSON.parse(row.text.slice(firstSpace + 1).trim()); } catch { args = { input: row.text.slice(firstSpace + 1).trim() }; }
            } else {
              toolName = (row.text || '').trim();
            }
            const toolCallId = `call_${row.i}`;
            pendingExternalToolCalls.push({ toolCallId, toolName: toolName || 'tool' });
            this.broadcast({
              type: 'tool_execution_start',
              toolCallId,
              toolName,
              args,
            });
          } else if (row.kind === 'echo') {
            this.externalActive = true;
            this.lastExternalActivityAt = Date.now();
            const matchedCall = takeMatchingToolCall(pendingExternalToolCalls, row.text || '');
            if (matchedCall) {
              this.broadcast({
                type: 'tool_execution_end',
                toolCallId: matchedCall.toolCallId,
                toolName: matchedCall.toolName,
                result: { content: [{ type: 'text', text: row.text || '' }] },
                isError: false,
              });
            } else {
              const customMsg = {
                role: 'custom',
                customType: /^Agent (?:error|aborted):/.test(row.text || '') ? 'agent-error' : 'echo',
                display: true,
                content: row.text || '',
                timestamp: row.date ? new Date(row.date).getTime() : Date.now(),
              };
              this.broadcast({ type: 'message_start', message: customMsg });
              this.broadcast({ type: 'message_end', message: customMsg });
            }
          }
        }
      } catch {}
    };

    try {
      this.watcher = fs.watch(mainDir, () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(checkNewEntries, 50);
      });
    } catch {}
  }

  addClient(res, meta = {}) {
    const now = Date.now();
    res._streamMeta = {
      holder: meta.holder || null,
      address: meta.address || null,
      client: meta.client || null,
      openedAt: now,
      connectedAt: now,
      lastWriteAt: now,
    };
    this.clients.add(res);
    this.startWatching();
    this.ensureHeartbeat();
    this.touch();

    const active = this.isRunning();

    // 1. Send connected handshake matching pi-web AgentEventConnection
    this.sendSseToClient(res, {
      type: 'connected',
      sessionId: this.profile,
      isStreaming: active,
      pendingExtensionUiIds: [...this.pendingUiRequests.keys()],
    });

    // 2. Replay active state for tab reload / reopen / multi-device sync
    if (active) {
      for (const uiReq of this.pendingUiRequests.values()) {
        this.sendSseToClient(res, uiReq);
      }
      const snapshotToReplay = this.streamingMessage || this.lastTurnSnapshot;
      if (snapshotToReplay) {
        this.sendSseToClient(res, {
          type: 'message_start',
          message: snapshotToReplay,
        });
      }
      for (const toolEv of this.activeToolEvents.values()) {
        this.sendSseToClient(res, toolEv);
      }
    }

    res.on('close', () => {
      this.clients.delete(res);
      if (this.clients.size === 0) {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (!this.isAlive && this.watcher) {
          try { this.watcher.close(); } catch {}
          this.watcher = null;
        }
      }
      this.touch();
    });
  }

  ensureHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        return;
      }
      for (const client of this.clients) {
        this.sendSseToClient(client, { type: 'heartbeat' });
      }
    }, 15000);
    this.heartbeatTimer.unref();
  }

  touch() {
    this.lastActive = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);

    this.idleTimer = setTimeout(() => {
      if (this.clients.size === 0 && this.isAlive && !this.isRunning()) {
        this.stop();
      }
    }, config.idleTimeoutMs);
    this.idleTimer.unref();
  }

  hasRecentDiskActivity(maxAgeMs = 30000) {
    if (this.isAlive || this.lastRunAborted) return false;
    try {
      const mainDir = path.join(getProfilesDir(), this.profile, 'main');
      if (fs.existsSync(mainDir)) {
        const files = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort();
        if (files.length > 0) {
          const lastFilePath = path.join(mainDir, files[files.length - 1]);
          const stat = fs.statSync(lastFilePath);
          if (Date.now() - stat.mtimeMs >= maxAgeMs || stat.size === 0) return false;
          const readBytes = Math.min(stat.size, 8192);
          const buf = Buffer.allocUnsafe(readBytes);
          const fd = fs.openSync(lastFilePath, 'r');
          let bytesRead = 0;
          try {
            bytesRead = fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
          } finally {
            fs.closeSync(fd);
          }
          const tailText = buf.subarray(0, bytesRead).toString('utf8').trim();
          const lines = tailText.split('\n');
          for (let idx = lines.length - 1; idx >= 0; idx--) {
            if (!lines[idx].trim()) continue;
            try {
              const last = JSON.parse(lines[idx]);
              if (last.kind === 'talk') return false;
              if (last.kind === 'user' || last.kind === 'tool' || last.kind === 'echo') return true;
            } catch {
              // Might have sliced mid-line at buffer boundary
            }
          }
        }
      }
    } catch {}
    return false;
  }

  isRunning() {
    if (this.isPromptRunning || this.isStreaming || this.isBashRunning || this.isCompacting) return true;
    if (this.externalActive && Date.now() - this.lastExternalActivityAt < 120000) return true;
    if (hasUnsettledSubagents(this.profile)) return true;
    if (this.hasRecentDiskActivity(30000)) return true;
    return false;
  }

  isAwaitingInput() {
    return Boolean(this.isAlive && this.awaitingInput);
  }

  stop() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.agentEndFallbackTimer) {
      clearTimeout(this.agentEndFallbackTimer);
      this.agentEndFallbackTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.watcher) {
      try { this.watcher.close(); } catch {}
      this.watcher = null;
    }
    const proc = this.process;
    this.isAlive = false;
    this.isPromptRunning = false;
    this.isStreaming = false;
    this.isBashRunning = false;
    this.isCompacting = false;
    this.streamingMessage = null;
    this.lastTurnSnapshot = null;
    this.inFlightUserMessage = null;
    this.activeToolEvents.clear();
    this.toolCallDetails.clear();
    this.pendingUiRequests.clear();
    this.externalActive = false;
    this.process = null;
    this.rejectAllPending(new Error('Agent session stopped'));
    if (proc) {
      try {
        proc.kill('SIGTERM');
        setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
        }, 1000).unref();
      } catch {}
    }
  }
}

class AgentPool {
  constructor() {
    this.sessions = new Map();
  }

  getSession(profile, createIfMissing = true) {
    let session = this.sessions.get(profile);
    if (!session && createIfMissing) {
      session = new AgentSession(profile);
      session.on('error', (err) => {
        console.error(`[AgentSession:${profile}] error:`, err);
      });
      session.on('exit', () => {
        if (this.sessions.get(profile) === session) {
          this.sessions.delete(profile);
        }
      });
      this.sessions.set(profile, session);
    }
    return session;
  }

  getRunningSessionIds() {
    const running = new Set();
    for (const [id, session] of this.sessions.entries()) {
      if (session.isRunning()) running.add(id);
    }
    try {
      const profilesDir = getProfilesDir();
      if (fs.existsSync(profilesDir)) {
        const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.isDirectory() && !ent.name.startsWith('.')) {
            const id = ent.name;
            if (!running.has(id) && hasUnsettledSubagents(id)) {
              running.add(id);
            }
          }
        }
      }
    } catch {}
    for (const subId of getRunningSubagentIds()) {
      running.add(subId);
    }
    return Array.from(running);
  }

  getAwaitingInputSessionIds() {
    const awaiting = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.isAwaitingInput()) awaiting.push(id);
    }
    return awaiting;
  }

  getSubagentsActiveSessionIds() {
    return getProfilesWithActiveSubagents();
  }

  stopAll() {
    for (const session of this.sessions.values()) {
      session.stop();
    }
    this.sessions.clear();
  }
}

export const agentPool = new AgentPool();
