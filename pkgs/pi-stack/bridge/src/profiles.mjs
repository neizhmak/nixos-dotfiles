import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { config, getProfilesDir } from './config.mjs';
import { resolveProjectInfo } from './project-info.mjs';
import { bumpSessionListVersion, forgetSessionUiStateIds } from './state-versions.mjs';
import {
  findSubagent,
  getSubagentRunInfo,
  listAllSubagentSessions,
  parseSubagentSessionFile,
  getSubagentStats,
  getSubagentThinkingBlock,
} from './subagents.mjs';

const execFileAsync = promisify(execFile);

export const IMAGE_REF_REGEX = /\[image\s+([0-9a-fA-F]{16})\]/g;
export const PI_IMAGE_NOTE_REGEX = /\[Image:\s+original\s+\d+x\d+.*?\]/g;

const FORK_NAME_BASE_MAX = 40;
const FORK_SUFFIX_RE = / · [0-9a-f]{4}$/;

export function sanitizeProfileName(raw) {
  if (!raw || typeof raw !== 'string') return `chat_${Date.now().toString(36)}`;
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 60);
  if (/^[a-z0-9]/.test(clean)) return clean;
  return `p_${clean || Date.now().toString(36)}`;
}

export function getProfileDir(id) {
  const base = path.resolve(getProfilesDir());
  const raw = String(id ?? '');
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw === '.' || raw === '..') {
    throw Object.assign(new Error(`Invalid profile id: ${raw}`), { statusCode: 400 });
  }
  const resolved = path.resolve(base, raw);
  if (path.dirname(resolved) !== base) {
    throw Object.assign(new Error(`Invalid profile path: ${raw}`), { statusCode: 400 });
  }
  return resolved;
}

export function getProfileCwd(id) {
  const dir = getProfileDir(id);
  const cwdFile = path.join(dir, 'cwd.txt');
  if (fs.existsSync(cwdFile)) {
    try {
      const saved = fs.readFileSync(cwdFile, 'utf8').trim();
      if (saved) return saved;
    } catch {}
  }
  return os.homedir();
}

export function setProfileCwd(id, cwd) {
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir) || !cwd || typeof cwd !== 'string') return;
  fs.writeFileSync(path.join(dir, 'cwd.txt'), path.resolve(cwd) + '\n', 'utf8');
}

export function readProfileMeta(id) {
  const metaFile = path.join(getProfileDir(id), 'meta.json');
  if (!fs.existsSync(metaFile)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function writeProfileMeta(id, meta) {
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir)) return;
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

const runtimeToolsCache = new Map();

export function getProfileRuntimeTools(id) {
  const snapshotFile = path.join(getProfileDir(id), 'runtime-tools.json');
  const fp = statFingerprint(snapshotFile);
  const cached = runtimeToolsCache.get(id);
  if (cached && cached.fp === fp) {
    return cached.tools;
  }
  if (fp === 'missing') {
    runtimeToolsCache.delete(id);
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    if (Array.isArray(data)) {
      const tools = data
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
      runtimeToolsCache.set(id, { fp, tools });
      return tools;
    }
  } catch {}
  return null;
}

export function getProfileToolsPinnedMtime(id) {
  const toolsFile = path.join(getProfileDir(id), 'tools.json');
  try {
    return fs.statSync(toolsFile).mtimeMs;
  } catch {
    return 0;
  }
}

export function getProfileToolNames(id) {
  const toolsFile = path.join(getProfileDir(id), 'tools.json');
  if (!fs.existsSync(toolsFile)) return undefined;
  try {
    const data = JSON.parse(fs.readFileSync(toolsFile, 'utf8'));
    if (data && data.pinned && Array.isArray(data.toolNames)) {
      return data.toolNames.filter((t) => typeof t === 'string');
    }
  } catch {}
  return undefined;
}

export function setProfileToolNames(id, toolNames) {
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir)) return;
  const toolsFile = path.join(dir, 'tools.json');
  if (toolNames === undefined) {
    try { fs.rmSync(toolsFile, { force: true }); } catch {}
  } else {
    const clean = [...new Set((Array.isArray(toolNames) ? toolNames : []).filter((t) => typeof t === 'string'))];
    fs.writeFileSync(toolsFile, JSON.stringify({ pinned: true, toolNames: clean }, null, 2) + '\n', 'utf8');
  }
  bumpSessionListVersion();
}

export function readProfileModelConfig(id) {
  const configFile = path.join(getProfileDir(id), 'config.json');
  let model = { provider: 'cliproxyapi', modelId: 'gemini-helium-pool' };
  let thinkingLevel = 'high';
  if (fs.existsSync(configFile)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (cfg.main?.model) {
        if (typeof cfg.main.provider === 'string' && cfg.main.provider.trim()) {
          const p = cfg.main.provider.trim();
          const m = cfg.main.model.startsWith(`${p}/`) ? cfg.main.model.slice(p.length + 1) : cfg.main.model;
          model = { provider: p, modelId: m };
        } else {
          const slash = cfg.main.model.indexOf('/');
          if (slash > 0) {
            model = { provider: cfg.main.model.slice(0, slash), modelId: cfg.main.model.slice(slash + 1) };
          } else {
            model = { provider: 'cliproxyapi', modelId: cfg.main.model };
          }
        }
      }
      if (cfg.main?.thinking) thinkingLevel = cfg.main.thinking;
    } catch {}
  }
  return { model, thinkingLevel };
}

export function syncModelAndCompactor(id, { provider, modelId, thinkingLevel }) {
  const dir = getProfileDir(id);
  const configFile = path.join(dir, 'config.json');
  if (!fs.existsSync(configFile)) return;

  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const thinking = thinkingLevel || cfg.main?.thinking || cfg.compactor?.thinking || 'high';
    let p = provider || cfg.main?.provider || 'cliproxyapi';
    let m = modelId || cfg.main?.model || 'gemini-helium-pool';
    if (!provider && modelId && modelId.includes('/')) {
      const slash = modelId.indexOf('/');
      p = modelId.slice(0, slash);
      m = modelId.slice(slash + 1);
    } else if (p && m.startsWith(`${p}/`)) {
      m = m.slice(p.length + 1);
    }
    const choice = { provider: p, model: m, thinking };
    cfg.main = choice;
    cfg.compactor = choice;
    // Write-and-rename: a reader (pi-optchat restores the model on open) must never see a
    // half-written config, and a crash must not leave an empty file.
    const tmpFile = `${configFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpFile, configFile);
    bumpSessionListVersion();
  } catch (err) {
    console.error(`Failed to sync config for profile ${id}:`, err);
  }
}

export function getProfileSystemPrompt(id) {
  const dir = getProfileDir(id);
  const agentsFile = path.join(dir, 'AGENTS.md');
  const cwd = getProfileCwd(id);
  let instructions = `This is the ${id} profile.`;
  if (fs.existsSync(agentsFile)) {
    try {
      const content = fs.readFileSync(agentsFile, 'utf8').trim();
      if (content) instructions = content;
    } catch {}
  }
  const runtimeTools = getProfileRuntimeTools(id);
  const toolNames = getProfileToolNames(id);
  let toolsLine;
  if (Array.isArray(runtimeTools) && runtimeTools.length > 0) {
    const activeNames = runtimeTools.filter((t) => t.active && !t.declarationHidden).map((t) => t.name);
    toolsLine = `Active tools: ${activeNames.length > 0 ? activeNames.join(', ') : 'none'}`;
  } else if (toolNames !== undefined) {
    toolsLine = `Active tools: ${toolNames.length > 0 ? toolNames.join(', ') : 'none'}`;
  } else {
    toolsLine = 'Active tools: configured defaults';
  }

  return `You are OptChat, an AI agent that works for one user in a single chat that never ends.

<cwd>
${cwd}
</cwd>

<tools>
${toolsLine}
</tools>

<instructions>
${instructions}
</instructions>`;
}

const branchStateCache = new Map();
const mainJsonlRowsCache = new Map();
const trunkEntriesCache = new Map();
const profileInfoCache = new Map();
const sessionStatsCache = new Map();

function statFingerprint(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function readMainJsonlRows(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return [];
  }
  const cached = mainJsonlRowsCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.rows;
  }
  const rows = [];
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        rows.push(JSON.parse(l));
      } catch {}
    }
  } catch {}
  mainJsonlRowsCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
  return rows;
}

export function readBranchState(dir) {
  const file = path.join(dir, 'branches.json');
  try {
    const stat = fs.statSync(file);
    const cached = branchStateCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return {
        mode: cached.state.mode,
        activeLeafId: cached.state.activeLeafId,
        branches: { ...cached.state.branches },
        branchedEntries: [...cached.state.branchedEntries],
      };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const state = {
      mode: parsed.mode === 'branch' ? 'branch' : 'trunk',
      activeLeafId: parsed.activeLeafId ?? null,
      branches: parsed.branches && typeof parsed.branches === 'object' ? parsed.branches : {},
      branchedEntries: Array.isArray(parsed.branchedEntries) ? parsed.branchedEntries : [],
    };
    branchStateCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, state });
    return {
      mode: state.mode,
      activeLeafId: state.activeLeafId,
      branches: { ...state.branches },
      branchedEntries: [...state.branchedEntries],
    };
  } catch {}
  return {
    mode: 'trunk',
    activeLeafId: null,
    branches: {},
    branchedEntries: [],
  };
}

export function writeBranchState(dir, state) {
  const file = path.join(dir, 'branches.json');
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
  branchStateCache.delete(file);
}

export function takeMatchingToolCall(pendingCalls, echoText) {
  if (!Array.isArray(pendingCalls) || pendingCalls.length === 0) return null;
  const text = typeof echoText === 'string' ? echoText : '';
  const first = pendingCalls[0];
  if (first && text.startsWith(`${first.toolName}:`)) {
    pendingCalls.shift();
    return first;
  }
  const idx = pendingCalls.findIndex((c) => c && text.startsWith(`${c.toolName}:`));
  if (idx !== -1) {
    const [matched] = pendingCalls.splice(idx, 1);
    return matched;
  }
  return null;
}

function parseTrunkEntries(dir, profileName) {
  const mainDir = path.join(dir, 'main');
  if (!fs.existsSync(mainDir)) return [];

  const mainFiles = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort();
  const fpParts = mainFiles.map((f) => `${f}:${statFingerprint(path.join(mainDir, f))}`);
  const cacheKey = `${dir}|${profileName}|${fpParts.join('|')}`;
  const cached = trunkEntriesCache.get(cacheKey);
  if (cached) return cached;

  const trunkEntries = [];
  let prevEntryId = null;
  const pendingToolCalls = [];

  for (const f of mainFiles) {
    try {
      const rows = readMainJsonlRows(path.join(mainDir, f));
      for (const row of rows) {

        const ts = row.date ? new Date(row.date).getTime() : Date.now();
        const entryId = `entry_${row.i ?? trunkEntries.length + 1}`;

        if (row.kind === 'user') {
          pendingToolCalls.length = 0;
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
                url: `/api/sessions/${encodeURIComponent(profileName)}/images/${hash}`,
              },
            }));
            msgContent = cleanText ? [{ type: 'text', text: cleanText }, ...imageBlocks] : imageBlocks;
          } else {
            msgContent = row.text || '';
          }

          trunkEntries.push({
            id: entryId,
            parentId: prevEntryId,
            type: 'message',
            timestamp: new Date(ts).toISOString(),
            message: { role: 'user', content: msgContent, timestamp: ts },
          });
          prevEntryId = entryId;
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
          pendingToolCalls.push({ toolCallId, toolName });

          trunkEntries.push({
            id: entryId,
            parentId: prevEntryId,
            type: 'message',
            timestamp: new Date(ts).toISOString(),
            message: {
              role: 'assistant',
              content: [{ type: 'toolCall', toolCallId, toolName, input }],
              timestamp: ts,
            },
          });
          prevEntryId = entryId;
        } else if (row.kind === 'echo') {
          const matchedCall = takeMatchingToolCall(pendingToolCalls, row.text || '');
          if (!matchedCall) {
            trunkEntries.push({
              id: entryId,
              parentId: prevEntryId,
              type: 'custom_message',
              timestamp: new Date(ts).toISOString(),
              message: {
                role: 'custom',
                customType: /^Agent (?:error|aborted):/.test(row.text || '') ? 'agent-error' : 'echo',
                display: true,
                content: row.text || '',
                timestamp: ts,
              },
            });
            prevEntryId = entryId;
            continue;
          }

          const echoHashes = [...(row.text || '').matchAll(IMAGE_REF_REGEX)].map((m) => m[1]);
          const echoCleanText = (row.text || '').replace(IMAGE_REF_REGEX, '').trim();
          const echoContent = [];
          if (echoCleanText) echoContent.push({ type: 'text', text: echoCleanText });
          for (const h of echoHashes) {
            echoContent.push({
              type: 'image',
              source: {
                type: 'url',
                url: `/api/sessions/${encodeURIComponent(profileName)}/images/${h}`,
              },
            });
          }
          if (echoContent.length === 0) echoContent.push({ type: 'text', text: row.text || '' });

          let echoDetails;
          if (matchedCall.toolName === 'spawn') {
            const subMatch = (row.text || '').match(/Started:\s*([a-zA-Z0-9-,\s]+)/i);
            if (subMatch) {
              const ids = subMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
              if (ids.length > 0) {
                const subId = ids[0];
                const subInfo = getSubagentRunInfo(subId);
                echoDetails = {
                  kind: 'pi-web-subagent',
                  sessionId: subId,
                  profile: 'optchat',
                  description: subInfo?.description || `Subagent ${subId}`,
                  status: subInfo?.status || 'completed',
                  runInBackground: true,
                  createdAt: subInfo?.createdAt || new Date(ts).toISOString(),
                };
              }
            }
          }

          trunkEntries.push({
            id: entryId,
            parentId: prevEntryId,
            type: 'message',
            timestamp: new Date(ts).toISOString(),
            message: {
              role: 'toolResult',
              toolCallId: matchedCall.toolCallId,
              toolName: matchedCall.toolName,
              content: echoContent,
              ...(echoDetails ? { details: echoDetails } : {}),
              timestamp: ts,
            },
          });
          prevEntryId = entryId;
        } else if (row.kind === 'talk') {
          pendingToolCalls.length = 0;
          trunkEntries.push({
            id: entryId,
            parentId: prevEntryId,
            type: 'message',
            timestamp: new Date(ts).toISOString(),
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: row.text || '' }],
              timestamp: ts,
            },
          });
          prevEntryId = entryId;
        } else if (row.kind === 'work') {
          trunkEntries.push({
            id: entryId,
            parentId: prevEntryId,
            type: 'custom_message',
            timestamp: new Date(ts).toISOString(),
            message: {
              role: 'custom',
              customType: 'optchat-report',
              display: true,
              content: row.text || '',
              timestamp: ts,
            },
          });
          prevEntryId = entryId;
        } else if (row.kind === 'note') {
          trunkEntries.push({
            id: entryId,
            parentId: prevEntryId,
            type: 'custom_message',
            timestamp: new Date(ts).toISOString(),
            message: {
              role: 'custom',
              customType: 'memory_note',
              display: true,
              content: row.text || '',
              timestamp: ts,
            },
          });
          prevEntryId = entryId;
        }
      }
    } catch {}
  }

  if (trunkEntriesCache.size > 64) trunkEntriesCache.clear();
  trunkEntriesCache.set(cacheKey, trunkEntries);
  return trunkEntries;
}

export function getProfileInfo(name) {
  const dir = getProfileDir(name);
  if (!fs.existsSync(dir)) return null;

  const stat = fs.statSync(dir);
  const mainDir = path.join(dir, 'main');
  let mainFiles = [];
  if (fs.existsSync(mainDir)) {
    try {
      mainFiles = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort();
    } catch {}
  }

  const fingerprint = [
    `${stat.mtimeMs}:${stat.size}`,
    statFingerprint(path.join(dir, 'name.txt')),
    statFingerprint(path.join(dir, 'cwd.txt')),
    statFingerprint(path.join(dir, 'meta.json')),
    statFingerprint(path.join(dir, 'branches.json')),
    ...mainFiles.map((f) => `${f}:${statFingerprint(path.join(mainDir, f))}`),
  ].join('|');

  const cachedInfo = profileInfoCache.get(dir);
  if (cachedInfo && cachedInfo.fingerprint === fingerprint) {
    return cachedInfo.info;
  }

  let created = stat.birthtime.toISOString();
  let modified = stat.mtime.toISOString();
  let messageCount = 0;
  let firstMessage = '';

  const nameFile = path.join(dir, 'name.txt');
  let explicitName;
  if (fs.existsSync(nameFile)) {
    try {
      const saved = fs.readFileSync(nameFile, 'utf8').trim();
      if (saved) explicitName = saved;
    } catch {}
  }

  if (mainFiles.length > 0) {
    for (const f of mainFiles) {
      const rows = readMainJsonlRows(path.join(mainDir, f));
      for (const row of rows) {
        if (row.kind === 'user' && !firstMessage) {
          firstMessage = (row.text || '').replace(PI_IMAGE_NOTE_REGEX, '').replace(IMAGE_REF_REGEX, '').slice(0, 120).trim();
          if (row.date) created = new Date(row.date).toISOString();
        }
        if (row.kind === 'user' || row.kind === 'talk') {
          messageCount++;
          if (row.date) modified = new Date(row.date).toISOString();
        }
      }
    }
  }

  const branchState = readBranchState(dir);
  if (branchState.branchedEntries?.length) {
    for (const be of branchState.branchedEntries) {
      if (be.type === 'message' && (be.message?.role === 'user' || be.message?.role === 'assistant')) {
        messageCount++;
        if (be.timestamp) modified = be.timestamp;
        if (!firstMessage && be.message.role === 'user') {
          const c = be.message.content;
          const txt = typeof c === 'string' ? c : (Array.isArray(c) ? (c.find((b) => b.type === 'text')?.text || '') : '');
          if (txt) firstMessage = txt.slice(0, 120).trim();
        }
      }
    }
  }

  const cwd = getProfileCwd(name);
  const projectInfo = resolveProjectInfo(cwd);
  const meta = readProfileMeta(name);

  const info = {
    path: dir,
    id: name,
    cwd,
    projectRoot: projectInfo.projectRoot,
    projectKey: projectInfo.projectKey,
    ...(projectInfo.branch ? { branch: projectInfo.branch } : {}),
    ...(projectInfo.isWorktree ? { isWorktree: true } : {}),
    ...(explicitName ? { name: explicitName } : {}),
    created,
    modified,
    messageCount,
    firstMessage: firstMessage || explicitName || '(no messages)',
    ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    ...(meta.relation ? { relation: meta.relation } : {}),
  };

  profileInfoCache.set(dir, { fingerprint, info });
  return info;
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

  const subagents = listAllSubagentSessions();
  const all = [...profiles, ...subagents];
  all.sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime());
  return all;
}

export function createProfile(rawNameOrOptions, extraOptions = {}) {
  const opts = typeof rawNameOrOptions === 'object' && rawNameOrOptions !== null
    ? rawNameOrOptions
    : { name: rawNameOrOptions, ...extraOptions };

  let baseId = opts.id ? sanitizeProfileName(opts.id) : (opts.name ? sanitizeProfileName(opts.name) : `chat_${Date.now().toString(36)}`);
  let name = baseId;
  let dir = getProfileDir(name);
  if (!opts.id && !opts.reuseExisting && fs.existsSync(dir)) {
    name = `${baseId}_${randomBytes(2).toString('hex')}`;
    dir = getProfileDir(name);
  }
  if (fs.existsSync(dir)) {
    if (opts.cwd) setProfileCwd(name, opts.cwd);
    if (opts.provider || opts.modelId || opts.thinkingLevel) {
      syncModelAndCompactor(name, { provider: opts.provider, modelId: opts.modelId, thinkingLevel: opts.thinkingLevel });
    }
    if (opts.toolNames !== undefined) setProfileToolNames(name, opts.toolNames);
    return name;
  }

  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'main'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tree'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });

  let provider = opts.provider || 'cliproxyapi';
  let model = opts.modelId || 'gemini-helium-pool';
  if (!opts.provider && opts.modelId && model.includes('/')) {
    const slash = model.indexOf('/');
    provider = model.slice(0, slash);
    model = model.slice(slash + 1);
  } else if (provider && model.startsWith(`${provider}/`)) {
    model = model.slice(provider.length + 1);
  }
  const thinking = opts.thinkingLevel || 'high';
  const choice = { provider, model, thinking };

  const defaultConfig = {
    compactor: choice,
    subagent: choice,
    main: choice,
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(defaultConfig, null, 2) + '\n', 'utf8');

  const defaultAgents = `# OptChat profile: ${name}\n\nThis is the ${name} profile.\n`;
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), defaultAgents, 'utf8');

  if (opts.cwd) {
    setProfileCwd(name, opts.cwd);
  }

  if (opts.toolNames !== undefined) {
    setProfileToolNames(name, opts.toolNames);
  }

  if (opts.name && typeof opts.name === 'string' && opts.name.trim()) {
    fs.writeFileSync(path.join(dir, 'name.txt'), opts.name.trim() + '\n', 'utf8');
  }

  bumpSessionListVersion();
  return name;
}

function evictProfileCaches(profileId) {
  const dir = path.resolve(getProfilesDir(), profileId);
  runtimeToolsCache.delete(profileId);
  branchStateCache.delete(dir);
  profileInfoCache.delete(dir);
  sessionStatsCache.delete(dir);
  const trunkPrefix = `${dir}|${profileId}|`;
  for (const key of trunkEntriesCache.keys()) {
    if (key.startsWith(trunkPrefix)) trunkEntriesCache.delete(key);
  }
  const rowsPrefix = `${dir}${path.sep}`;
  for (const key of mainJsonlRowsCache.keys()) {
    if (key.startsWith(rowsPrefix)) mainJsonlRowsCache.delete(key);
  }
}

export function deleteProfile(name) {
  const baseDir = path.resolve(getProfilesDir());
  const dir = getProfileDir(name);
  if (!fs.existsSync(dir)) return false;

  const deletedIds = [name];
  const runsDir = path.join(dir, 'runs');
  if (fs.existsSync(runsDir)) {
    try {
      for (const f of fs.readdirSync(runsDir)) {
        if (f.endsWith('.optchat.json')) {
          deletedIds.push(f.replace(/\.optchat\.json$/, ''));
        }
      }
    } catch {}
  }

  fs.rmSync(dir, { recursive: true, force: true });
  evictProfileCaches(name);

  try {
    const entries = fs.readdirSync(baseDir);
    for (const ent of entries) {
      if (ent.startsWith(`${name}__b_`)) {
        const branchDir = path.resolve(baseDir, ent);
        if (path.dirname(branchDir) === baseDir) {
          fs.rmSync(branchDir, { recursive: true, force: true });
          evictProfileCaches(ent);
          deletedIds.push(ent);
        }
      }
    }
  } catch {}

  forgetSessionUiStateIds(deletedIds);
  bumpSessionListVersion();
  return deletedIds;
}

export function renameProfile(id, newDisplayName) {
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir)) return false;
  const trimmed = String(newDisplayName || '').trim();
  if (!trimmed) return false;
  const nameFile = path.join(dir, 'name.txt');
  fs.writeFileSync(nameFile, trimmed + '\n', 'utf8');
  bumpSessionListVersion();
  return true;
}

function buildForkTitle(sourceInfo, sourceId, explicitTitle) {
  if (explicitTitle && explicitTitle.trim()) return explicitTitle.trim();
  const rawTitle = (sourceInfo?.name || sourceInfo?.firstMessage || sourceId.slice(0, 12)).replace(/\s+/g, ' ').trim();
  const sourceIsFork = sourceInfo?.relation?.kind === 'fork';
  let base = sourceIsFork ? rawTitle.replace(FORK_SUFFIX_RE, '').trimEnd() : rawTitle;
  const points = Array.from(base);
  if (points.length > FORK_NAME_BASE_MAX) {
    base = `${points.slice(0, FORK_NAME_BASE_MAX - 1).join('').trimEnd()}…`;
  }
  const suffix = randomBytes(2).toString('hex');
  return base ? `${base} · ${suffix}` : suffix;
}

function serializeForkContent(content, separator = '\n') {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    } else if (block.type === 'image') {
      const url = block.source?.url || block.url || '';
      const match = typeof url === 'string' ? url.match(/\/images\/([0-9a-fA-F]+)/) : null;
      if (match) {
        parts.push(`[image ${match[1]}]`);
      }
    }
  }
  return parts.join(separator);
}

function allocateForkProfileId(sourceId, isSide = false) {
  const tag = isSide ? 'side' : 'fork';
  // Reserve space for "_<tag>_<6hex>" (12 chars) inside sanitizeProfileName's 60-char cap
  // so long source IDs can never truncate back onto and overwrite the source profile.
  const base = sanitizeProfileName(sourceId).slice(0, 48).replace(/[_-]+$/, '') || 'chat';
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = sanitizeProfileName(`${base}_${tag}_${randomBytes(3).toString('hex')}`);
    if (candidate !== sourceId && !fs.existsSync(getProfileDir(candidate))) {
      return candidate;
    }
  }
  return sanitizeProfileName(`${tag}_${randomBytes(6).toString('hex')}`);
}

export function forkProfile(sourceId, options = {}) {
  const opts = typeof options === 'string' ? { newTitle: options } : (options || {});
  const sourceDir = getProfileDir(sourceId);
  if (!fs.existsSync(sourceDir)) return null;

  const transcript = getProfileTranscript(sourceId, { tail: 10000 });
  if (!transcript) return null;

  const allEntries = transcript.allEntries || [];
  const entryLookup = new Map(allEntries.map((e) => [e.id, e]));

  let targetLeafId = null;
  if (opts.upToEntryId) {
    const targetEntry = entryLookup.get(opts.upToEntryId);
    if (!targetEntry) return null;
    targetLeafId = targetEntry.parentId || null;
  } else if (opts.includeEntryId) {
    if (!entryLookup.has(opts.includeEntryId)) return null;
    targetLeafId = opts.includeEntryId;
  } else if (opts.leafId !== undefined) {
    targetLeafId = opts.leafId;
  } else {
    targetLeafId = transcript.leafId === 'root' ? null : transcript.leafId;
  }

  const selectedEntries = [];
  if (targetLeafId) {
    let curr = entryLookup.get(targetLeafId);
    const seen = new Set();
    while (curr && !seen.has(curr.id)) {
      seen.add(curr.id);
      selectedEntries.unshift(curr);
      curr = curr.parentId ? entryLookup.get(curr.parentId) : null;
    }
  }

  const isSide = opts.side === true;
  const newId = allocateForkProfileId(sourceId, isSide);
  const newDir = getProfileDir(newId);

  fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
  for (const sub of ['main', 'tree', 'runs']) {
    fs.mkdirSync(path.join(newDir, sub), { recursive: true, mode: 0o700 });
  }

  for (const file of ['config.json', 'AGENTS.md', 'cwd.txt', 'tools.json']) {
    const src = path.join(sourceDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(newDir, file));
  }

  if (typeof opts.cwd === 'string' && opts.cwd.trim()) {
    setProfileCwd(newId, opts.cwd.trim());
  }

  const srcImages = path.join(sourceDir, 'images');
  if (fs.existsSync(srcImages)) {
    fs.cpSync(srcImages, path.join(newDir, 'images'), { recursive: true });
  }

  // Write selected branch entries into new profile's main log.
  // pi-optchat strictly requires contiguous 0-based indices (entry.i === i).
  if (selectedEntries.length > 0) {
    const day = new Date().toISOString().slice(0, 10);
    const mainLines = [];
    let idx = 0;
    for (const entry of selectedEntries) {
      const date = entry.timestamp || new Date().toISOString();
      if (entry.type === 'message' && entry.message) {
        const msg = entry.message;
        if (msg.role === 'user') {
          const text = serializeForkContent(msg.content);
          mainLines.push(JSON.stringify({ i: idx++, kind: 'user', date, text }));
        } else if (msg.role === 'assistant') {
          if (typeof msg.content === 'string') {
            if (msg.content) {
              mainLines.push(JSON.stringify({ i: idx++, kind: 'talk', date, text: msg.content }));
            }
          } else if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (block.type === 'text' && block.text) {
                mainLines.push(JSON.stringify({ i: idx++, kind: 'talk', date, text: block.text }));
              } else if (block.type === 'toolCall') {
                mainLines.push(JSON.stringify({ i: idx++, kind: 'tool', date, text: `${block.toolName || block.name} ${JSON.stringify(block.input || block.arguments || {})}` }));
              }
            }
          }
        } else if (msg.role === 'toolResult') {
          const text = serializeForkContent(msg.content);
          mainLines.push(JSON.stringify({ i: idx++, kind: 'echo', date, text }));
        }
      } else if (entry.type === 'custom_message' && entry.message) {
        const ct = entry.message.customType;
        const kind = ct === 'memory_note'
          ? 'note'
          : (ct === 'echo' || ct === 'agent-error' ? 'echo' : 'work');
        mainLines.push(JSON.stringify({ i: idx++, kind, date, text: serializeForkContent(entry.message.content) }));
      }
    }
    if (mainLines.length > 0) {
      fs.writeFileSync(path.join(newDir, 'main', `${day}.jsonl`), mainLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  }

  writeProfileMeta(newId, {
    parentSessionId: sourceId,
    relation: isSide
      ? { kind: 'side', parentSessionId: sourceId }
      : { kind: 'fork', originSessionId: sourceId },
  });

  const explicitTitle = typeof opts.newTitle === 'string' && opts.newTitle.trim()
    ? opts.newTitle
    : (typeof opts.name === 'string' && opts.name.trim() ? opts.name : undefined);
  const title = buildForkTitle(transcript.info, sourceId, explicitTitle);
  fs.writeFileSync(path.join(newDir, 'name.txt'), title + '\n', 'utf8');

  bumpSessionListVersion();
  return newId;
}

export function navigateProfileTree(name, targetId) {
  const dir = getProfileDir(name);
  if (!fs.existsSync(dir)) return { cancelled: true };

  const transcript = getProfileTranscript(name, { tail: 10000 });
  const allEntries = transcript?.allEntries || [];
  const entryLookup = new Map(allEntries.map((e) => [e.id, e]));

  const state = readBranchState(dir);
  if (targetId === null) {
    state.mode = 'branch';
    state.activeLeafId = null;
    writeBranchState(dir, state);
    bumpSessionListVersion();
    return { cancelled: false, leafId: null };
  }

  const targetEntry = entryLookup.get(targetId);
  if (!targetEntry) {
    return { cancelled: true, error: `Entry not found: ${targetId}` };
  }

  if (targetEntry.type === 'message' && targetEntry.message?.role === 'user') {
    state.mode = 'branch';
    state.activeLeafId = targetEntry.parentId ?? null;
  } else {
    const lastTrunkId = transcript?.lastTrunkEntryId || null;
    if (targetId === lastTrunkId && (!state.branchedEntries || state.branchedEntries.length === 0)) {
      state.mode = 'trunk';
      state.activeLeafId = null;
    } else {
      state.mode = 'branch';
      state.activeLeafId = targetId;
    }
  }

  writeBranchState(dir, state);
  bumpSessionListVersion();
  return { cancelled: false, leafId: state.activeLeafId };
}

export function addBranchEntry(name, entry) {
  const dir = getProfileDir(name);
  if (!fs.existsSync(dir)) return null;
  const state = readBranchState(dir);
  if (!state.branchedEntries) state.branchedEntries = [];
  state.mode = 'branch';
  state.branchedEntries.push(entry);
  state.activeLeafId = entry.id;
  writeBranchState(dir, state);
  bumpSessionListVersion();
  return entry;
}

export function contractTree(allEntries) {
  if (!allEntries || allEntries.length === 0) return [];

  const childrenMap = new Map();
  for (const e of allEntries) {
    if (e.parentId) {
      if (!childrenMap.has(e.parentId)) childrenMap.set(e.parentId, []);
      childrenMap.get(e.parentId).push(e.id);
    }
  }

  const entryMap = new Map(allEntries.map((e) => [e.id, e]));

  function getPreview(entry) {
    if (!entry?.message?.content) return undefined;
    const c = entry.message.content;
    const txt = typeof c === 'string' ? c : (Array.isArray(c) ? (c.find((b) => b.type === 'text')?.text || '') : '');
    const role = entry.message.role === 'user' || entry.message.role === 'assistant' ? entry.message.role : undefined;
    return txt ? { ...(role ? { role } : {}), text: txt.slice(0, 40) } : undefined;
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
      children: childrenIds.map((cId) => buildProjectedNode(cId, visited)).filter(Boolean),
      ...(getPreview(entry) ? { branchPreview: getPreview(entry) } : {}),
    };
  }

  const rootEntries = allEntries.filter((e) => !e.parentId || !entryMap.has(e.parentId));
  return rootEntries.map((r) => buildProjectedNode(r.id)).filter(Boolean);
}

export function getProfileImageFile(profileName, hash) {
  if (!hash || !/^[0-9a-fA-F]+$/.test(String(hash))) return null;
  const profileDir = getProfileDir(profileName);
  const candidates = [profileDir];
  const sanitized = sanitizeProfileName(profileName);
  if (sanitized !== profileName) {
    candidates.push(getProfileDir(sanitized));
  }
  const wantedPrefix = `${hash}.`;
  for (const base of candidates) {
    const dir = path.join(base, 'images');
    if (!fs.existsSync(dir)) continue;
    try {
      const files = fs.readdirSync(dir);
      const match = files.find((f) => f.startsWith(wantedPrefix));
      if (!match) continue;
      const resolved = path.resolve(dir, match);
      if (path.dirname(resolved) === path.resolve(dir)) {
        return resolved;
      }
    } catch {}
  }
  return null;
}

function getThinkingPreview(thinking) {
  return String(thinking || '').trimStart().match(/^[^\r\n]{0,240}/u)?.[0].trimEnd() ?? '';
}

function formatMessageForContext(msg, options = {}) {
  if (!msg || typeof msg !== 'object') return msg;
  if (!options.deferThinking || msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
  return {
    ...msg,
    content: msg.content.map((block) => (
      block && block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim() !== ''
        ? { ...block, thinking: getThinkingPreview(block.thinking), deferred: true }
        : block
    )),
  };
}

export function getProfileTranscript(name, options = {}) {
  const info = getProfileInfo(name);
  if (!info) {
    const found = findSubagent(name);
    if (found) {
      return parseSubagentSessionFile(found.sessionFile, found.id, found.profile, options);
    }
    return null;
  }

  const dir = getProfileDir(name);
  const trunkEntries = parseTrunkEntries(dir, name);
  const lastTrunkEntryId = trunkEntries[trunkEntries.length - 1]?.id || null;

  const branchState = readBranchState(dir);
  const branchedEntries = branchState.branchedEntries || [];
  const allEntries = [...trunkEntries, ...branchedEntries];
  const { model, thinkingLevel } = readProfileModelConfig(name);
  const toolNames = getProfileToolNames(name);

  if (allEntries.length === 0) {
    return {
      sessionId: name,
      filePath: path.join(dir, 'main'),
      info,
      leafId: null,
      lastEntryId: null,
      lastTrunkEntryId: null,
      allEntries: [],
      tree: [],
      treeFormat: 'summary',
      snapshotRevision: `${info.modified}:0:null`,
      ...(toolNames !== undefined ? { toolNames } : {}),
      context: {
        messages: [],
        entryIds: [],
        oldestEntryId: null,
        hasMore: false,
        turnsBefore: 0,
        model,
        thinkingLevel,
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

  const roots = contractTree(allEntries);
  const entryLookup = new Map(allEntries.map((e) => [e.id, e]));

  let selectedLeafId = options.leafId !== undefined ? options.leafId : undefined;
  if (selectedLeafId === undefined) {
    if (branchState.mode === 'branch') {
      if (branchState.activeLeafId && entryLookup.has(branchState.activeLeafId)) {
        selectedLeafId = branchState.activeLeafId;
      } else {
        selectedLeafId = allEntries[allEntries.length - 1]?.id || null;
      }
    } else {
      selectedLeafId = allEntries[allEntries.length - 1]?.id || null;
      if (branchState.activeLeafId && !branchedEntries.length) {
        branchState.activeLeafId = null;
        try { writeBranchState(dir, branchState); } catch {}
      }
    }
  }

  const activePath = [];
  if (selectedLeafId !== null) {
    let curr = entryLookup.get(selectedLeafId) || allEntries[allEntries.length - 1];
    const seen = new Set();
    while (curr && !seen.has(curr.id)) {
      seen.add(curr.id);
      activePath.unshift(curr);
      curr = curr.parentId ? entryLookup.get(curr.parentId) : null;
    }
  }

  const beforeIdx = options.before ? activePath.findIndex((e) => e.id === options.before) : -1;
  const candidates = beforeIdx !== -1 ? activePath.slice(0, beforeIdx) : activePath;
  const tail = typeof options.tail === 'number' && options.tail > 0 ? options.tail : 50;

  const rawCap = Math.max(200, tail * 10);
  let visibleCount = 0;
  let sliceStart = 0;

  for (let i = candidates.length - 1; i >= 0; i--) {
    const e = candidates[i];
    const isVisible = e.type === 'custom_message'
      || (e.type === 'message' && (e.message?.role === 'user' || (e.message?.role === 'assistant' && e.message.content?.some((b) => b.type === 'text'))));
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
  const tailMessages = tailEntries.map((e) => formatMessageForContext(e.message, options));
  const tailEntryIds = tailEntries.map((e) => e.id);
  const hasMore = sliceStart > 0;
  const turnsBefore = sliceStart;
  const oldestEntryId = tailEntryIds[0] || null;

  const sessionStats = getSessionStats(name) || {};
  const userCount = allEntries.filter((e) => e.message?.role === 'user').length;
  const assistantCount = allEntries.filter((e) => e.message?.role === 'assistant' && e.message.content?.some((b) => b.type === 'text')).length;
  const toolCallCount = allEntries.filter((e) => e.message?.role === 'assistant' && e.message.content?.some((b) => b.type === 'toolCall')).length;
  const toolResultCount = allEntries.filter((e) => e.message?.role === 'toolResult').length;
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
    leafId: selectedLeafId,
    lastEntryId: allEntries[allEntries.length - 1]?.id || null,
    lastTrunkEntryId,
    allEntries,
    tree: roots,
    treeFormat: 'summary',
    snapshotRevision: `${info.modified}:${allEntries.length}:${selectedLeafId}`,
    ...(toolNames !== undefined ? { toolNames } : {}),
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

export function getEntryThinkingBlock(id, entryId, blockIndex) {
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir)) {
    return getSubagentThinkingBlock(id, entryId, blockIndex);
  }
  const transcript = getProfileTranscript(id, { tail: 10000, deferThinking: false });
  if (!transcript) return null;
  const entry = transcript.allEntries?.find((e) => e.id === entryId);
  if (!entry || entry.type !== 'message' || entry.message?.role !== 'assistant' || !Array.isArray(entry.message.content)) {
    return null;
  }
  const block = entry.message.content[blockIndex];
  if (!block || block.type !== 'thinking') return null;
  return typeof block.thinking === 'string' ? block.thinking : '';
}

export function searchProfiles(query) {
  const needle = (query || '').trim();
  if (!needle) return { results: [], truncated: false };
  if (needle.length > 200) throw new RangeError('Search query exceeds 200 characters');

  const matcher = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const results = [];
  let truncated = false;

  const profiles = listProfiles().filter((p) => p.relation?.kind !== 'subagent');

  for (const session of profiles) {
    if (results.length >= 30) {
      truncated = true;
      break;
    }

    const dir = getProfileDir(session.id);
    const mainDir = path.join(dir, 'main');
    let found = false;

    if (fs.existsSync(mainDir)) {
      const files = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort().reverse();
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
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir)) {
    return getSubagentStats(id);
  }

  const usageFile = path.join(dir, 'usage.jsonl');
  const mainDir = path.join(dir, 'main');
  let mainFiles = [];
  if (fs.existsSync(mainDir)) {
    try {
      mainFiles = fs.readdirSync(mainDir).filter((f) => f.endsWith('.jsonl')).sort();
    } catch {}
  }

  const fingerprint = [
    statFingerprint(usageFile),
    statFingerprint(path.join(dir, 'config.json')),
    ...mainFiles.map((f) => `${f}:${statFingerprint(path.join(mainDir, f))}`),
  ].join('|');

  const cached = sessionStatsCache.get(dir);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.stats;
  }

  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let toolCalls = 0;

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
            tokens.total += row.usage.totalTokens || ((row.usage.input || 0) + (row.usage.output || 0) + (row.usage.cacheRead || 0) + (row.usage.cacheWrite || 0));
            if (row.usage.cost?.total) {
              cost += row.usage.cost.total;
            }
          }
        } catch {}
      }
    } catch {}
  }

  for (const f of mainFiles) {
    const rows = readMainJsonlRows(path.join(mainDir, f));
    for (const row of rows) {
      if (row.kind === 'tool') toolCalls++;
    }
  }

  const { model, thinkingLevel } = readProfileModelConfig(id);
  const stats = {
    tokens,
    cost: Number(cost.toFixed(6)),
    toolCalls,
    totalActiveMs: 0,
    model,
    thinkingLevel,
  };
  sessionStatsCache.set(dir, { fingerprint, stats });
  return stats;
}

export function autoNameProfile(id) {
  const dir = getProfileDir(id);
  if (!fs.existsSync(dir)) return null;

  const info = getProfileInfo(id);
  let title = `Profile ${id}`;

  if (info?.firstMessage && info.firstMessage !== '(no messages)') {
    const raw = info.firstMessage.replace(/[\r\n]+/g, ' ').trim();
    const words = raw.split(/\s+/).slice(0, 8).join(' ');
    title = words.length > 50 ? words.slice(0, 50).trim() + '...' : words;
  }

  title = title.replace(/[,;:\-\s]+$/, '').trim() || `Profile ${id}`;
  renameProfile(id, title);
  return { title, usage: null };
}

export async function exportSessionHtml(id, inline, res) {
  const dir = getProfileDir(id);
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
      JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString() }),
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
    if (isTemp && sessionJsonl) { try { fs.rmSync(sessionJsonl, { force: true }); } catch {} }
    try { fs.rmSync(tempOutHtml, { force: true }); } catch {}
  }
}
