import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { config, getProfilesDir } from './config.mjs';
import { getSubagentRunInfo } from './subagents.mjs';
import {
  readBranchState,
  writeBranchState,
  navigateProfileTree,
  addBranchEntry,
  getProfileTranscript,
} from './profiles.mjs';

export const CORE_TOOLS = [
  { name: 'read', description: 'Read a file' },
  { name: 'bash', description: 'Run bash commands in workspace' },
  { name: 'edit', description: 'Edit a file with targeted replacements' },
  { name: 'write', description: 'Write or overwrite a file' },
  { name: 'grep', description: 'Search text in files' },
  { name: 'find', description: 'Find files matching patterns' },
  { name: 'ls', description: 'List files in directory' },
  { name: 'spawn', description: 'Start background subagents' },
  { name: 'tell', description: 'Send message to a subagent' },
  { name: 'models', description: 'List available subagent models' },
  { name: 'zoom', description: 'Inspect memory summaries and chat tree' },
  { name: 'date', description: 'Get timestamp of a message' },
];

function getProfileSystemPrompt(profile) {
  const dir = path.join(getProfilesDir(), profile);
  const agentsFile = path.join(dir, 'AGENTS.md');
  if (fs.existsSync(agentsFile)) {
    try {
      const content = fs.readFileSync(agentsFile, 'utf8').trim();
      if (content) return content;
    } catch {}
  }
  return `You are an AI agent in OptChat profile "${profile}".`;
}

function syncModelAndCompactor(profile, { provider, modelId, thinkingLevel }) {
  const dir = path.join(getProfilesDir(), profile);
  const configFile = path.join(dir, 'config.json');
  if (!fs.existsSync(configFile)) return;

  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const thinking = thinkingLevel || cfg.main?.thinking || cfg.compactor?.thinking || 'high';
    const p = provider || cfg.main?.provider || 'cliproxyapi';
    const m = modelId || cfg.main?.model || 'gemini-3.8-flash-high';

    const choice = {
      provider: p,
      model: m.includes('/') ? m : `${p}/${m}`,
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
    this.awaitingInput = false;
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
    } else if (event.type === 'agent_end' || event.type === 'turn_end' || event.type === 'agent_settled') {
      this.isPromptRunning = false;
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
      try {
        client.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        this.clients.delete(client);
      }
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
      syncModelAndCompactor(this.profile, {
        provider: command.provider,
        modelId: command.modelId,
      });
      if (this.process && this.isAlive) {
        await this.rawSend(command).catch(() => {});
      }
      return { success: true };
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

      return {
        ...baseState,
        sessionId: this.profile,
        model: currentModel,
        thinkingLevel: currentThinking,
        tools: CORE_TOOLS,
        systemPrompt: getProfileSystemPrompt(this.profile),
        isStreaming: false,
        isPromptRunning: false,
      };
    }

    // 6. Prompt command (handling branching or trunk)
    if (command.type === 'prompt') {
      const transcript = getProfileTranscript(this.profile);
      const profileDir = path.join(getProfilesDir(), this.profile);
      const branchState = readBranchState(profileDir);
      const activeLeafId = branchState.activeLeafId;

      // Check if prompt is branching from an earlier entry
      const isBranching = activeLeafId && transcript && activeLeafId !== transcript.leafId;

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

      // Normal trunk prompt
      return this.rawSend(command);
    }

    // Fallback for other commands
    return this.rawSend(command);
  }

  abort() {
    this.touch();
    if (this.process && this.isAlive) {
      try {
        this.process.kill('SIGINT');
      } catch {}
    }
  }

  addClient(res) {
    this.clients.add(res);
    this.touch();

    // Send connected event so client AgentEventConnection marks the stream as ready
    res.write(`data: ${JSON.stringify({
      type: 'connected',
      sessionId: this.profileName,
      isStreaming: this.isRunning(),
      pendingExtensionUiIds: [],
    })}\n\n`);

    res.on('close', () => {
      this.clients.delete(res);
      this.touch();
    });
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

  isRunning() {
    return Boolean(this.isAlive && this.isPromptRunning);
  }

  isAwaitingInput() {
    return Boolean(this.isAlive && this.awaitingInput);
  }

  stop() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const proc = this.process;
    this.isAlive = false;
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
    const running = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.isAlive) running.push(id);
    }
    return running;
  }

  stopAll() {
    for (const session of this.sessions.values()) {
      session.stop();
    }
    this.sessions.clear();
  }
}

export const agentPool = new AgentPool();
