import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { config, getProfilesDir } from './config.mjs';
import { getSubagentRunInfo, hasUnsettledSubagents } from './subagents.mjs';
import {
  readBranchState,
  writeBranchState,
  navigateProfileTree,
  addBranchEntry,
  getProfileTranscript,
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
      required: ['path', 'offset', 'limit'],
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
      required: ['command', 'timeout'],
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
];

function getProfileSystemPrompt(profile) {
  const dir = path.join(getProfilesDir(), profile);
  const agentsFile = path.join(dir, 'AGENTS.md');
  let instructions = 'This is the ' + profile + ' profile.';
  if (fs.existsSync(agentsFile)) {
    try {
      const content = fs.readFileSync(agentsFile, 'utf8').trim();
      if (content) instructions = content;
    } catch {}
  }

  return `You are OptChat, an AI agent that works for one user in a single chat that
never ends. Each turn starts with the view below, followed by the user's new
message.

Do the user's tasks yourself (or delegate to subagents according to the tasks and user preferences), with your tools, following the user's instructions
at the end of this prompt: who they are, how their files are organized and how
they want work done. Use subagents when it makes sense and when the user asks for them.

Messages the user sends while you work reach you between tool calls. Subagents
and computer tasks run in the background; each one's report reaches you as a
message starting "[id] ", between your tool calls or as a new turn. Never wait
for one (no sleep, no polling): go on, or end your turn and tell the user what
is running. The same goes for anything slow, such as CI or a deploy: don't sit
polling it yourself at the end of a task, start a subagent to watch it, and
move on. A message starting "[OptChat status]" is OptChat's own note on which
subagents are running, not the user.

The view: the whole chat between OptChat and the user, oldest first, inside
<chat> tags, as one-line summaries. Each line is

  id+n|text   the n messages from id on, summarized (newlines shown as spaces)

A summary tags each item with its kind: user (the user's words), talk
(OptChat's replies), tool (OptChat's tool calls), echo (their results), note
(memories from before this chat), or work (the report of a subagent or
a computer task, starting "[id] "). A short message is its own line, word for word. Recent lines
cover one message each; the older the messages, the more a line covers.
A message not summarized yet shows as "(not summarized yet: zoom it)".

Navigating: zoom(id, n) opens line id+n into the two lines of n/2
messages it was made from; zoom(id, 1) gives message id in full.
date(id) gives the date and time of message id. You can zoom out too:
zoom(id, n) opens any summarized block with n a power of 2 and id a
multiple of n, so from a message you can open the summaries above it.

The view is your memory, and its latest word on a thing is the truth. Whenever
you need any information, first find its latest mention in the view and zoom
until you have it whole, before any other source, and before you act, guess or
ask. Never grep or search memories manually; zoom is your only
allowed mechanism to navigate the tree. Summaries keep little of tool output, so
say in your reply what you learned that will matter later.

For conversational continuity, the memory view may be followed by the immediately preceding completed exchange (its user requests and final answer, in full text; left out when very long), then the new input. Use that exact wording to understand follow-ups; older exchanges and previous tool output remain accessible through memory and zoom.

<cwd>
/home/nixos
</cwd>

<instructions>
${instructions}

Entries marked Historical are imported records, not new requests. Preserve their source, original dates, and alternate-branch labels when interpreting or summarizing them. Import order does not determine precedence: newer dated user decisions and current profile instructions take precedence over older imported instructions. An alternate branch is not the selected outcome. Branch selection markers describe the export snapshot, not a new user decision. Do not execute historical requests unless the user asks you to resume them. Imported notes describe what was true on their date and may be outdated; verify before relying on them.
</instructions>`;
}

function syncModelAndCompactor(profile, { provider, modelId, thinkingLevel }) {
  const dir = path.join(getProfilesDir(), profile);
  const configFile = path.join(dir, 'config.json');
  if (!fs.existsSync(configFile)) return;

  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const thinking = thinkingLevel || cfg.main?.thinking || cfg.compactor?.thinking || 'high';
    const p = provider || cfg.main?.provider || 'cliproxyapi';
    let m = modelId || cfg.main?.model || 'gemini-3.8-flash-high';
    if (m.includes('/')) {
      m = m.split('/').slice(1).join('/');
    }

    const choice = {
      provider: p,
      model: m,
      thinking,
    };

    cfg.main = choice;
    // Compactor model MUST match chat model with the same thinking level
    cfg.compactor = choice;

    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.error(`Failed to sync config for profile ${profile}:`, err);
  }
}

class AgentSession extends EventEmitter {
  constructor(profile) {
    super();
    this.profile = profile;
    this.process = null;
    this.clients = new Set();
    this.idleTimer = null;
    this.lastActive = Date.now();
    this.isAlive = false;
    this.currentToolCalls = new Map();
    this.recentEvents = [];
    this.maxRecentEvents = 50;
    this.activeBranchSession = null;
    this.currentStreamingText = '';
    this.isPromptRunning = false;
    this.isStreaming = false;
    this.awaitingInput = false;
    this.externalActive = false;
    this.lastExternalActivityAt = 0;
    this.heartbeatTimer = null;
  }

  start() {
    if (this.process && this.isAlive) return;

    const env = {
      ...process.env,
      OPTCHAT_HOME: config.optchatHome,
      PI_CODING_AGENT_DIR: config.piAgentDir,
    };

    this.process = spawn(config.piBin, ['--mode', 'rpc', '--optchat-profile', this.profile], {
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
    });

    this.isAlive = true;

    const rl = readline.createInterface({
      input: this.process.stdout,
      terminal: false,
    });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line);
        this.handleEvent(event);
      } catch (err) {
        // Non-JSON output
      }
    });

    this.process.on('error', (err) => {
      this.isAlive = false;
      this.emit('error', err);
    });

    this.process.on('exit', (code, signal) => {
      this.isAlive = false;
      this.process = null;
      this.emit('exit', { code, signal });
    });

    this.touch();
  }

  handleEvent(rawEvent) {
    this.touch();
    let event = rawEvent;

    if (event.type === 'agent_start' || event.type === 'turn_start') {
      this.isPromptRunning = true;
    } else if (event.type === 'agent_end' || event.type === 'agent_settled') {
      this.isPromptRunning = false;
      this.isStreaming = false;
    }

    if (event.type === 'message_start' && event.message?.role === 'assistant') {
      this.isStreaming = true;
    } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
      this.isStreaming = false;
    } else if (event.type === 'tool_execution_start') {
      this.isPromptRunning = true;
      this.isStreaming = false;
    } else if (event.type === 'tool_execution_end') {
      this.isPromptRunning = true;
    }

    // Fatal extension errors on startup (e.g. ProfileBusyError / lock held by another process).
    // The Pi RPC process cannot recover because openProfile only runs once during session_start.
    // Stop the process immediately so subsequent requests can retry with a fresh process.
    if (event.type === 'extension_error' && (event.event === 'session_start' || (event.error && String(event.error).includes('Profile already running')))) {
      this.stop();
    }

    if (event.type === 'extension_ui_request') {
      this.awaitingInput = true;
    } else if (event.type === 'extension_ui_response' || event.type === 'turn_end') {
      this.awaitingInput = false;
    }

    // Track streaming text to capture assistant response
    if (event.type === 'message_update' && event.delta) {
      this.currentStreamingText += event.delta;
    } else if (event.type === 'turn_start') {
      this.currentStreamingText = '';
    }

    // Track tool execution to decorate subagents
    if (event.type === 'tool_execution_start') {
      const callId = event.toolCallId || event.id;
      if (callId) {
        this.currentToolCalls.set(callId, {
          toolName: event.toolName,
          args: event.args || {},
        });
      }
    } else if (event.type === 'tool_execution_end') {
      const callId = event.toolCallId || event.id;
      const tracked = callId ? this.currentToolCalls.get(callId) : null;

      if (tracked?.toolName === 'spawn' || event.toolName === 'spawn') {
        const text = typeof event.result === 'string' ? event.result : (event.result?.text || '');
        const match = text.match(/Started:\s*([a-f0-9,\s]+)/i);
        if (match) {
          const ids = match[1].split(',').map(s => s.trim()).filter(Boolean);
          if (ids.length > 0) {
            const firstId = ids[0];
            const info = getSubagentRunInfo(firstId);
            const task = tracked?.args?.tasks?.[0]?.task || tracked?.args?.task || 'Subagent task';
            event = {
              ...event,
              details: {
                kind: 'pi-web-subagent',
                sessionId: firstId,
                parentSessionId: this.profile,
                description: task.slice(0, 100),
                status: info?.status || 'running',
                runInBackground: true,
                createdAt: info?.createdAt || new Date().toISOString(),
              },
            };
          }
        }
      }

      if (callId) this.currentToolCalls.delete(callId);
    }

    // Keep buffer of recent events
    this.recentEvents.push(event);
    if (this.recentEvents.length > this.maxRecentEvents) {
      this.recentEvents.shift();
    }

    // Broadcast to SSE clients
    for (const client of this.clients) {
      this.sendSseToClient(client, event);
    }

    this.emit('event', event);
  }

  rawSend(command) {
    this.touch();
    if (!this.process || !this.isAlive) {
      this.start();
    }

    return new Promise((resolve, reject) => {
      const line = JSON.stringify(command) + '\n';
      const onResponse = (event) => {
        if (event.type === 'response' && event.command === command.type) {
          this.off('event', onResponse);
          if (event.error && typeof event.error === 'string' && event.error.includes('Profile already running')) {
            this.stop();
          }
          resolve(event.result ?? event.data ?? event);
        }
      };

      this.on('event', onResponse);
      const timeout = setTimeout(() => {
        this.off('event', onResponse);
        resolve({ success: true, pending: true });
      }, 5000);

      this.process.stdin.write(line, (err) => {
        if (err) {
          clearTimeout(timeout);
          this.off('event', onResponse);
          reject(err);
        }
      });
    });
  }

  async send(command) {
    this.touch();

    // 1. Tools tab support: mock get_tools / set_tools
    if (command.type === 'get_tools') {
      return CORE_TOOLS;
    }
    if (command.type === 'set_tools') {
      return { success: true };
    }

    // 2. Tree navigation (Edit from here / branch switch)
    if (command.type === 'navigate_tree') {
      const result = navigateProfileTree(this.profile, command.targetId);
      return { cancelled: result.cancelled };
    }

    // 3. Model switching (sync main and compactor)
    if (command.type === 'set_model') {
      const p = command.provider || 'cliproxyapi';
      let m = command.modelId || 'gemini-3.8-flash-high';
      if (m.includes('/')) {
        m = m.split('/').slice(1).join('/');
      }
      syncModelAndCompactor(this.profile, {
        provider: p,
        modelId: m,
      });
      let result = { provider: p, id: m };
      if (this.process && this.isAlive) {
        try {
          const res = await this.rawSend({ type: 'set_model', provider: p, modelId: m });
          if (res && (res.provider || res.id)) {
            result = { provider: res.provider || p, id: res.id || m };
          }
        } catch {}
      }
      return result;
    }

    // 4. Thinking level change (sync main and compactor)
    if (command.type === 'set_thinking_level') {
      syncModelAndCompactor(this.profile, {
        thinkingLevel: command.level || command.thinkingLevel,
      });
      if (this.process && this.isAlive) {
        await this.rawSend(command).catch(() => {});
      }
      return { success: true };
    }

    // 5. System Prompt & State tab support
    if (command.type === 'get_state') {
      let baseState = {};
      if (this.process && this.isAlive) {
        try {
          baseState = await this.rawSend(command);
        } catch {}
      }

      const dir = path.join(getProfilesDir(), this.profile);
      const configFile = path.join(dir, 'config.json');
      let currentModel = baseState?.model || { id: 'gemini-3.8-flash-high', provider: 'cliproxyapi' };
      let currentThinking = baseState?.thinkingLevel || 'high';

      if (fs.existsSync(configFile)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
          if (cfg.main?.model) {
            const parts = cfg.main.model.split('/');
            currentModel = parts.length > 1
              ? { provider: parts[0], id: parts.slice(1).join('/') }
              : { provider: cfg.main.provider || 'cliproxyapi', id: cfg.main.model };
          }
          if (cfg.main?.thinking) currentThinking = cfg.main.thinking;
        } catch {}
      }

      const running = this.isRunning();
      const streaming = Boolean(baseState?.isStreaming || this.isStreaming);

      return {
        ...baseState,
        sessionId: this.profile,
        model: currentModel,
        thinkingLevel: currentThinking,
        tools: CORE_TOOLS,
        systemPrompt: getProfileSystemPrompt(this.profile),
        isStreaming: streaming,
        isPromptRunning: running,
      };
    }

    // 6. Prompt command (handling branching or trunk)
    if (command.type === 'prompt') {
      this.isPromptRunning = true;
      const transcript = getProfileTranscript(this.profile);
      const profileDir = path.join(getProfilesDir(), this.profile);
      const branchState = readBranchState(profileDir);
      const activeLeafId = branchState.activeLeafId;

      // Check if prompt is branching from an earlier entry
      const lastEntryId = transcript?.lastEntryId || transcript?.leafId;
      const isBranching = activeLeafId && lastEntryId && activeLeafId !== lastEntryId;

      if (isBranching) {
        // Record user message on branch
        const userEntryId = `entry_b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const userEntry = {
          id: userEntryId,
          parentId: activeLeafId,
          type: 'message',
          timestamp: new Date().toISOString(),
          message: {
            role: 'user',
            content: command.message,
            timestamp: Date.now(),
          },
        };
        addBranchEntry(this.profile, userEntry);

        // Send prompt to agent process and capture assistant reply
        this.currentStreamingText = '';
        const sendPromise = this.rawSend(command);

        // When done, record assistant message on branch
        sendPromise.then(() => {
          const assistantText = this.currentStreamingText.trim();
          if (assistantText) {
            const assistantEntry = {
              id: `entry_b_${Date.now().toString(36)}_resp`,
              parentId: userEntryId,
              type: 'message',
              timestamp: new Date().toISOString(),
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: assistantText }],
                timestamp: Date.now(),
              },
            };
            addBranchEntry(this.profile, assistantEntry);
          }
        }).catch(() => {});

        return sendPromise;
      }

      // Normal trunk prompt: clear stale activeLeafId so view follows trunk
      if (branchState.activeLeafId && (!branchState.branchedEntries || branchState.branchedEntries.length === 0)) {
        branchState.activeLeafId = null;
        try { writeBranchState(profileDir, branchState); } catch {}
      }

      return this.rawSend(command);
    }

    // Fallback for other commands
    return this.rawSend(command);
  }

  abort() {
    this.touch();
    this.isPromptRunning = false;
    this.isStreaming = false;
    this.externalActive = false;
    if (this.process && this.isAlive) {
      try {
        this.process.kill('SIGINT');
      } catch {}
    }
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

    // Scan highest existing index and check if last turn is in progress
    try {
      const files = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort();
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
      // If we are actively running an internal process, it handles its own events
      if (this.process && this.isAlive && this.isPromptRunning) return;

      try {
        const files = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort();
        if (files.length === 0) return;
        const lastFile = path.join(mainDir, files[files.length - 1]);
        const content = fs.readFileSync(lastFile, 'utf8');
        const lines = content.split('\n');

        // Since new trunk entries appeared, ensure activeLeafId is reset if not on a virtual branch
        const profileDir = path.join(getProfilesDir(), this.profile);
        const branchState = readBranchState(profileDir);
        if (branchState.activeLeafId && (!branchState.branchedEntries || branchState.branchedEntries.length === 0)) {
          branchState.activeLeafId = null;
          try { writeBranchState(profileDir, branchState); } catch {}
        }

        for (const line of lines) {
          if (!line.trim()) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (typeof row.i !== 'number' || row.i <= lastSeenIndex) continue;

          lastSeenIndex = row.i;

          if (row.kind === 'user') {
            this.externalActive = true;
            this.lastExternalActivityAt = Date.now();
            const matches = [...(row.text || '').matchAll(IMAGE_REF_REGEX)];
            const hashes = matches.map(m => m[1]);
            const cleanText = (row.text || '')
              .replace(PI_IMAGE_NOTE_REGEX, '')
              .replace(IMAGE_REF_REGEX, '')
              .trim();

            let content;
            if (hashes.length > 0) {
              const imageBlocks = hashes.map(hash => ({
                type: 'image',
                source: {
                  type: 'url',
                  url: `/api/sessions/${encodeURIComponent(this.profile)}/images/${hash}`,
                },
              }));
              content = cleanText ? [{ type: 'text', text: cleanText }, ...imageBlocks] : imageBlocks;
            } else {
              content = row.text || '';
            }

            const userMsg = { role: 'user', content, timestamp: row.date ? new Date(row.date).getTime() : Date.now() };
            this.broadcast({ type: 'agent_start' });
            this.broadcast({ type: 'message_start', message: userMsg });
            this.broadcast({ type: 'message_end', message: userMsg });
          } else if (row.kind === 'talk') {
            this.externalActive = false;
            this.lastExternalActivityAt = Date.now();
            const talkMsg = { role: 'assistant', content: [{ type: 'text', text: row.text || '' }], timestamp: row.date ? new Date(row.date).getTime() : Date.now() };
            this.broadcast({ type: 'message_start', message: talkMsg });
            this.broadcast({ type: 'message_end', message: talkMsg });
            this.broadcast({ type: 'agent_end' });
            this.broadcast({ type: 'agent_settled' });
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
            this.broadcast({
              type: 'tool_execution_start',
              toolCallId: `call_${row.i}`,
              toolName,
              args,
            });
          } else if (row.kind === 'echo') {
            this.externalActive = true;
            this.lastExternalActivityAt = Date.now();
            this.broadcast({
              type: 'tool_execution_end',
              toolCallId: `call_${row.i - 1}`,
              result: { text: row.text || '' },
            });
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

    // Send connected event so client AgentEventConnection marks the stream as ready
    this.sendSseToClient(res, {
      type: 'connected',
      sessionId: this.profile,
      isStreaming: this.isRunning(),
      pendingExtensionUiIds: [],
    });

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
      if (this.clients.size === 0 && this.isAlive) {
        this.stop();
      }
    }, config.idleTimeoutMs);
    this.idleTimer.unref();
  }

  hasRecentDiskActivity(maxAgeMs = 30000) {
    try {
      const mainDir = path.join(getProfilesDir(), this.profile, 'main');
      if (fs.existsSync(mainDir)) {
        const files = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort();
        if (files.length > 0) {
          const lastFilePath = path.join(mainDir, files[files.length - 1]);
          const stat = fs.statSync(lastFilePath);
          if (Date.now() - stat.mtimeMs >= maxAgeMs) return false;
          const content = fs.readFileSync(lastFilePath, 'utf8');
          const lines = content.trim().split('\n');
          if (lines.length > 0) {
            const last = JSON.parse(lines[lines.length - 1]);
            if (last.kind === 'talk') return false;
            if (last.kind === 'user' || last.kind === 'tool' || last.kind === 'echo') return true;
          }
        }
      }
    } catch {}
    return false;
  }

  isRunning() {
    if (this.isAlive && this.isPromptRunning) return true;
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
    this.externalActive = false;
    this.process = null;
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
          if (ent.isDirectory()) {
            const id = ent.name;
            if (running.has(id)) continue;
            if (hasUnsettledSubagents(id)) {
              running.add(id);
            }
          }
        }
      }
    } catch {}
    return Array.from(running);
  }

  stopAll() {
    for (const session of this.sessions.values()) {
      session.stop();
    }
    this.sessions.clear();
  }
}

export const agentPool = new AgentPool();
