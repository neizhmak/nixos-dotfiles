import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { config, getProfilesDir } from './config.mjs';
import { findSubagent } from './subagents.mjs';

const execFileAsync = promisify(execFile);

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function sanitizeProfileName(raw) {
  if (!raw) return `chat_${Date.now().toString(36)}`;
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 60);
  if (/^[a-z0-9]/.test(clean)) return clean;
  return `p_${clean}`;
}

export function listProfiles() {
  const dir = getProfilesDir();
  if (!fs.existsSync(dir)) return [];

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const profiles = [];

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.includes('__b_')) continue;
    const info = getProfileInfo(ent.name);
    if (info) profiles.push(info);
  }

  // Sort descending by modified date
  profiles.sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime());
  return profiles;
}

export function getProfileInfo(name) {
  const dir = path.join(getProfilesDir(), name);
  if (!fs.existsSync(dir)) return null;

  const stat = fs.statSync(dir);
  let created = stat.birthtime.toISOString();
  let modified = stat.mtime.toISOString();
  let messageCount = 0;
  let firstMessage = '';

  const nameFile = path.join(dir, 'name.txt');
  let displayName = name;
  if (fs.existsSync(nameFile)) {
    try {
      const saved = fs.readFileSync(nameFile, 'utf8').trim();
      if (saved) displayName = saved;
    } catch {}
  }

  const mainDir = path.join(dir, 'main');
  if (fs.existsSync(mainDir)) {
    const mainFiles = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort();
    if (mainFiles.length > 0) {
      // Read first file for first user message
      const firstFilePath = path.join(mainDir, mainFiles[0]);
      try {
        const lines = fs.readFileSync(firstFilePath, 'utf8').split('\n');
        for (const l of lines) {
          if (!l.trim()) continue;
          try {
            const row = JSON.parse(l);
            if (row.kind === 'user' && !firstMessage) {
              firstMessage = (row.text || '').slice(0, 120).trim();
              if (row.date) created = new Date(row.date).toISOString();
              break;
            }
          } catch {}
        }
      } catch {}

      // Fast line count across all main files
      for (const f of mainFiles) {
        try {
          const content = fs.readFileSync(path.join(mainDir, f), 'utf8');
          const lines = content.split('\n');
          for (const l of lines) {
            if (!l.trim()) continue;
            try {
              const row = JSON.parse(l);
              if (row.kind === 'user' || row.kind === 'talk') {
                messageCount++;
                if (row.date) modified = new Date(row.date).toISOString();
              }
            } catch {}
          }
        } catch {}
      }
    }
  }

  // Account for branched entries in messageCount
  const branchState = readBranchState(dir);
  if (branchState.branchedEntries?.length) {
    messageCount += branchState.branchedEntries.length;
  }

  return {
    path: dir,
    id: name,
    cwd: os.homedir(),
    projectRoot: os.homedir(),
    projectKey: os.homedir(),
    name: displayName,
    created,
    modified,
    messageCount,
    firstMessage: firstMessage || displayName,
  };
}

export function createProfile(rawName) {
  const name = sanitizeProfileName(rawName);
  const dir = path.join(getProfilesDir(), name);
  if (fs.existsSync(dir)) return name;

  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'main'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tree'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });

  const defaultConfig = {
    compactor: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
    subagent: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
    main: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(defaultConfig, null, 2) + '\n');

  const defaultAgents = `# OptChat profile: ${name}\n\nThis is the ${name} profile.\n`;
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), defaultAgents);

  if (rawName && rawName !== name) {
    fs.writeFileSync(path.join(dir, 'name.txt'), rawName.trim() + '\n', 'utf8');
  }

  return name;
}

export function deleteProfile(name) {
  const baseDir = getProfilesDir();
  const dir = path.join(baseDir, name);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });

  // Clean up any branch profiles
  try {
    const entries = fs.readdirSync(baseDir);
    for (const ent of entries) {
      if (ent.startsWith(`${name}__b_`)) {
        fs.rmSync(path.join(baseDir, ent), { recursive: true, force: true });
      }
    }
  } catch {}

  return true;
}

export function renameProfile(id, newDisplayName) {
  const dir = path.join(getProfilesDir(), id);
  if (!fs.existsSync(dir)) return false;
  const nameFile = path.join(dir, 'name.txt');
  fs.writeFileSync(nameFile, newDisplayName.trim() + '\n', 'utf8');
  return true;
}

export function forkProfile(sourceId, newTitle) {
  const sourceDir = path.join(getProfilesDir(), sourceId);
  if (!fs.existsSync(sourceDir)) return null;

  const newId = sanitizeProfileName(`${sourceId}_fork_${Date.now().toString(36)}`);
  const newDir = path.join(getProfilesDir(), newId);

  fs.mkdirSync(newDir, { recursive: true });
  for (const sub of ['main', 'tree', 'runs']) {
    fs.mkdirSync(path.join(newDir, sub), { recursive: true });
  }

  for (const file of ['config.json', 'AGENTS.md']) {
    const src = path.join(sourceDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(newDir, file));
  }

  const srcView = path.join(sourceDir, 'view.json');
  if (fs.existsSync(srcView)) fs.copyFileSync(srcView, path.join(newDir, 'view.json'));

  const srcMain = path.join(sourceDir, 'main');
  if (fs.existsSync(srcMain)) {
    for (const f of fs.readdirSync(srcMain)) {
      if (f.endsWith('.jsonl')) fs.copyFileSync(path.join(srcMain, f), path.join(newDir, 'main', f));
    }
  }

  const title = newTitle || `${getProfileInfo(sourceId)?.name || sourceId} (Fork)`;
  fs.writeFileSync(path.join(newDir, 'name.txt'), title + '\n', 'utf8');

  return newId;
}

export function readBranchState(dir) {
  const file = path.join(dir, 'branches.json');
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  return {
    activeLeafId: null,
    branches: {},
    branchedEntries: [],
  };
}

export function writeBranchState(dir, state) {
  const file = path.join(dir, 'branches.json');
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export function navigateProfileTree(name, targetId) {
  const dir = path.join(getProfilesDir(), name);
  if (!fs.existsSync(dir)) return { cancelled: true };
  const state = readBranchState(dir);
  state.activeLeafId = targetId;
  writeBranchState(dir, state);
  return { cancelled: false, leafId: targetId };
}

export function addBranchEntry(name, entry) {
  const dir = path.join(getProfilesDir(), name);
  if (!fs.existsSync(dir)) return null;
  const state = readBranchState(dir);
  if (!state.branchedEntries) state.branchedEntries = [];
  state.branchedEntries.push(entry);
  state.activeLeafId = entry.id;
  writeBranchState(dir, state);
  return entry;
}

export const IMAGE_REF_REGEX = /\[image\s+([0-9a-fA-F]{16})\]/g;
export const PI_IMAGE_NOTE_REGEX = /\[Image:\s+original\s+\d+x\d+.*?\]/g;

export function contractTree(allEntries) {
  if (!allEntries || allEntries.length === 0) return [];

  const childrenMap = new Map();
  for (const e of allEntries) {
    if (e.parentId) {
      if (!childrenMap.has(e.parentId)) childrenMap.set(e.parentId, []);
      childrenMap.get(e.parentId).push(e.id);
    }
  }

  const entryMap = new Map(allEntries.map(e => [e.id, e]));

  function getPreview(entry) {
    if (!entry?.message?.content) return undefined;
    const c = entry.message.content;
    const txt = typeof c === 'string' ? c : (Array.isArray(c) ? (c[0]?.text || '') : '');
    return txt ? { text: txt.slice(0, 40) } : undefined;
  }

  function buildProjectedNode(entryId, visited = new Set()) {
    if (visited.has(entryId)) return null;
    visited.add(entryId);

    const entry = entryMap.get(entryId);
    if (!entry) return null;

    const childrenIds = childrenMap.get(entryId) || [];
    if (childrenIds.length === 1) {
      const compressed = [];
      let currId = childrenIds[0];
      while (currId) {
        const nextChildren = childrenMap.get(currId) || [];
        if (nextChildren.length !== 1) {
          const childNode = buildProjectedNode(currId, visited);
          return {
            entry: {
              id: entry.id,
              parentId: entry.parentId || null,
              type: entry.type,
              timestamp: entry.timestamp,
            },
            children: childNode ? [childNode] : [],
            ...(compressed.length > 0 ? { compressedEntryIds: compressed } : {}),
            ...(getPreview(entry) ? { branchPreview: getPreview(entry) } : {}),
          };
        }
        compressed.push(currId);
        visited.add(currId);
        currId = nextChildren[0];
      }
    }

    return {
      entry: {
        id: entry.id,
        parentId: entry.parentId || null,
        type: entry.type,
        timestamp: entry.timestamp,
      },
      children: childrenIds.map(cId => buildProjectedNode(cId, visited)).filter(Boolean),
      ...(getPreview(entry) ? { branchPreview: getPreview(entry) } : {}),
    };
  }

  const rootEntries = allEntries.filter(e => !e.parentId || !entryMap.has(e.parentId));
  return rootEntries.map(r => buildProjectedNode(r.id)).filter(Boolean);
}

export function getProfileImageFile(profileName, hash) {
  const sanitized = sanitizeProfileName(profileName);
  const dir = path.join(getProfilesDir(), sanitized, 'images');
  if (fs.existsSync(dir)) {
    try {
      const files = fs.readdirSync(dir);
      const match = files.find(f => f.startsWith(`${hash}.`));
      if (match) return path.join(dir, match);
    } catch {}
  }
  const baseDir = getProfilesDir();
  try {
    const profiles = fs.readdirSync(baseDir);
    for (const p of profiles) {
      const pImages = path.join(baseDir, p, 'images');
      if (fs.existsSync(pImages)) {
        const files = fs.readdirSync(pImages);
        const match = files.find(f => f.startsWith(`${hash}.`));
        if (match) return path.join(pImages, match);
      }
    }
  } catch {}
  return null;
}

export function getProfileTranscript(name, options = {}) {
  const info = getProfileInfo(name);
  if (!info) return null;

  const dir = path.join(getProfilesDir(), name);
  const mainDir = path.join(dir, 'main');
  const trunkEntries = [];
  let trunkLeafId = null;

  if (fs.existsSync(mainDir)) {
    const mainFiles = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort();
    let prevEntryId = null;
    let lastToolCallId = null;
    let lastToolName = null;

    for (const f of mainFiles) {
      try {
        const content = fs.readFileSync(path.join(mainDir, f), 'utf8');
        const lines = content.split('\n');
        for (const l of lines) {
          if (!l.trim()) continue;
          let row;
          try { row = JSON.parse(l); } catch { continue; }

          const ts = row.date ? new Date(row.date).getTime() : Date.now();
          const entryId = `entry_${row.i ?? trunkEntries.length + 1}`;

          if (row.kind === 'user') {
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
                  url: `/api/sessions/${encodeURIComponent(name)}/images/${hash}`,
                },
              }));
              content = cleanText ? [{ type: 'text', text: cleanText }, ...imageBlocks] : imageBlocks;
            } else {
              content = row.text || '';
            }

            const msg = {
              role: 'user',
              content,
              timestamp: ts,
            };
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'message',
              timestamp: new Date(ts).toISOString(),
              message: msg,
            });
            prevEntryId = entryId;
            trunkLeafId = entryId;
          } else if (row.kind === 'tool') {
            let toolName = 'tool';
            let input = {};
            const firstSpace = (row.text || '').indexOf(' ');
            if (firstSpace !== -1) {
              toolName = row.text.slice(0, firstSpace).trim();
              const rest = row.text.slice(firstSpace + 1).trim();
              try { input = JSON.parse(rest); } catch { input = { command: rest }; }
            } else {
              toolName = (row.text || '').trim();
            }
            const toolCallId = `call_${row.i ?? trunkEntries.length + 1}`;
            lastToolCallId = toolCallId;
            lastToolName = toolName;

            const msg = {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  toolCallId,
                  toolName,
                  input,
                }
              ],
              timestamp: ts,
            };
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'message',
              timestamp: new Date(ts).toISOString(),
              message: msg,
            });
            prevEntryId = entryId;
            trunkLeafId = entryId;
          } else if (row.kind === 'echo') {
            const echoHashes = [...(row.text || '').matchAll(IMAGE_REF_REGEX)].map(m => m[1]);
            const echoCleanText = (row.text || '').replace(IMAGE_REF_REGEX, '').trim();
            const echoContent = [];
            if (echoCleanText) {
              echoContent.push({ type: 'text', text: echoCleanText });
            }
            for (const h of echoHashes) {
              echoContent.push({
                type: 'image',
                source: {
                  type: 'url',
                  url: `/api/sessions/${encodeURIComponent(name)}/images/${h}`,
                },
              });
            }
            if (echoContent.length === 0) {
              echoContent.push({ type: 'text', text: row.text || '' });
            }

            const msg = {
              role: 'toolResult',
              toolCallId: lastToolCallId || `call_${row.i ?? trunkEntries.length + 1}`,
              toolName: lastToolName || 'tool',
              content: echoContent,
              timestamp: ts,
            };
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'message',
              timestamp: new Date(ts).toISOString(),
              message: msg,
            });
            prevEntryId = entryId;
            trunkLeafId = entryId;
          } else if (row.kind === 'talk') {
            const msg = {
              role: 'assistant',
              content: [{ type: 'text', text: row.text || '' }],
              timestamp: ts,
            };
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'message',
              timestamp: new Date(ts).toISOString(),
              message: msg,
            });
            prevEntryId = entryId;
            trunkLeafId = entryId;
          } else if (row.kind === 'work') {
            const msg = {
              role: 'custom',
              customType: 'subagent_report',
              content: row.text || '',
              timestamp: ts,
            };
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'custom_message',
              timestamp: new Date(ts).toISOString(),
              message: msg,
            });
            prevEntryId = entryId;
            trunkLeafId = entryId;
          } else if (row.kind === 'note') {
            const msg = {
              role: 'custom',
              customType: 'memory_note',
              content: row.text || '',
              timestamp: ts,
            };
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'custom_message',
              timestamp: new Date(ts).toISOString(),
              message: msg,
            });
            prevEntryId = entryId;
            trunkLeafId = entryId;
          }
        }
      } catch {}
    }
  }

  // Load branched entries
  const branchState = readBranchState(dir);
  const branchedEntries = branchState.branchedEntries || [];
  const allEntries = [...trunkEntries, ...branchedEntries];

  if (allEntries.length === 0) {
    let emptyModel = { provider: 'cliproxyapi', modelId: 'gemini-3.8-flash-high' };
    let emptyThinking = 'high';
    const configFile = path.join(dir, 'config.json');
    if (fs.existsSync(configFile)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (cfg.main?.model) {
          const parts = cfg.main.model.split('/');
          emptyModel = parts.length > 1
            ? { provider: parts[0], modelId: parts.slice(1).join('/') }
            : { provider: cfg.main.provider || 'cliproxyapi', modelId: cfg.main.model };
        }
        if (cfg.main?.thinking) emptyThinking = cfg.main.thinking;
      } catch {}
    }

    return {
      sessionId: name,
      filePath: path.join(dir, 'main'),
      info,
      leafId: null,
      tree: [],
      treeFormat: 'summary',
      snapshotRevision: `${info.modified}:0:null`,
      context: {
        messages: [],
        entryIds: [],
        oldestEntryId: null,
        hasMore: false,
        turnsBefore: 0,
        model: emptyModel,
        thinkingLevel: emptyThinking,
      },
      stats: {
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
      },
      totalActiveMs: 0,
    };
  }

  // Build contracted summary tree
  const roots = contractTree(allEntries);
  const entryLookup = new Map(allEntries.map(e => [e.id, e]));

  // Determine active leaf
  let selectedLeafId = options.leafId;
  if (!selectedLeafId) {
    const isVirtualBranch = branchState.activeLeafId && branchedEntries.some(e => e.id === branchState.activeLeafId);
    if (isVirtualBranch) {
      selectedLeafId = branchState.activeLeafId;
    } else {
      selectedLeafId = allEntries[allEntries.length - 1]?.id || null;
      if (branchState.activeLeafId && branchState.activeLeafId !== selectedLeafId && (!branchedEntries || branchedEntries.length === 0)) {
        branchState.activeLeafId = null;
        try { writeBranchState(dir, branchState); } catch {}
      }
    }
  }

  // Build active branch path from selectedLeafId back to root
  const activePath = [];
  let curr = entryLookup.get(selectedLeafId) || allEntries[allEntries.length - 1];
  const seen = new Set();

  while (curr && !seen.has(curr.id)) {
    seen.add(curr.id);
    activePath.unshift(curr);
    curr = curr.parentId ? entryLookup.get(curr.parentId) : null;
  }

  // Pagination (tail cap & before walk)
  const beforeIdx = options.before ? activePath.findIndex(e => e.id === options.before) : -1;
  const candidates = beforeIdx !== -1 ? activePath.slice(0, beforeIdx) : activePath;
  const tail = typeof options.tail === 'number' && options.tail > 0 ? options.tail : 50;

  // Visible turn count: user messages, talk assistant messages, custom messages
  // Tool calls and results are grouped inside turns, capped at rawCap.
  const rawCap = Math.max(200, tail * 10);
  let visibleCount = 0;
  let sliceStart = 0;

  for (let i = candidates.length - 1; i >= 0; i--) {
    const e = candidates[i];
    const isVisible = e.type === 'custom_message'
      || (e.type === 'message' && (e.message?.role === 'user' || (e.message?.role === 'assistant' && e.message.content?.some(b => b.type === 'text'))));
    if (isVisible) {
      visibleCount++;
      if (visibleCount >= tail) {
        sliceStart = i;
        break;
      }
    }
    if ((candidates.length - i) >= rawCap) {
      sliceStart = i;
      break;
    }
  }

  const tailEntries = candidates.slice(sliceStart);
  const tailMessages = tailEntries.map(e => e.message);
  const tailEntryIds = tailEntries.map(e => e.id);
  const hasMore = sliceStart > 0;
  const turnsBefore = sliceStart;
  const oldestEntryId = tailEntryIds[0] || null;

  // Read config for model and thinking level
  let model = { provider: 'cliproxyapi', modelId: 'gemini-3.8-flash-high' };
  let thinkingLevel = 'high';
  const configFile = path.join(dir, 'config.json');
  if (fs.existsSync(configFile)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (cfg.main?.model) {
        const parts = cfg.main.model.split('/');
        model = parts.length > 1
          ? { provider: parts[0], modelId: parts.slice(1).join('/') }
          : { provider: cfg.main.provider || 'cliproxyapi', modelId: cfg.main.model };
      }
      if (cfg.main?.thinking) thinkingLevel = cfg.main.thinking;
    } catch {}
  }

  const sessionStats = getSessionStats(name) || {};
  const userCount = allEntries.filter(e => e.message?.role === 'user').length;
  const assistantCount = allEntries.filter(e => e.message?.role === 'assistant' && e.message.content?.some(b => b.type === 'text')).length;
  const toolCallCount = allEntries.filter(e => e.message?.role === 'assistant' && e.message.content?.some(b => b.type === 'toolCall')).length;
  const toolResultCount = allEntries.filter(e => e.message?.role === 'toolResult').length;
  const stats = {
    userMessages: userCount,
    assistantMessages: assistantCount,
    toolCalls: toolCallCount || sessionStats.toolCalls || 0,
    toolResults: toolResultCount || sessionStats.toolCalls || 0,
    totalMessages: allEntries.length,
    tokens: sessionStats.tokens || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: sessionStats.cost || 0,
  };

  return {
    sessionId: name,
    filePath: path.join(dir, 'main'),
    info,
    leafId: selectedLeafId || 'root',
    lastEntryId: allEntries[allEntries.length - 1]?.id || null,
    tree: roots,
    treeFormat: 'summary',
    snapshotRevision: `${info.modified}:${allEntries.length}:${selectedLeafId}`,
    context: {
      messages: tailMessages,
      entryIds: tailEntryIds,
      oldestEntryId,
      hasMore,
      turnsBefore,
      model,
      thinkingLevel,
    },
    stats,
    totalActiveMs: sessionStats.totalActiveMs || 0,
  };
}

export function searchProfiles(query) {
  const needle = (query || '').trim();
  if (!needle) return { results: [], truncated: false };
  if (needle.length > 200) throw new RangeError('Search query exceeds 200 characters');

  const matcher = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const results = [];
  let truncated = false;

  const profiles = listProfiles();

  for (const session of profiles) {
    if (results.length >= 30) {
      truncated = true;
      break;
    }

    const dir = path.join(getProfilesDir(), session.id);
    const mainDir = path.join(dir, 'main');
    let found = false;

    if (fs.existsSync(mainDir)) {
      const files = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort().reverse();
      for (const file of files) {
        if (found || results.length >= 30) break;
        try {
          const content = fs.readFileSync(path.join(mainDir, file), 'utf8');
          const lines = content.split('\n');
          for (const line of lines) {
            if (!line.trim()) continue;
            let row;
            try { row = JSON.parse(line); } catch { continue; }
            if (row.kind !== 'user' && row.kind !== 'talk') continue;
            const text = row.text || '';
            const match = matcher.exec(text);
            if (match) {
              const start = match.index;
              const end = start + match[0].length;
              results.push({
                session,
                entryId: `entry_${row.i}`,
                blockIndex: 0,
                before: (start > 80 ? '...' : '') + text.slice(Math.max(0, start - 80), start).replace(/\s+/g, ' ').trimStart(),
                match: match[0].replace(/\s+/g, ' '),
                after: text.slice(end, end + 80).replace(/\s+/g, ' ').trimEnd() + (end + 80 < text.length ? '...' : ''),
              });
              found = true;
              break;
            }
          }
        } catch {}
      }
    }

    if (!found) {
      const title = session.name || session.firstMessage || '';
      const titleHit = matcher.exec(title);
      if (titleHit) {
        results.push({
          session,
          blockIndex: 0,
          titleMatch: true,
          before: '',
          match: titleHit[0],
          after: '',
        });
      }
    }
  }

  return { results, truncated };
}

export function getSessionStats(id) {
  const dir = path.join(getProfilesDir(), id);
  if (!fs.existsSync(dir)) {
    const sub = findSubagent(id);
    if (!sub) return null;
    return {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
      toolCalls: 0,
      totalActiveMs: 0,
      model: { modelId: sub.run?.model || 'gemini-3.8-flash-high', provider: 'cliproxyapi' },
      thinkingLevel: sub.run?.thinking || 'high',
    };
  }

  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let toolCalls = 0;

  const usageFile = path.join(dir, 'usage.jsonl');
  if (fs.existsSync(usageFile)) {
    try {
      const content = fs.readFileSync(usageFile, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (row.usage) {
            tokens.input += row.usage.input || 0;
            tokens.output += row.usage.output || 0;
            tokens.cacheRead += row.usage.cacheRead || 0;
            tokens.cacheWrite += row.usage.cacheWrite || 0;
            tokens.total += row.usage.totalTokens || ((row.usage.input || 0) + (row.usage.output || 0));
            if (row.usage.cost?.total) {
              cost += row.usage.cost.total;
            }
          }
        } catch {}
      }
    } catch {}
  }

  const mainDir = path.join(dir, 'main');
  if (fs.existsSync(mainDir)) {
    try {
      const files = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl'));
      for (const f of files) {
        try {
          const content = fs.readFileSync(path.join(mainDir, f), 'utf8');
          const lines = content.split('\n');
          for (const l of lines) {
            if (l.includes('"kind":"tool"')) {
              toolCalls++;
            }
          }
        } catch {}
      }
    } catch {}
  }

  let model = { provider: 'cliproxyapi', modelId: 'gemini-3.8-flash-high' };
  let thinkingLevel = 'high';
  const configFile = path.join(dir, 'config.json');
  if (fs.existsSync(configFile)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (cfg.main?.model) {
        const parts = cfg.main.model.split('/');
        model = parts.length > 1
          ? { provider: parts[0], modelId: parts.slice(1).join('/') }
          : { provider: cfg.main.provider || 'cliproxyapi', modelId: cfg.main.model };
      }
      if (cfg.main?.thinking) thinkingLevel = cfg.main.thinking;
    } catch {}
  }

  return {
    tokens,
    cost: Number(cost.toFixed(6)),
    toolCalls,
    totalActiveMs: 0,
    model,
    thinkingLevel,
  };
}

export function autoNameProfile(id) {
  const dir = path.join(getProfilesDir(), id);
  if (!fs.existsSync(dir)) return null;

  const info = getProfileInfo(id);
  let title = `Profile ${id}`;

  if (info?.firstMessage) {
    const raw = info.firstMessage.replace(/[\r\n]+/g, ' ').trim();
    const words = raw.split(/\s+/).slice(0, 8).join(' ');
    title = words.length > 50 ? words.slice(0, 50).trim() + '...' : words;
  }

  title = title.replace(/[,;:\-\s]+$/, '').trim() || `Profile ${id}`;

  const nameFile = path.join(dir, 'name.txt');
  fs.writeFileSync(nameFile, title + '\n', 'utf8');

  return { title, usage: null };
}

export async function exportSessionHtml(id, inline, res) {
  const dir = path.join(getProfilesDir(), id);
  let sessionJsonl = null;
  let isTemp = false;

  const sub = findSubagent(id);
  if (sub?.sessionFile && fs.existsSync(sub.sessionFile)) {
    sessionJsonl = sub.sessionFile;
  } else if (fs.existsSync(dir)) {
    const transcript = getProfileTranscript(id);
    if (!transcript) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Session not found' }));
      return;
    }

    const tempDir = path.join(os.tmpdir(), 'pi-bridge-export');
    fs.mkdirSync(tempDir, { recursive: true });
    sessionJsonl = path.join(tempDir, `${randomUUID()}.jsonl`);
    isTemp = true;

    const lines = [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString() })
    ];
    let prevId = null;
    for (let i = 0; i < transcript.context.messages.length; i++) {
      const msg = transcript.context.messages[i];
      const entryId = transcript.context.entryIds[i] || `msg_${i + 1}`;
      lines.push(JSON.stringify({
        type: 'message',
        id: entryId,
        parentId: prevId,
        timestamp: new Date(msg.timestamp || Date.now()).toISOString(),
        message: {
          role: msg.role === 'talk' ? 'assistant' : msg.role,
          content: typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content,
        },
      }));
      prevId = entryId;
    }
    fs.writeFileSync(sessionJsonl, lines.join('\n') + '\n', 'utf8');
  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Session not found' }));
    return;
  }

  const tempOutHtml = path.join(os.tmpdir(), `pi-export-${randomUUID()}.html`);
  try {
    await execFileAsync(config.piBin, ['--export', sessionJsonl, tempOutHtml], {
      timeout: 30000,
      env: {
        ...process.env,
        PI_OFFLINE: '1',
      },
    });

    const html = fs.readFileSync(tempOutHtml, 'utf8');
    const disposition = inline ? 'inline' : 'attachment';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': `${disposition}; filename="pi-session-${id}.html"`,
      'Cache-Control': 'no-cache',
    });
    res.end(html);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err) }));
  } finally {
    if (isTemp && sessionJsonl) fs.rmSync(sessionJsonl, { force: true });
    fs.rmSync(tempOutHtml, { force: true });
  }
}
