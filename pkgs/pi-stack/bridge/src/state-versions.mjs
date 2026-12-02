import fs from 'node:fs';
import path from 'node:path';
import { getSessionUiStatePath } from './config.mjs';

let sessionListVersion = Date.now();

export function getSessionListVersion() {
  return sessionListVersion;
}

export function bumpSessionListVersion() {
  const now = Date.now();
  sessionListVersion = now > sessionListVersion ? now : sessionListVersion + 1;
  return sessionListVersion;
}

let cachedUiState = null;

export function getSessionUiStateRevision() {
  const filePath = getSessionUiStatePath();
  try {
    const stat = fs.statSync(filePath);
    if (
      cachedUiState &&
      cachedUiState.filePath === filePath &&
      cachedUiState.mtimeMs === stat.mtimeMs &&
      cachedUiState.size === stat.size &&
      cachedUiState.ino === stat.ino
    ) {
      return cachedUiState.revision;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const revision = typeof raw?.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : 0;
    cachedUiState = {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      revision,
    };
    return revision;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return 0;
    }
    return null;
  }
}

export function forgetSessionUiStateIds(ids) {
  const wanted = [...new Set(ids)].filter(Boolean);
  if (wanted.length === 0) return;
  const filePath = getSessionUiStatePath();
  try {
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object') return;
    let changed = false;
    for (const id of wanted) {
      if (Object.prototype.hasOwnProperty.call(raw.sessions, id)) {
        delete raw.sessions[id];
        changed = true;
      }
    }
    if (!changed) return;
    raw.revision = (typeof raw.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : 0) + 1;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
    cachedUiState = null;
  } catch {}
}
