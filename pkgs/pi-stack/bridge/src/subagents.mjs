import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { getProfilesDir } from './config.mjs';
import { resolveProjectInfo } from './project-info.mjs';

export function mapOptchatStateToSubagentStatus(state) {
  switch (state) {
    case 'starting': return 'starting';
    case 'queued': return 'queued';
    case 'running': return 'running';
    case 'waiting': return 'running';
    case 'stopping': return 'running';
    case 'paused': return 'running';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'stopped': return 'aborted';
    case 'aborted': return 'aborted';
    case 'interrupted': return 'interrupted';
    default: return 'completed';
  }
}

export function isSubagentRunActive(state) {
  return state === 'running' || state === 'waiting' || state === 'stopping' || state === 'paused' || state === 'starting' || state === 'queued';
}

let cachedUnixSockets = null;
let cachedUnixSocketsAt = 0;

function getListeningUnixSocketPaths() {
  const now = Date.now();
  if (cachedUnixSockets && now - cachedUnixSocketsAt < 1000) {
    return cachedUnixSockets;
  }
  const set = new Set();
  try {
    const raw = fs.readFileSync('/proc/net/unix', 'utf8');
    for (const line of raw.split('\n')) {
      const idx = line.indexOf(' /');
      if (idx !== -1) {
        set.add(line.slice(idx + 1).trim());
      }
    }
  } catch {}
  cachedUnixSockets = set;
  cachedUnixSocketsAt = now;
  return set;
}

export function isProfileOwnerAlive(profileName, fallbackMtimeMs = 0) {
  const profileDir = path.join(getProfilesDir(), profileName);
  const lockSock = path.join(profileDir, 'lock.sock');
  if (fs.existsSync(lockSock)) {
    const sockets = getListeningUnixSocketPaths();
    return sockets.has(lockSock);
  }
  // If no lock.sock exists at all (e.g. synthetic test fixture), treat recent runs (<60s) as active
  if (fallbackMtimeMs > 0 && Date.now() - fallbackMtimeMs < 60_000) {
    return true;
  }
  return false;
}

export function getEffectiveSubagentState(rec) {
  const rawState = rec?.run?.state;
  if (!isSubagentRunActive(rawState)) return rawState;
  const mtimeMs = rec.metaMtimeMs || (typeof rec?.run?.started === 'number' ? rec.run.started : 0);
  if (!isProfileOwnerAlive(rec.profile, mtimeMs)) {
    return 'interrupted';
  }
  return rawState;
}

function parseModelChoiceString(rawModel, fallbackProvider = 'cliproxyapi', fallbackModelId = 'gemini-helium-pool') {
  if (!rawModel || typeof rawModel !== 'string') {
    return { provider: fallbackProvider, modelId: fallbackModelId };
  }
  const slash = rawModel.indexOf('/');
  if (slash > 0) {
    return { provider: rawModel.slice(0, slash), modelId: rawModel.slice(slash + 1) };
  }
  return { provider: fallbackProvider, modelId: rawModel };
}

function getThinkingPreview(thinking) {
  return String(thinking || '').trimStart().match(/^[^\r\n]{0,240}/u)?.[0].trimEnd() ?? '';
}

function normalizeMessageBlocks(msg, options = {}) {
  if (!msg || typeof msg !== 'object') return msg;
  if (msg.role === 'system') return null;

  if (msg.role === 'user') {
    if (typeof msg.content === 'string') {
      const taskMarker = '\n\nYour task:\n';
      const idx = msg.content.indexOf(taskMarker);
      if (msg.content.startsWith('<chat>\n') && idx !== -1) {
        return { ...msg, content: msg.content.slice(idx + taskMarker.length) };
      }
      return msg;
    }
    if (Array.isArray(msg.content)) {
      const taskMarker = '\n\nYour task:\n';
      const mapped = msg.content.map((b) => {
        if (b && b.type === 'text' && typeof b.text === 'string' && b.text.startsWith('<chat>\n')) {
          const idx = b.text.indexOf(taskMarker);
          if (idx !== -1) return { ...b, text: b.text.slice(idx + taskMarker.length) };
        }
        return b;
      });
      return { ...msg, content: mapped };
    }
    return msg;
  }

  if (msg.role === 'assistant') {
    const rawContent = typeof msg.content === 'string'
      ? [{ type: 'text', text: msg.content }]
      : Array.isArray(msg.content) ? msg.content : [];

    const content = rawContent.map((block) => {
      if (!block || typeof block !== 'object') return block;
      if (block.type === 'toolCall') {
        return {
          type: 'toolCall',
          toolCallId: block.toolCallId || block.id || '',
          toolName: block.toolName || block.name || '',
          input: (block.input && typeof block.input === 'object' && !Array.isArray(block.input))
            ? block.input
            : ((block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)) ? block.arguments : {}),
        };
      }
      if (block.type === 'thinking') {
        const rawThinking = typeof block.thinking === 'string' ? block.thinking : '';
        if (options.deferThinking && rawThinking.trim() !== '') {
          return {
            type: 'thinking',
            thinking: getThinkingPreview(rawThinking),
            deferred: true,
          };
        }
        return { type: 'thinking', thinking: rawThinking };
      }
      if (block.type === 'text') {
        return { type: 'text', text: typeof block.text === 'string' ? block.text : '' };
      }
      return block;
    });

    return {
      ...msg,
      content,
    };
  }

  if (msg.role === 'toolResult') {
    return {
      ...msg,
      toolCallId: msg.toolCallId || msg.id || '',
      toolName: msg.toolName || msg.name || 'tool',
      content: Array.isArray(msg.content)
        ? msg.content
        : [{ type: 'text', text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') }],
    };
  }

  return msg;
}

const subagentMetaCache = new Map();
const orphanJsonlHeaderCache = new Map();

function readSubagentRecordsForProfile(profileName) {
  const runsDir = path.join(getProfilesDir(), profileName, 'runs');
  if (!fs.existsSync(runsDir)) return [];

  const records = new Map();
  let files = [];
  try {
    files = fs.readdirSync(runsDir);
  } catch {
    return [];
  }

  for (const mf of files.filter((f) => f.endsWith('.optchat.json')).sort()) {
    try {
      const fullMetaPath = path.join(runsDir, mf);
      const stat = fs.statSync(fullMetaPath);
      const cached = subagentMetaCache.get(fullMetaPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        records.set(cached.record.id, cached.record);
        continue;
      }
      const run = JSON.parse(fs.readFileSync(fullMetaPath, 'utf8'));
      const runId = run.id || mf.replace(/\.optchat\.json$/, '');
      let sessionFile = run.sessionFile || null;
      if (sessionFile && !fs.existsSync(sessionFile)) {
        const candidate = path.join(runsDir, path.basename(sessionFile));
        if (fs.existsSync(candidate)) sessionFile = candidate;
      }
      const record = {
        id: runId,
        profile: profileName,
        metaPath: fullMetaPath,
        metaMtimeMs: stat.mtimeMs,
        run,
        sessionFile,
      };
      subagentMetaCache.set(fullMetaPath, { mtimeMs: stat.mtimeMs, size: stat.size, record });
      records.set(runId, record);
    } catch {}
  }

  const knownFiles = new Set([...records.values()].map((r) => r.sessionFile).filter(Boolean));
  for (const jf of files.filter((f) => f.endsWith('.jsonl')).sort()) {
    const fullPath = path.join(runsDir, jf);
    if (knownFiles.has(fullPath)) continue;
    try {
      const stat = fs.statSync(fullPath);
      let header = null;
      const cachedHeader = orphanJsonlHeaderCache.get(fullPath);
      if (cachedHeader && cachedHeader.mtimeMs === stat.mtimeMs && cachedHeader.size === stat.size) {
        header = cachedHeader.header;
      } else {
        const readLen = Math.min(stat.size, 8192);
        const buf = Buffer.allocUnsafe(readLen);
        const fd = fs.openSync(fullPath, 'r');
        let bytesRead = 0;
        try {
          bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        } finally {
          fs.closeSync(fd);
        }
        const firstLine = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0];
        header = firstLine ? JSON.parse(firstLine) : null;
        orphanJsonlHeaderCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, header });
      }
      const runId = header?.id || jf.replace(/\.jsonl$/, '');
      if (records.has(runId)) continue;
      records.set(runId, {
        id: runId,
        profile: profileName,
        metaPath: null,
        metaMtimeMs: stat.mtimeMs,
        run: {
          id: runId,
          task: runId,
          cwd: header?.cwd || os.homedir(),
          model: 'cliproxyapi/gemini-helium-pool',
          thinking: 'high',
          parentSession: profileName,
          depth: 1,
          sessionFile: fullPath,
          started: header?.timestamp ? Date.parse(header.timestamp) : Date.now(),
          state: 'completed',
          guidance: [],
        },
        sessionFile: fullPath,
      });
    } catch {}
  }

  return [...records.values()];
}

export function findSubagent(id) {
  const profilesDir = getProfilesDir();
  if (!fs.existsSync(profilesDir)) return null;

  let profiles = [];
  try {
    profiles = fs.readdirSync(profilesDir);
  } catch {
    return null;
  }

  for (const prof of profiles) {
    if (prof.startsWith('.') || prof.includes('__b_')) continue;
    const records = readSubagentRecordsForProfile(prof);
    for (const rec of records) {
      if (rec.id === id || (rec.sessionFile && (rec.sessionFile === id || path.basename(rec.sessionFile, '.jsonl') === id))) {
        return rec;
      }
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
  const description = (run.title || run.task || found.id).slice(0, 120).replace(/\n/g, ' ');

  return {
    sessionId: found.id,
    sessionPath: sessionFile || '',
    parentSessionId: run.parentId || profile,
    parentToolCallId: run.parentToolCallId || `spawn_${found.id}`,
    profile: 'optchat',
    description,
    task: run.task || '',
    runInBackground: true,
    status: mapOptchatStateToSubagentStatus(getEffectiveSubagentState(found)),
    createdAt: started,
    ...(completedAt ? { completedAt } : {}),
    ...(run.report ? { result: run.report } : (run.handoff?.text ? { result: run.handoff.text } : {})),
    ...(run.handoff?.reason && run.state === 'failed' ? { error: run.handoff.reason } : {}),
  };
}

const subagentFileCache = new Map();

function parseSubagentFileContents(actualFile, run) {
  let stat = null;
  if (actualFile) {
    try {
      stat = fs.statSync(actualFile);
    } catch {}
  }
  const cacheKey = actualFile ? `${actualFile}:${run.started || 0}:${run.model || ''}:${run.thinking || ''}` : null;
  if (cacheKey && stat) {
    const cached = subagentFileCache.get(cacheKey);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.parsed;
    }
  }

  const entries = [];
  const rawEntries = [];
  let leafId = null;
  let prevEntryId = null;
  let headerCwd = run.cwd || os.homedir();
  let headerTimestamp = typeof run.started === 'number' ? new Date(run.started).toISOString() : new Date().toISOString();
  let model = parseModelChoiceString(run.model);
  let thinkingLevel = run.thinking || 'high';

  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let userMessages = 0;
  let assistantMessages = 0;

  if (actualFile && stat) {
    const lines = fs.readFileSync(actualFile, 'utf8').split('\n').filter(Boolean);
    for (const l of lines) {
      let row;
      try { row = JSON.parse(l); } catch { continue; }

      if (row.type === 'session') {
        if (row.cwd) headerCwd = row.cwd;
        if (row.timestamp) headerTimestamp = row.timestamp;
        continue;
      }
      if (row.type === 'model_change') {
        model = { provider: row.provider || model.provider, modelId: row.modelId || model.modelId };
        continue;
      }
      if (row.type === 'thinking_level_change') {
        thinkingLevel = row.thinkingLevel || thinkingLevel;
        continue;
      }

      if (row.type === 'message' && row.message) {
        if (row.message.role === 'system') continue;
        const entryId = row.id || `entry_${entries.length + 1}`;
        rawEntries.push({ ...row, id: entryId });

        const usage = row.message.usage;
        if (usage && typeof usage === 'object') {
          tokens.input += usage.input || 0;
          tokens.output += usage.output || 0;
          tokens.cacheRead += usage.cacheRead || 0;
          tokens.cacheWrite += usage.cacheWrite || 0;
          tokens.total += usage.totalTokens || ((usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0));
          cost += usage.cost?.total || 0;
        }

        if (row.message.role === 'user') userMessages++;
        if (row.message.role === 'assistant') {
          assistantMessages++;
          if (Array.isArray(row.message.content)) {
            toolCalls += row.message.content.filter((b) => b && b.type === 'toolCall').length;
          }
          if (row.message.model) {
            model = { provider: row.message.provider || model.provider, modelId: row.message.model };
          }
        }
        if (row.message.role === 'toolResult') toolResults++;

        const normalizedFull = normalizeMessageBlocks(
          {
            ...row.message,
            timestamp: row.message.timestamp ?? (row.timestamp ? new Date(row.timestamp).getTime() : Date.now()),
          },
          { deferThinking: false },
        );
        if (!normalizedFull) continue;

        const normalizedDeferred = normalizeMessageBlocks(normalizedFull, { deferThinking: true });
        entries.push({
          id: entryId,
          parentId: row.parentId ?? prevEntryId,
          type: 'message',
          timestamp: row.timestamp || new Date(normalizedFull.timestamp || Date.now()).toISOString(),
          messageFull: normalizedFull,
          messageDeferred: normalizedDeferred,
        });
        prevEntryId = entryId;
        leafId = entryId;
      }
    }
  }

  let tree = [];
  if (entries.length > 0) {
    const first = entries[0];
    const compressed = entries.slice(1).map((e) => e.id);
    tree = [{
      entry: {
        id: first.id,
        parentId: null,
        type: first.type,
        timestamp: first.timestamp,
      },
      children: [],
      ...(compressed.length > 0 ? { compressedEntryIds: compressed } : {}),
    }];
  }

  const parsed = {
    entries,
    rawEntries,
    leafId,
    headerCwd,
    headerTimestamp,
    model,
    thinkingLevel,
    tokens,
    cost: Number(cost.toFixed(6)),
    toolCalls,
    toolResults,
    userMessages,
    assistantMessages,
    tree,
  };

  if (cacheKey && stat) {
    subagentFileCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  }
  return parsed;
}

export function parseSubagentSessionFile(sessionFile, id, profile, options = {}, preFound = undefined) {
  const found = preFound !== undefined ? preFound : findSubagent(id);
  const run = found?.run || {};
  const actualFile = sessionFile || found?.sessionFile;
  const parentProfile = profile || found?.profile || 'default';

  const parsed = parseSubagentFileContents(actualFile, run);
  const { entries, rawEntries, leafId, headerCwd, headerTimestamp, model, thinkingLevel, tokens, cost, toolCalls, toolResults, userMessages, assistantMessages, tree } = parsed;

  const beforeIdx = options.before ? entries.findIndex((e) => e.id === options.before) : -1;
  const candidates = beforeIdx !== -1 ? entries.slice(0, beforeIdx) : entries;
  const tail = typeof options.tail === 'number' && options.tail > 0 ? options.tail : 100;
  const sliceStart = Math.max(0, candidates.length - tail);
  const sliced = candidates.slice(sliceStart);

  const status = mapOptchatStateToSubagentStatus(found ? getEffectiveSubagentState(found) : run.state);
  const description = (run.title || run.task || `Subagent ${id}`).slice(0, 120).replace(/\n/g, ' ');
  const projectInfo = resolveProjectInfo(headerCwd);
  const modifiedIso = typeof run.ended === 'number'
    ? new Date(run.ended).toISOString()
    : (entries[entries.length - 1]?.timestamp || headerTimestamp);

  const allProfileRecords = readSubagentRecordsForProfile(parentProfile);
  const validParentId = run.parentId && allProfileRecords.some((r) => r.id === run.parentId)
    ? run.parentId
    : parentProfile;

  return {
    sessionId: id,
    filePath: actualFile || '',
    rawEntries,
    info: {
      path: actualFile || '',
      id,
      cwd: headerCwd,
      name: run.title || undefined,
      created: headerTimestamp,
      modified: modifiedIso,
      messageCount: entries.length,
      firstMessage: description,
      parentSessionId: validParentId,
      projectRoot: projectInfo.projectRoot,
      projectKey: projectInfo.projectKey,
      ...(projectInfo.branch ? { branch: projectInfo.branch } : {}),
      ...(projectInfo.isWorktree ? { isWorktree: true } : {}),
      relation: {
        kind: 'subagent',
        parentSessionId: validParentId,
        profile: 'optchat',
        description,
        status,
      },
    },
    leafId: leafId || 'root',
    tree,
    treeFormat: 'summary',
    snapshotRevision: `subagent:${id}:${status}:${entries.length}`,
    context: {
      messages: sliced.map((e) => options.deferThinking ? e.messageDeferred : e.messageFull),
      entryIds: sliced.map((e) => e.id),
      oldestEntryId: sliced[0]?.id || null,
      hasMore: sliceStart > 0,
      turnsBefore: sliceStart,
      model,
      thinkingLevel,
    },
    stats: {
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: entries.length,
      tokens,
      cost,
    },
    totalActiveMs: typeof run.ended === 'number' && typeof run.started === 'number' ? Math.max(0, run.ended - run.started) : 0,
  };
}

export function getSubagentThinkingBlock(id, entryId, blockIndex) {
  const parsed = parseSubagentSessionFile(null, id, null, { deferThinking: false });
  if (!parsed) return null;
  const entry = parsed.rawEntries.find((e) => e.id === entryId);
  if (!entry || entry.message?.role !== 'assistant' || !Array.isArray(entry.message.content)) return null;
  const block = entry.message.content[blockIndex];
  if (!block || block.type !== 'thinking') return null;
  return typeof block.thinking === 'string' ? block.thinking : '';
}

export function getSubagentStats(id) {
  const parsed = parseSubagentSessionFile(null, id, null, { deferThinking: false });
  if (!parsed) return null;
  return {
    tokens: parsed.stats.tokens,
    cost: parsed.stats.cost,
    toolCalls: parsed.stats.toolCalls,
    totalActiveMs: parsed.totalActiveMs,
    model: parsed.context.model,
    thinkingLevel: parsed.context.thinkingLevel,
  };
}

export function listAllSubagentSessions() {
  const profilesDir = getProfilesDir();
  if (!fs.existsSync(profilesDir)) return [];

  let profiles = [];
  try {
    profiles = fs.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const sessions = [];
  for (const ent of profiles) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.includes('__b_')) continue;
    const records = readSubagentRecordsForProfile(ent.name);
    for (const rec of records) {
      const parsed = parseSubagentSessionFile(rec.sessionFile, rec.id, ent.name, { deferThinking: true }, rec);
      if (parsed?.info) {
        sessions.push(parsed.info);
      }
    }
  }

  return sessions;
}

export function getRunningSubagentIds() {
  const profilesDir = getProfilesDir();
  if (!fs.existsSync(profilesDir)) return [];

  const runningIds = [];
  try {
    const profiles = fs.readdirSync(profilesDir, { withFileTypes: true });
    for (const ent of profiles) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.includes('__b_')) continue;
      for (const rec of readSubagentRecordsForProfile(ent.name)) {
        if (isSubagentRunActive(getEffectiveSubagentState(rec))) {
          runningIds.push(rec.id);
        }
      }
    }
  } catch {}
  return runningIds;
}

export function getProfilesWithActiveSubagents() {
  const profilesDir = getProfilesDir();
  if (!fs.existsSync(profilesDir)) return [];

  const activeProfiles = [];
  try {
    const profiles = fs.readdirSync(profilesDir, { withFileTypes: true });
    for (const ent of profiles) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.includes('__b_')) continue;
      if (hasUnsettledSubagents(ent.name)) {
        activeProfiles.push(ent.name);
      }
    }
  } catch {}
  return activeProfiles;
}

let nextSocketRequestId = 1;

export async function sendSocketAction(profile, action, timeoutMs = 5000) {
  const base = path.resolve(getProfilesDir());
  const raw = String(profile ?? '');
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw === '.' || raw === '..') {
    throw new Error(`Invalid profile id: ${raw}`);
  }
  const profileDir = path.resolve(base, raw);
  if (path.dirname(profileDir) !== base) {
    throw new Error(`Invalid profile path: ${raw}`);
  }
  const socketPath = path.join(profileDir, 'windows.sock');
  if (!fs.existsSync(socketPath)) {
    throw new Error(`Profile ${profile} windows.sock not available`);
  }

  const reqId = nextSocketRequestId++;
  // Never let payload fields overwrite protocol envelope keys (kind / id).
  const payload = { ...action, kind: 'request', id: reqId };

  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.destroy(); } catch {}
      fn(val);
    };
    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify(payload) + '\n');
    });
    const timer = setTimeout(() => {
      finish(reject, new Error(`Timed out waiting for windows.sock reply from ${profile}`));
    }, timeoutMs);

    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const frame = JSON.parse(line);
          if (frame.kind === 'reply' && frame.id === reqId) {
            if (frame.error) finish(reject, new Error(String(frame.error)));
            else finish(resolve, frame.text ?? true);
            return;
          }
        } catch {}
      }
    });
    client.on('error', (err) => finish(reject, err));
    client.on('close', () => {
      if (!settled) finish(reject, new Error(`windows.sock closed before reply from ${profile}`));
    });
  });
}

export function hasUnsettledSubagents(profile) {
  const records = readSubagentRecordsForProfile(profile);
  return records.some((rec) => isSubagentRunActive(getEffectiveSubagentState(rec)));
}
