import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from '/nix/store/lsssc9jcd000ijvz070lvd13xpy3hyz8-pi-web-0.13.0/lib/node_modules/pi-web/node_modules/playwright/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME_EXE = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';
const PI_WEB_DIR = '/nix/store/lsssc9jcd000ijvz070lvd13xpy3hyz8-pi-web-0.13.0/lib/node_modules/pi-web';
const MOCK_PI = path.join(__dirname, 'mock-pi.mjs');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHttp(url, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return true;
    } catch {}
    await delay(250);
  }
  throw new Error(`Timeout waiting for ${url}`);
}

export async function setupE2EHarness(options = {}) {
  const runId = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const testRoot = path.join(os.tmpdir(), `pi-stack-e2e-${runId}`);
  const optchatHome = path.join(testRoot, '.optchat');
  const piAgentDir = path.join(testRoot, '.pi', 'agent');
  const customProjectDir = path.join(testRoot, 'custom_project');

  fs.mkdirSync(path.join(optchatHome, 'profiles', 'default', 'main'), { recursive: true });
  fs.mkdirSync(path.join(optchatHome, 'profiles', 'default', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(optchatHome, 'profiles', 'default', 'tree'), { recursive: true });
  fs.mkdirSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'main'), { recursive: true });
  fs.mkdirSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'tree'), { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(customProjectDir, { recursive: true });

  // Seed models.json in PI_CODING_AGENT_DIR so /api/models returns selectable models
  fs.writeFileSync(path.join(piAgentDir, 'models.json'), JSON.stringify({
    providers: {
      cliproxyapi: {
        baseUrl: 'http://127.0.0.1:8317/v1',
        apiKey: 'test-key',
        api: 'openai-completions',
        models: [
          { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash High', reasoning: true },
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', reasoning: true },
        ],
      },
    },
  }, null, 2) + '\n');

  fs.writeFileSync(path.join(piAgentDir, 'auth.json'), JSON.stringify({
    cliproxyapi: {
      type: 'api_key',
      key: 'test-key',
    },
  }, null, 2) + '\n');

  fs.writeFileSync(path.join(piAgentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'cliproxyapi',
    defaultModel: 'gemini-3.8-flash-high',
    defaultThinkingLevel: 'high',
  }, null, 2) + '\n');

  const day = new Date().toISOString().slice(0, 10);

  // Seed default profile config and initial message
  fs.writeFileSync(path.join(optchatHome, 'profiles', 'default', 'config.json'), JSON.stringify({
    main: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
    compactor: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
    subagent: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
  }, null, 2) + '\n');

  fs.writeFileSync(path.join(optchatHome, 'profiles', 'default', 'AGENTS.md'), '# Default profile\nInstructions for default profile.\n');
  fs.writeFileSync(path.join(optchatHome, 'profiles', 'default', 'cwd.txt'), customProjectDir + '\n');

  fs.writeFileSync(path.join(optchatHome, 'profiles', 'default', 'main', `${day}.jsonl`), [
    JSON.stringify({ i: 1, kind: 'user', date: new Date(Date.now() - 2000).toISOString(), text: 'Hello from seed message!' }),
    JSON.stringify({ i: 2, kind: 'talk', date: new Date(Date.now() - 1000).toISOString(), text: 'Hello! How can I help you today?' }),
  ].join('\n') + '\n');

  // Seed secondary_chat profile for chat-switching tests
  fs.writeFileSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'config.json'), JSON.stringify({
    main: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
    compactor: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
    subagent: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
  }, null, 2) + '\n');

  fs.writeFileSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'AGENTS.md'), '# Secondary chat\n');
  fs.writeFileSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'cwd.txt'), customProjectDir + '\n');

  fs.writeFileSync(path.join(optchatHome, 'profiles', 'secondary_chat', 'main', `${day}.jsonl`), [
    JSON.stringify({ i: 1, kind: 'user', date: new Date(Date.now() - 5000).toISOString(), text: 'Seed message in secondary chat' }),
    JSON.stringify({ i: 2, kind: 'talk', date: new Date(Date.now() - 4000).toISOString(), text: 'Response in secondary chat' }),
  ].join('\n') + '\n');

  // Ephemeral ports
  const upstreamPort = options.upstreamPort || (31000 + Math.floor(Math.random() * 500) * 2);
  const bridgePort = upstreamPort - 1;
  const cdpPort = bridgePort - 100;

  // 1. Start pi-web upstream Next.js
  const nextProc = spawn('node', [path.join(PI_WEB_DIR, 'bin/pi-web.js')], {
    cwd: PI_WEB_DIR,
    env: {
      ...process.env,
      PORT: String(upstreamPort),
      PI_WEB_HOSTNAME: '127.0.0.1',
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_WEB_NO_OPEN: '1',
      PI_OFFLINE: '1',
      NEXT_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  // 2. Start pi-web-bridge
  const bridgeServerPath = path.join(__dirname, '..', 'src', 'server.mjs');
  const bridgeProc = spawn('node', [bridgeServerPath], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(bridgePort),
      UPSTREAM_PORT: String(upstreamPort),
      UPSTREAM_HOST: '127.0.0.1',
      OPTCHAT_HOME: optchatHome,
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_BIN: MOCK_PI,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  // 3. Start Windows Chrome headless via CDP
  const winTmp = `/mnt/c/Users/User/AppData/Local/Temp/chrome_e2e_${runId}`;
  const winTmpWin = `C:\\Users\\User\\AppData\\Local\\Temp\\chrome_e2e_${runId}`;
  fs.mkdirSync(winTmp, { recursive: true });

  const chromeProc = spawn(CHROME_EXE, [
    '--headless=new',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${winTmpWin}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });

  // Wait for servers and chrome to be ready
  await Promise.all([
    waitForHttp(`http://127.0.0.1:${upstreamPort}/api/home`),
    waitForHttp(`http://127.0.0.1:${bridgePort}/api/sessions`),
    waitForHttp(`http://127.0.0.1:${cdpPort}/json/version`),
  ]);

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);

  return {
    runId,
    testRoot,
    optchatHome,
    piAgentDir,
    customProjectDir,
    bridgePort,
    upstreamPort,
    baseUrl: `http://127.0.0.1:${bridgePort}`,
    browser,
    async teardown() {
      try { await browser.close(); } catch {}
      try { chromeProc.kill('SIGTERM'); } catch {}
      try { bridgeProc.kill('SIGTERM'); } catch {}
      try { nextProc.kill('SIGTERM'); } catch {}
      await delay(300);
      try { chromeProc.kill('SIGKILL'); } catch {}
      try { bridgeProc.kill('SIGKILL'); } catch {}
      try { nextProc.kill('SIGKILL'); } catch {}
      try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(winTmp, { recursive: true, force: true }); } catch {}
    },
  };
}
