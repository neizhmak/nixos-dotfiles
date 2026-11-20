import path from 'node:path';
import os from 'node:os';

export const config = {
  port: Number(process.env.PORT) || 30141,
  upstreamHost: process.env.UPSTREAM_HOST || '127.0.0.1',
  upstreamPort: Number(process.env.UPSTREAM_PORT) || 30142,
  optchatHome: process.env.OPTCHAT_HOME || path.join(os.homedir(), '.optchat'),
  piAgentDir: process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'),
  piBin: process.env.PI_BIN || 'pi',
  idleTimeoutMs: Number(process.env.PI_BRIDGE_IDLE_TIMEOUT_MS) || 10 * 60 * 1000,
};

export function getProfilesDir() {
  return path.join(config.optchatHome, 'profiles');
}
