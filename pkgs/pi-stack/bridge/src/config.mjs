import path from 'node:path';
import os from 'node:os';

export const config = {
  get port() {
    return Number(process.env.PORT) || 30141;
  },
  get hostname() {
    return process.env.PI_WEB_BRIDGE_HOST || '0.0.0.0';
  },
  get upstreamHost() {
    return process.env.UPSTREAM_HOST || '127.0.0.1';
  },
  get upstreamPort() {
    return Number(process.env.UPSTREAM_PORT) || 30142;
  },
  get optchatHome() {
    return process.env.OPTCHAT_HOME || path.join(os.homedir(), '.optchat');
  },
  get piAgentDir() {
    return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  },
  get piBin() {
    return process.env.PI_BIN || 'pi';
  },
  get idleTimeoutMs() {
    return Number(process.env.PI_BRIDGE_IDLE_TIMEOUT_MS) || 10 * 60 * 1000;
  },
};

export function getProfilesDir() {
  return path.join(config.optchatHome, 'profiles');
}

export function getSessionUiStatePath() {
  return path.join(config.piAgentDir, 'pi-web-session-state.json');
}
