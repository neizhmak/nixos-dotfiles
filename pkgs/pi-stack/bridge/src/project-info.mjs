import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PROJECT_CACHE_TTL_MS = 60_000;
const projectCache = new Map();

export function projectIdentityKey(projectRoot, platform = process.platform) {
  if (!projectRoot) return projectRoot;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalized = pathApi.normalize(projectRoot);
  const rootLength = pathApi.parse(normalized).root.length;
  let end = normalized.length;
  while (end > rootLength && normalized[end - 1] === pathApi.sep) end--;
  const withoutTrailingSeparators = normalized.slice(0, end);
  return platform === 'win32'
    ? withoutTrailingSeparators.toLowerCase()
    : withoutTrailingSeparators;
}

function realPathOrSelf(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

function runGitSync(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, LC_ALL: 'C' },
  }).trim();
}

export function resolveProjectInfo(cwd) {
  const normalizedCwd = cwd ? path.resolve(cwd) : '';
  if (!normalizedCwd) {
    return { projectRoot: '', projectKey: '', branch: undefined, isWorktree: false };
  }

  const now = Date.now();
  const cached = projectCache.get(normalizedCwd);
  if (cached && cached.expiresAt > now) {
    return cached.info;
  }

  let projectRoot = normalizedCwd;
  let branch;
  let isWorktree = false;

  try {
    if (fs.existsSync(normalizedCwd) && fs.statSync(normalizedCwd).isDirectory()) {
      const commonDirRaw = runGitSync(normalizedCwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      const topLevelRaw = runGitSync(normalizedCwd, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
      const branchRaw = runGitSync(normalizedCwd, ['rev-parse', '--abbrev-ref', 'HEAD']);

      if (commonDirRaw) {
        const commonDir = realPathOrSelf(commonDirRaw);
        const repoParent = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
        projectRoot = repoParent || normalizedCwd;
      }
      if (topLevelRaw && projectRoot) {
        const topReal = realPathOrSelf(topLevelRaw);
        const rootReal = realPathOrSelf(projectRoot);
        isWorktree = topReal !== rootReal;
      }
      if (branchRaw && branchRaw !== 'HEAD') {
        branch = branchRaw;
      }
    }
  } catch {
    // Non-git directory or git unavailable: use normalizedCwd as projectRoot
  }

  const info = {
    projectRoot,
    projectKey: projectIdentityKey(projectRoot),
    ...(branch ? { branch } : {}),
    ...(isWorktree ? { isWorktree: true } : {}),
  };

  projectCache.set(normalizedCwd, { info, expiresAt: now + PROJECT_CACHE_TTL_MS });
  return info;
}
