import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { getProfilesDir } from './config.mjs';

function mapOptchatStateToSubagentStatus(state) {
  switch (state) {
    case 'running': return 'running';
    case 'waiting': return 'waiting';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'stopped': return 'aborted';
    case 'interrupted': return 'interrupted';
    case 'paused': return 'waiting';
    default: return 'running';
  }
}

export function findSubagent(id) {
  const profilesDir = getProfilesDir();
  if (!fs.existsSync(profilesDir)) return null;

  const profiles = fs.readdirSync(profilesDir);
  for (const prof of profiles) {
    const runsDir = path.join(profilesDir, prof, 'runs');
    if (!fs.existsSync(runsDir)) continue;

    // Direct match: <id>.optchat.json
    const directMeta = path.join(runsDir, `${id}.optchat.json`);
    if (fs.existsSync(directMeta)) {
      try {
        const run = JSON.parse(fs.readFileSync(directMeta, 'utf8'));
        return {
          id,
          profile: prof,
          run,
          sessionFile: run.sessionFile || null,
        };
      } catch {}
    }

    // Match by session UUID or scan all runs
    const metaFiles = fs.readdirSync(runsDir).filter(f => f.endsWith('.optchat.json'));
    for (const mf of metaFiles) {
      try {
        const run = JSON.parse(fs.readFileSync(path.join(runsDir, mf), 'utf8'));
        if (run.id === id || (run.sessionFile && run.sessionFile.includes(id))) {
          return {
            id: run.id,
            profile: prof,
            run,
            sessionFile: run.sessionFile || null,
          };
        }
      } catch {}
    }
  }

  return null;
}

export function getSubagentRunInfo(id) {
  const found = findSubagent(id);
  if (!found) return null;

  const { run, profile, sessionFile } = found;
  const started = typeof run.started === 'number' ? new Date(run.started).toISOString() : (run.started || new Date().toISOString());
  const completedAt = typeof run.ended === 'number' ? new Date(run.ended).toISOString() : (run.ended || undefined);

  return {
    sessionId: found.id,
    sessionPath: sessionFile || '',
    parentSessionId: profile,
    parentToolCallId: `spawn_${found.id}`,
    profile: 'optchat',
    description: run.task ? run.task.slice(0, 120).replace(/\n/g, ' ') : found.id,
    task: run.task || '',
    runInBackground: true,
    status: mapOptchatStateToSubagentStatus(run.state),
    createdAt: started,
    ...(completedAt ? { completedAt } : {}),
    ...(run.report ? { result: run.report } : (run.handoff?.text ? { result: run.handoff.text } : {})),
    ...(run.handoff?.reason && run.state === 'failed' ? { error: run.handoff.reason } : {}),
  };
}

export function parseSubagentSessionFile(sessionFile, id, profile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return null;

  const lines = fs.readFileSync(sessionFile, 'utf8').split('\n').filter(Boolean);
  const messages = [];
  const entries = [];
  let leafId = null;
  let prevEntryId = null;

  for (const l of lines) {
    let row;
    try { row = JSON.parse(l); } catch { continue; }

    if (row.type === 'message' && row.message) {
      const msg = {
        role: row.message.role,
        content: row.message.content,
        timestamp: row.timestamp ? new Date(row.timestamp).getTime() : Date.now(),
      };
      const entryId = row.id || `entry_${entries.length + 1}`;
      messages.push(msg);
      entries.push({
        id: entryId,
        parentId: row.parentId || prevEntryId,
        type: 'message',
        timestamp: row.timestamp || new Date().toISOString(),
        message: msg,
      });
      prevEntryId = entryId;
      leafId = entryId;
    }
  }

  let tree = [];
  if (entries.length > 0) {
    let current = {
      entry: {
        id: entries[0].id,
        parentId: null,
        type: entries[0].type,
        timestamp: entries[0].timestamp,
      },
      children: [],
    };
    tree = [current];
    for (let i = 1; i < entries.length; i++) {
      const next = {
        entry: {
          id: entries[i].id,
          parentId: entries[i].parentId,
          type: entries[i].type,
          timestamp: entries[i].timestamp,
        },
        children: [],
      };
      current.children.push(next);
      current = next;
    }
  }

  return {
    sessionId: id,
    filePath: sessionFile,
    info: {
      path: sessionFile,
      id,
      cwd: os.homedir(),
      name: `Subagent ${id}`,
      created: entries[0]?.timestamp || new Date().toISOString(),
      modified: entries[entries.length - 1]?.timestamp || new Date().toISOString(),
      messageCount: messages.length,
      firstMessage: messages[0]?.content ? (typeof messages[0].content === 'string' ? messages[0].content : JSON.stringify(messages[0].content).slice(0, 100)) : id,
      parentSessionId: profile,
      projectRoot: os.homedir(),
      projectKey: os.homedir(),
      relation: {
        kind: 'subagent',
        parentSessionId: profile,
        profile: 'optchat',
        description: `Subagent ${id}`,
        status: 'completed',
      },
    },
    leafId: leafId || 'root',
    tree,
    treeFormat: 'summary',
    snapshotRevision: `subagent:${id}:${messages.length}`,
    context: {
      messages,
      entryIds: entries.map(e => e.id),
      oldestEntryId: entries[0]?.id || null,
      hasMore: false,
      turnsBefore: 0,
      model: { provider: 'cliproxyapi', modelId: 'gemini-3.8-flash-high' },
      thinkingLevel: 'high',
    },
    stats: {
      userMessages: messages.filter(m => m.role === 'user').length,
      assistantMessages: messages.filter(m => m.role === 'assistant').length,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: messages.length,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
    },
    totalActiveMs: 0,
  };
}

export async function sendSocketAction(profile, action) {
  const socketPath = path.join(getProfilesDir(), profile, 'windows.sock');
  if (!fs.existsSync(socketPath)) {
    throw new Error(`Profile ${profile} windows.sock not available`);
  }

  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify(action) + '\n');
      setTimeout(() => {
        client.end();
        resolve(true);
      }, 100);
    });

    client.on('error', (err) => {
      reject(err);
    });
  });
}

export function hasUnsettledSubagents(profile) {
  const profilesDir = getProfilesDir();
  const runsDir = path.join(profilesDir, profile, 'runs');
  if (!fs.existsSync(runsDir)) return false;

  try {
    const files = fs.readdirSync(runsDir).filter(f => f.endsWith('.optchat.json'));
    for (const file of files) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
        if (['running', 'waiting', 'paused'].includes(meta.state)) {
          return true;
        }
      } catch {}
    }
  } catch {}

  return false;
}

