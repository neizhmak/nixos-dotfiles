import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bridge-unit-'));
const isolatedOptchatHome = path.join(isolatedRoot, '.optchat');
const isolatedPiAgentDir = path.join(isolatedRoot, '.pi', 'agent');
process.env.OPTCHAT_HOME = isolatedOptchatHome;
process.env.PI_CODING_AGENT_DIR = isolatedPiAgentDir;
if (!process.env.PI_BIN) {
  const mockPiWrapper = path.join(isolatedRoot, 'mock-pi.sh');
  const mockPiScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'mock-pi.mjs');
  fs.writeFileSync(mockPiWrapper, `#!/bin/sh\nexec "${process.execPath}" "${mockPiScript}" "$@"\n`, { mode: 0o755 });
  process.env.PI_BIN = mockPiWrapper;
}

const day = new Date().toISOString().slice(0, 10);
fs.mkdirSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'main'), { recursive: true });
fs.mkdirSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'runs'), { recursive: true });
fs.mkdirSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'tree'), { recursive: true });
fs.mkdirSync(path.join(isolatedOptchatHome, 'profiles', 'optchat', 'main'), { recursive: true });
fs.mkdirSync(path.join(isolatedOptchatHome, 'profiles', 'optchat', 'images'), { recursive: true });
fs.mkdirSync(isolatedPiAgentDir, { recursive: true });

fs.writeFileSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'AGENTS.md'), '# Default Test Profile\n');
fs.writeFileSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'config.json'), JSON.stringify({
  main: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
  compactor: { provider: 'cliproxyapi', model: 'gemini-3.8-flash-high', thinking: 'high' },
}, null, 2) + '\n');
fs.writeFileSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'main', `${day}.jsonl`), [
  JSON.stringify({ i: 1, kind: 'user', date: new Date(Date.now() - 2000).toISOString(), text: 'Seed user question' }),
  JSON.stringify({ i: 2, kind: 'talk', date: new Date(Date.now() - 1000).toISOString(), text: 'Seed assistant reply' }),
].join('\n') + '\n');
fs.writeFileSync(path.join(isolatedOptchatHome, 'profiles', 'default', 'runs', 'f96b9183.optchat.json'), JSON.stringify({
  id: 'f96b9183',
  task: 'Sample completed subagent task',
  cwd: os.homedir(),
  model: 'cliproxyapi/gemini-3.8-flash-high',
  thinking: 'high',
  parentSession: 'default',
  depth: 1,
  started: Date.now() - 5000,
  ended: Date.now() - 1000,
  state: 'completed',
  report: 'Completed subagent work.',
  guidance: [],
}, null, 2) + '\n');

const imgHash = '0123456789abcdef';
fs.writeFileSync(path.join(isolatedOptchatHome, 'profiles', 'optchat', 'images', `${imgHash}.png`), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
fs.writeFileSync(path.join(isolatedOptchatHome, 'profiles', 'optchat', 'main', `${day}.jsonl`), [
  JSON.stringify({ i: 1, kind: 'user', date: new Date(Date.now() - 4000).toISOString(), text: `Check image [image ${imgHash}]` }),
  JSON.stringify({ i: 2, kind: 'tool', date: new Date(Date.now() - 3000).toISOString(), text: 'read {"path":"README.md"}' }),
  JSON.stringify({ i: 3, kind: 'echo', date: new Date(Date.now() - 2000).toISOString(), text: 'read: README contents' }),
  JSON.stringify({ i: 4, kind: 'talk', date: new Date(Date.now() - 1000).toISOString(), text: 'Done reading README.' }),
].join('\n') + '\n');

import { createServer } from '../src/server.mjs';
import { agentPool, CORE_TOOLS } from '../src/agent-pool.mjs';
import { config, getProfilesDir } from '../src/config.mjs';
import { addBranchEntry, navigateProfileTree, readBranchState, writeBranchState } from '../src/profiles.mjs';

function request(server, path, options = {}) {
  const addr = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(body);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body, json });
        });
      }
    );
    req.on('error', reject);
    if (options.body) {
      req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

test('Bridge API integration test suite', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    agentPool.stopAll();
    server.close();
    try { fs.rmSync(isolatedRoot, { recursive: true, force: true }); } catch {}
  });

  await t.test('GET /api/sessions returns profile sessions', async () => {
    const res = await request(server, '/api/sessions');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.sessions));
    assert.ok(res.json.sessions.length > 0);
    const def = res.json.sessions.find((s) => s.id === 'default');
    assert.ok(def, 'Profile "default" should exist');
    assert.equal(def.id, 'default');
    assert.ok(typeof def.messageCount === 'number');
  });

  await t.test('GET /api/sessions/default returns transcript and tree', async () => {
    const res = await request(server, '/api/sessions/default?tail=5');
    assert.equal(res.status, 200);
    assert.equal(res.json.sessionId, 'default');
    assert.ok(res.json.leafId);
    assert.ok(Array.isArray(res.json.context.messages));
    assert.ok(res.json.context.messages.length > 0);
    assert.ok(Array.isArray(res.json.tree));
    assert.ok(res.json.tree.length > 0);
  });

  let testProfileId = '';
  await t.test('POST /api/agent/new creates a new profile', async () => {
    const unique = `test_chat_${Date.now().toString(36)}`;
    const res = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique, message: 'Initial test message' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.ok(res.json.realSessionId);
    testProfileId = res.json.realSessionId;
  });

  await t.test('PATCH /api/sessions/:id custom display rename', async () => {
    assert.ok(testProfileId);
    const customTitle = 'Мой кастомный чат 🚀';
    const res = await request(server, `/api/sessions/${testProfileId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: { name: customTitle },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);

    // Verify rename appears in profile list and info
    const check = await request(server, `/api/sessions/${testProfileId}`);
    assert.equal(check.status, 200);
    assert.equal(check.json.info.name, customTitle);
  });

  await t.test('POST /api/sessions/:id/fork forks session into a valid 0-indexed OptChat profile', async () => {
    assert.ok(testProfileId);
    const altCwd = path.join(isolatedRoot, 'fork-alt-cwd');
    fs.mkdirSync(altCwd, { recursive: true });

    // Fork the seeded optchat profile which contains an [image <hash>], toolCall and toolResult
    const res = await request(server, '/api/sessions/optchat/fork', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { cwd: altCwd, name: 'Forked OptChat' },
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.sessionId);
    assert.notEqual(res.json.sessionId, 'optchat');
    assert.equal(res.json.session.name, 'Forked OptChat');
    assert.equal(res.json.session.cwd, path.resolve(altCwd));
    assert.equal(res.json.session.parentSessionId, 'optchat');
    assert.deepEqual(res.json.session.relation, { kind: 'fork', originSessionId: 'optchat' });

    const forkMainDir = path.join(getProfilesDir(), res.json.sessionId, 'main');
    const forkFiles = fs.readdirSync(forkMainDir).filter((f) => f.endsWith('.jsonl')).sort();
    assert.ok(forkFiles.length > 0);
    const forkRows = forkFiles.flatMap((f) =>
      fs.readFileSync(path.join(forkMainDir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    );
    // Must be strictly contiguous starting from 0 for pi-optchat Memory validation
    assert.deepEqual(forkRows.map((r) => r.i), forkRows.map((_, i) => i));
    assert.match(forkRows[0].text, /\[image 0123456789abcdef\]/);
    assert.ok(fs.existsSync(path.join(getProfilesDir(), res.json.sessionId, 'images', `${imgHash}.png`)));

    // Side chat fork sets relation.kind === 'side' and honors name
    const sideRes = await request(server, '/api/sessions/optchat/fork', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { side: true, name: 'Side Check' },
    });
    assert.equal(sideRes.status, 200);
    assert.equal(sideRes.json.session.name, 'Side Check');
    assert.deepEqual(sideRes.json.session.relation, { kind: 'side', parentSessionId: 'optchat' });

    // Unmatched echo/agent-error stays kind='echo' (not 'work')
    const errSrc = 'echo_fork_src';
    const errDir = path.join(getProfilesDir(), errSrc);
    fs.mkdirSync(path.join(errDir, 'main'), { recursive: true });
    fs.writeFileSync(path.join(errDir, 'config.json'), JSON.stringify({
      main: { provider: 'cliproxyapi', model: 'gemini-helium-pool', thinking: 'low' },
      compactor: { provider: 'cliproxyapi', model: 'gemini-helium-pool', thinking: 'low' },
      subagent: { provider: 'cliproxyapi', model: 'gemini-helium-pool', thinking: 'low' },
    }));
    fs.writeFileSync(path.join(errDir, 'main', `${day}.jsonl`), [
      JSON.stringify({ i: 0, kind: 'user', date: new Date().toISOString(), text: 'hi' }),
      JSON.stringify({ i: 1, kind: 'echo', date: new Date().toISOString(), text: 'Agent error: transient timeout' }),
      JSON.stringify({ i: 2, kind: 'talk', date: new Date().toISOString(), text: 'recovered' }),
    ].join('\n') + '\n');
    const errFork = await request(server, `/api/sessions/${errSrc}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(errFork.status, 200);
    const efMain = path.join(getProfilesDir(), errFork.json.sessionId, 'main');
    const efRows = fs.readFileSync(path.join(efMain, fs.readdirSync(efMain)[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(efRows.map((r) => r.i), [0, 1, 2]);
    assert.equal(efRows[1].kind, 'echo');
    assert.equal(efRows[1].text, 'Agent error: transient timeout');

    // Long 60-char source profile ID must never collide with/overwrite itself
    const longId = 'l'.repeat(60);
    const longDir = path.join(getProfilesDir(), longId);
    fs.cpSync(errDir, longDir, { recursive: true });
    fs.writeFileSync(path.join(longDir, 'name.txt'), 'Original Long\n');
    const longFork = await request(server, `/api/sessions/${longId}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(longFork.status, 200);
    assert.notEqual(longFork.json.sessionId, longId);
    assert.equal(fs.readFileSync(path.join(longDir, 'name.txt'), 'utf8').trim(), 'Original Long');

    // Clean up forked profiles
    for (const id of [res.json.sessionId, sideRes.json.sessionId, errSrc, errFork.json.sessionId, longId, longFork.json.sessionId]) {
      await request(server, `/api/sessions/${id}`, { method: 'DELETE' });
    }
  });

  await t.test('Branching and Virtual Tree support (Edit from here)', async () => {
    assert.ok(testProfileId);

    // Add entry 1
    const entry1 = addBranchEntry(testProfileId, {
      id: 'entry_test_1',
      parentId: null,
      type: 'message',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'First question' },
    });

    // Add entry 2 (child of 1)
    const entry2 = addBranchEntry(testProfileId, {
      id: 'entry_test_2',
      parentId: 'entry_test_1',
      type: 'message',
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] },
    });

    // Add entry 3 (branch A, child of 2)
    const entry3a = addBranchEntry(testProfileId, {
      id: 'entry_test_3a',
      parentId: 'entry_test_2',
      type: 'message',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Branch A question' },
    });

    // Add entry 3b (branch B, branched from 2 - Edit from here)
    const entry3b = addBranchEntry(testProfileId, {
      id: 'entry_test_3b',
      parentId: 'entry_test_2',
      type: 'message',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Branch B question (edited)' },
    });

    // 1. Check tree structure: node 2 should have 2 children (Branching!)
    const transcript = await request(server, `/api/sessions/${testProfileId}`);
    assert.equal(transcript.status, 200);
    const tree = transcript.json.tree;
    assert.equal(tree.length, 1);
    const node1 = tree[0];
    assert.equal(node1.entry.id, 'entry_test_1');
    assert.equal(node1.children.length, 1);
    const node2 = node1.children[0];
    assert.equal(node2.entry.id, 'entry_test_2');
    assert.equal(node2.children.length, 2, 'Node 2 must have 2 branch children!');

    // 2. Test navigate_tree command
    const navRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'navigate_tree', targetId: 'entry_test_3a' },
    });
    assert.equal(navRes.status, 200);

    // 3. GET /api/sessions/:id/context?leafId=entry_test_3a
    const ctxA = await request(server, `/api/sessions/${testProfileId}/context?leafId=entry_test_3a`);
    assert.equal(ctxA.status, 200);
    const messagesA = ctxA.json.context.messages;
    assert.equal(messagesA.length, 3);
    assert.equal(messagesA[2].content, 'Branch A question');

    // 4. GET /api/sessions/:id/context?leafId=entry_test_3b
    const ctxB = await request(server, `/api/sessions/${testProfileId}/context?leafId=entry_test_3b`);
    assert.equal(ctxB.status, 200);
    const messagesB = ctxB.json.context.messages;
    assert.equal(messagesB.length, 3);
    assert.equal(messagesB[2].content, 'Branch B question (edited)');
  });

  await t.test('Tools tab: get_tools and set_tools', async () => {
    assert.ok(testProfileId);
    // Unit check: before any runtime snapshot exists, get_state falls back to CORE_TOOLS
    const initialState = await request(server, `/api/agent/${testProfileId}`);
    assert.equal(initialState.status, 200);
    assert.equal(initialState.json.state.tools.length, CORE_TOOLS.length);

    // get_tools starts the agent session when no snapshot exists yet and returns real runtime tools
    const toolsRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'get_tools' },
    });
    assert.equal(toolsRes.status, 200);
    assert.ok(Array.isArray(toolsRes.json.data));

    const stateBefore = await request(server, `/api/agent/${testProfileId}`);
    assert.equal(stateBefore.status, 200);
    const liveTools = stateBefore.json.state.tools;
    assert.ok(Array.isArray(liveTools));
    assert.ok(liveTools.some((t) => t.name === 'xonsh' && t.active === true), 'xonsh should be active');
    assert.ok(liveTools.some((t) => t.name === 'codemode' && t.active === true), 'codemode should be active');
    assert.ok(liveTools.some((t) => t.name === 'mcp__exa__web_search_exa' && t.active === true), 'Exa MCP tool should be active');
    assert.ok(liveTools.some((t) => t.name === 'bash' && t.active === false), 'bash should be registered but inactive');
    assert.ok(liveTools.some((t) => t.name === 'grep' && t.active === false), 'grep should be registered but inactive');
    assert.ok(!liveTools.some((t) => t.name === 'internal_hidden_tool'), 'hidden tools must be filtered out');
    assert.ok(stateBefore.json.state.systemPrompt.includes('xonsh'));
    assert.ok(!stateBefore.json.state.systemPrompt.includes('Active tools: configured defaults'));

    // Switching preset to ['read', 'write'] deactivates xonsh while keeping extension/MCP tools
    const setRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_tools', toolNames: ['read', 'write'] },
    });
    assert.equal(setRes.status, 200);

    const afterPreset = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'get_tools' },
    });
    assert.equal(afterPreset.status, 200);
    const byName = new Map(afterPreset.json.data.map((t) => [t.name, t]));
    assert.equal(byName.get('read')?.active, true);
    assert.equal(byName.get('write')?.active, true);
    assert.equal(byName.get('xonsh')?.active, false);
    assert.equal(byName.get('spawn')?.active, true);

    // Resetting to configured defaults restores xonsh
    const resetRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_tools' },
    });
    assert.equal(resetRes.status, 200);
    const afterReset = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'get_tools' },
    });
    assert.equal(afterReset.json.data.find((t) => t.name === 'xonsh')?.active, true);
  });

  await t.test('System Prompt & State tab: GET /api/agent/:id', async () => {
    assert.ok(testProfileId);
    const res = await request(server, `/api/agent/${testProfileId}`);
    assert.equal(res.status, 200);
    assert.ok(res.json.state);
    assert.ok(res.json.state.systemPrompt);
    assert.ok(res.json.state.tools);
  });

  await t.test('Model & Thinking Level switching: syncs main and compactor', async () => {
    assert.ok(testProfileId);

    // Switch model
    const modelRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_model', provider: 'custom-provider', modelId: 'custom-model' },
    });
    assert.equal(modelRes.status, 200);

    // Switch thinking level
    const thinkRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_thinking_level', thinkingLevel: 'xhigh' },
    });
    assert.equal(thinkRes.status, 200);

    // Verify config.json has both main AND compactor set identically
    const profileDir = path.join(getProfilesDir(), testProfileId);
    const cfg = JSON.parse(fs.readFileSync(path.join(profileDir, 'config.json'), 'utf8'));
    assert.equal(cfg.main.provider, 'custom-provider');
    assert.equal(cfg.main.model, 'custom-model');
    assert.equal(cfg.main.thinking, 'xhigh');
    assert.equal(cfg.compactor.provider, 'custom-provider');
    assert.equal(cfg.compactor.model, 'custom-model');
    assert.equal(cfg.compactor.thinking, 'xhigh');

    // Slash-containing model IDs (e.g. OpenRouter/numes vendor/model:tier) must keep provider intact
    const slashRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_model', provider: 'new-provider-1', modelId: 'dealignai/glm-5.3-uncensored-fp8:free' },
    });
    assert.equal(slashRes.status, 200);
    assert.equal(slashRes.json.data.provider, 'new-provider-1');
    assert.equal(slashRes.json.data.id, 'dealignai/glm-5.3-uncensored-fp8:free');

    const slashState = await request(server, `/api/agent/${testProfileId}`);
    assert.equal(slashState.status, 200);
    assert.equal(slashState.json.state.model.provider, 'new-provider-1');
    assert.equal(slashState.json.state.model.id, 'dealignai/glm-5.3-uncensored-fp8:free');
  });

  await t.test('Rejected model switch is reported and leaves config alone', async () => {
    assert.ok(testProfileId);
    const profileDir = path.join(getProfilesDir(), testProfileId);
    const cfgFile = path.join(profileDir, 'config.json');
    const readModel = () => {
      const st = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      return { main: st.main, compactor: st.compactor };
    };
    const before = readModel();

    // Pi rejects unknown models; the bridge must not report success nor persist the bogus choice.
    const bad = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_model', provider: 'cliproxyapi', modelId: 'no-such-model-xyz' },
    });
    assert.equal(bad.status, 500);
    assert.match(bad.json.error, /Model switch failed in Pi/);

    const after = readModel();
    assert.deepEqual(after, before);

    const state = await request(server, `/api/agent/${testProfileId}`);
    assert.equal(state.json.state.model.provider, 'new-provider-1');
    assert.equal(state.json.state.model.id, 'dealignai/glm-5.3-uncensored-fp8:free');

    // Thinking level travels with the model and is stored from live Pi state.
    const withLevel = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_model', provider: 'new-provider-2', modelId: 'gemini-hydrogen', thinkingLevel: 'xhigh' },
    });
    assert.equal(withLevel.status, 200);
    const switched = readModel();
    assert.equal(switched.main.provider, 'new-provider-2');
    assert.equal(switched.main.model, 'gemini-hydrogen');
    assert.equal(switched.main.thinking, 'xhigh');
    assert.deepEqual(switched.compactor, switched.main);
  });

  await t.test('POST /api/sessions/delete batch deletes profiles', async () => {
    assert.ok(testProfileId);
    const res = await request(server, '/api/sessions/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { ids: [testProfileId] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);

    // Verify deleted
    const check = await request(server, `/api/sessions/${testProfileId}`);
    assert.equal(check.status, 404);
  });

  await t.test('Subagents settings and run inspection', async () => {
    const sRes = await request(server, '/api/subagents/settings');
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json.enabled, false);

    const putRes = await request(server, '/api/subagents/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: { enabled: true },
    });
    assert.equal(putRes.status, 403);

    const runRes = await request(server, '/api/subagents/f96b9183');
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json.run.sessionId, 'f96b9183');
    assert.equal(runRes.json.run.parentSessionId, 'default');

    // Orphaned 'waiting' subagent from a dead process (no listening lock.sock) must be treated as interrupted
    const orphanFile = path.join(getProfilesDir(), 'default', 'runs', 'dead0001.optchat.json');
    fs.writeFileSync(orphanFile, JSON.stringify({
      id: 'dead0001',
      task: 'Orphaned subagent task',
      cwd: os.homedir(),
      model: 'cliproxyapi/gemini-3.8-flash-high',
      thinking: 'high',
      parentSession: 'default',
      depth: 1,
      started: Date.now() - 3600_000,
      state: 'waiting',
      guidance: [],
    }, null, 2) + '\n');
    const oldTime = new Date(Date.now() - 3600_000);
    fs.utimesSync(orphanFile, oldTime, oldTime);

    const orphanRes = await request(server, '/api/subagents/dead0001');
    assert.equal(orphanRes.status, 200);
    assert.equal(orphanRes.json.run.status, 'interrupted');

    const defState = await request(server, '/api/sessions/default/state');
    assert.equal(defState.status, 200);
    assert.equal(defState.json.running, false);
    fs.rmSync(orphanFile, { force: true });
  });

  await t.test('GET /api/sessions/:id/state', async () => {
    const res = await request(server, '/api/sessions/default/state');
    assert.equal(res.status, 200);
    assert.equal(typeof res.json.running, 'boolean');

    const notFound = await request(server, '/api/sessions/nonexistent_profile_xyz/state');
    assert.equal(notFound.status, 404);
  });

  await t.test('POST /api/agent/:id/lease', async () => {
    const res = await request(server, '/api/agent/default/lease', {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(typeof res.json.running, 'boolean');
    assert.equal(typeof res.json.awaitingInput, 'boolean');
    assert.equal(typeof res.json.subagentsActive, 'boolean');
  });

  await t.test('GET /api/sessions/search', async () => {
    // Normal search
    const res = await request(server, '/api/sessions/search?q=test');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.results));
    assert.equal(typeof res.json.truncated, 'boolean');

    // Over length limit
    const tooLong = await request(server, `/api/sessions/search?q=${'a'.repeat(201)}`);
    assert.equal(tooLong.status, 400);
  });

  await t.test('POST /api/sessions/stats', async () => {
    const res = await request(server, '/api/sessions/stats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { ids: ['default'] },
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.stats.default);
    const defStats = res.json.stats.default;
    assert.ok(defStats.tokens);
    assert.equal(typeof defStats.tokens.total, 'number');
    assert.equal(typeof defStats.cost, 'number');
    assert.equal(typeof defStats.toolCalls, 'number');
    assert.ok(defStats.model);
    assert.ok(defStats.thinkingLevel);
  });

  await t.test('POST /api/sessions/:id/auto-name', async () => {
    const res = await request(server, '/api/sessions/default/auto-name', {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.title);
    assert.equal(typeof res.json.title, 'string');
  });

  await t.test('GET /api/sessions/:id/export', async () => {
    const res = await request(server, '/api/sessions/default/export?inline=1');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('<!DOCTYPE html>'));
  });

  await t.test('Image serving and historical process tools in transcript', async () => {
    const res = await request(server, '/api/sessions/optchat?tail=50');
    assert.equal(res.status, 200);
    assert.ok(res.json.context.messages.length > 0);

    const hasToolCalls = res.json.context.messages.some(m => m.role === 'assistant' && m.content?.some(b => b.type === 'toolCall'));
    const hasToolResults = res.json.context.messages.some(m => m.role === 'toolResult');
    assert.ok(hasToolCalls, 'Historical assistant tool calls must be present in transcript');
    assert.ok(hasToolResults, 'Historical tool results must be present in transcript');

    const userMsgWithImages = res.json.context.messages.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'image'));
    assert.ok(userMsgWithImages, 'User message with image blocks must be present');
    const imgBlock = userMsgWithImages.content.find(b => b.type === 'image');
    assert.ok(imgBlock?.source?.url, 'Image block must have a source.url');

    const imgRes = await request(server, imgBlock.source.url);
    assert.equal(imgRes.status, 200);
    assert.ok(imgRes.headers['content-type']?.startsWith('image/'));
    assert.ok(imgRes.body.length > 0);
  });

  await t.test('Stale trunk activeLeafId auto-heals to latest trunk entry', async () => {
    // If activeLeafId is pointing to an old trunk entry and no virtual branches exist,
    // transcript requests must not truncate the trunk at that old entry.
    const profileDir = path.join(getProfilesDir(), 'default');
    writeBranchState(profileDir, {
      activeLeafId: 'entry_0',
      branches: {},
      branchedEntries: [],
    });

    const res = await request(server, '/api/sessions/default?tail=5');
    assert.equal(res.status, 200);
    assert.notEqual(res.json.leafId, 'entry_0', 'leafId must advance to the latest trunk entry');

    // branches.json should be healed to null
    const healed = readBranchState(profileDir);
    assert.equal(healed.activeLeafId, null, 'activeLeafId must be healed to null');
  });

  await t.test('GET /api/agent/debug returns valid debug snapshot with active event streams and pages', async () => {
    // Connect an SSE client with holder and User-Agent
    const addr = server.address();
    const clientReq = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path: '/api/agent/default/events?holder=page-holder-xyz',
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      },
    });

    const connectedPromise = new Promise((resolve) => {
      clientReq.on('response', (res) => {
        res.on('data', () => resolve());
      });
    });
    clientReq.end();
    await connectedPromise;

    const res = await request(server, '/api/agent/debug?session=default');
    assert.equal(res.status, 200);
    const body = res.json;

    assert.equal(typeof body.now, 'number');
    assert.ok(body.server && typeof body.server.startedAt === 'number');
    assert.ok(body.server.wrappers && typeof body.server.wrappers.alive === 'number');
    assert.ok(body.server.eventStreams && body.server.eventStreams.total >= 1);
    assert.ok(Array.isArray(body.server.pages));
    const matchingPage = body.server.pages.find((p) => p.holder === 'page-holder-xyz');
    assert.ok(matchingPage, 'server.pages must include page-holder-xyz');
    assert.equal(matchingPage.agent, 1);
    assert.equal(matchingPage.client, 'Chrome · Windows');

    assert.ok(Array.isArray(body.sessions));
    assert.ok(body.session && body.session.sessionId === 'default');
    assert.ok(Array.isArray(body.session.eventStreams));
    const matchingStream = body.session.eventStreams.find((s) => s.holder === 'page-holder-xyz');
    assert.ok(matchingStream, 'session.eventStreams must include stream with holder page-holder-xyz');
    assert.equal(matchingStream.client, 'Chrome · Windows');

    assert.ok(body.session.subagents && typeof body.session.subagents.active === 'boolean');

    // Close client
    clientReq.destroy();
  });

  await t.test('AgentSession preserves isPromptRunning across turn_end and tool execution', async () => {
    const session = agentPool.getSession('default', true);

    // Simulate start of an agent run
    session.handleEvent({ type: 'agent_start' });
    session.handleEvent({ type: 'turn_start' });
    assert.equal(session.isPromptRunning, true, 'isPromptRunning must be true after turn_start');

    // Simulate turn_end before tool execution: MUST NOT clear isPromptRunning!
    session.handleEvent({ type: 'turn_end' });
    assert.equal(session.isPromptRunning, true, 'isPromptRunning must remain true across turn_end while tools run');

    // Simulate tool execution
    session.handleEvent({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash' });
    assert.equal(session.isPromptRunning, true, 'isPromptRunning must remain true during tool execution');
    assert.equal(session.isStreaming, false, 'isStreaming must be false while tools run');

    // GET /api/agent/:id during tool execution must report running: true and isPromptRunning: true
    const res = await request(server, '/api/agent/default');
    assert.equal(res.status, 200);
    assert.equal(res.json.running, true);
    assert.equal(res.json.state.isPromptRunning, true);
    assert.equal(res.json.state.isStreaming, false);

    // End tool and settle agent
    session.handleEvent({ type: 'tool_execution_end', toolCallId: 'call_1' });
    session.handleEvent({ type: 'agent_settled' });
    assert.equal(session.isPromptRunning, false, 'isPromptRunning must be false after agent_settled');
  });

  await t.test('External turn in main/*.jsonl keeps isRunning and isPromptRunning active until talk arrives', async () => {
    const unique = `test_ext_${Date.now().toString(36)}`;
    const newRes = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique },
    });
    const profileId = newRes.json.realSessionId;
    const profileDir = path.join(getProfilesDir(), profileId);
    const mainDir = path.join(profileDir, 'main');
    fs.mkdirSync(mainDir, { recursive: true });

    const session = agentPool.getSession(profileId, true);
    session.startWatching();

    // Append external user message
    const mainFile = path.join(mainDir, '2026-11-21.jsonl');
    fs.writeFileSync(mainFile, JSON.stringify({
      i: 1,
      kind: 'user',
      date: new Date().toISOString(),
      text: 'External user prompt',
    }) + '\n');

    // Wait for fs.watch debounce
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(session.isRunning(), true, 'session must be running after external user prompt');

    const stateRes = await request(server, `/api/agent/${profileId}`);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.running, true);
    assert.equal(stateRes.json.state.isPromptRunning, true);

    // Append external talk (turn completed)
    fs.appendFileSync(mainFile, JSON.stringify({
      i: 2,
      kind: 'talk',
      date: new Date().toISOString(),
      text: 'External response completed',
    }) + '\n');

    // Wait for fs.watch debounce
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(session.isRunning(), false, 'session must be idle after external talk');

    // Clean up
    await request(server, `/api/sessions/${profileId}`, { method: 'DELETE' });
  });

  await t.test('SSE event stream receives connected and periodic heartbeat events', async () => {
    const session = agentPool.getSession('default', true);
    const addr = server.address();

    const events = [];
    const clientReq = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path: '/api/agent/default/events?holder=page-heartbeat-test',
      method: 'GET',
    });

    clientReq.on('response', (res) => {
      res.on('data', (chunk) => {
        const text = chunk.toString();
        const lines = text.split('\n');
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      });
    });
    clientReq.end();

    // Wait for connected event
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(events.length > 0);
    assert.equal(events[0].type, 'connected');

    // Trigger heartbeat manually on session
    for (const client of session.clients) {
      session.sendSseToClient(client, { type: 'heartbeat' });
    }
    await new Promise((r) => setTimeout(r, 50));

    const heartbeat = events.find((e) => e.type === 'heartbeat');
    assert.ok(heartbeat, 'Heartbeat event must be delivered to SSE client');

    clientReq.destroy();
  });

  await t.test('Standard pi RPC agent_end settles run without agent_settled', async () => {
    const unique = `test_agent_end_${Date.now().toString(36)}`;
    const newRes = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique },
    });
    const profileId = newRes.json.realSessionId;
    const session = agentPool.getSession(profileId, true);

    // Idle state check while process is alive
    const idleState = await request(server, `/api/agent/${profileId}`);
    assert.equal(idleState.status, 200);
    assert.equal(idleState.json.running, false, 'Idle alive process must report running: false');

    const idleSessionState = await request(server, `/api/sessions/${profileId}/state`);
    assert.equal(idleSessionState.status, 200);
    assert.equal(idleSessionState.json.running, false, 'Idle session state must report running: false');

    const events = [];
    const onEv = (ev) => events.push(ev);
    session.on('event', onEv);

    // Simulate standard pi --mode rpc stream (agent_start -> message_update without message_start -> message_end -> agent_end)
    session.handleEvent({ type: 'agent_start' });
    assert.equal(session.isRunning(), true);

    session.handleEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Streamed chunk' },
    });
    assert.equal(events[1].type, 'message_start', 'Bridge must synthesize message_start before orphan message_update');
    assert.equal(events[2].type, 'message_update');

    session.handleEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Streamed chunk' }],
        timestamp: Date.now(),
      },
    });
    session.handleEvent({ type: 'agent_end' });

    // Wait > 50ms for agent_end fallback timer to settle the run
    await new Promise((r) => setTimeout(r, 80));
    session.off('event', onEv);

    assert.equal(session.isPromptRunning, false, 'isPromptRunning must settle after agent_end');
    assert.equal(session.isRunning(), false, 'isRunning must be false after agent_end settles');
    assert.ok(events.some((e) => e.type === 'agent_settled'), 'agent_settled must be emitted');
    assert.ok(events.some((e) => e.type === 'prompt_done'), 'prompt_done must be emitted');

    await request(server, `/api/sessions/${profileId}`, { method: 'DELETE' });
  });

  await t.test('SSE reattach mid-tool execution replays lastTurnSnapshot and activeToolEvents', async () => {
    const unique = `test_reattach_${Date.now().toString(36)}`;
    const newRes = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique },
    });
    const profileId = newRes.json.realSessionId;
    const session = agentPool.getSession(profileId, true);
    const addr = server.address();

    // Simulate assistant toolCall message_end followed by active tool_execution_start and tool_execution_update
    session.handleEvent({ type: 'agent_start' });
    session.handleEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_mid_1', name: 'bash', arguments: { command: 'sleep 5' } }],
        timestamp: Date.now(),
      },
    });
    session.handleEvent({
      type: 'tool_execution_start',
      toolCallId: 'call_mid_1',
      toolName: 'bash',
      args: { command: 'sleep 5' },
    });
    session.handleEvent({
      type: 'tool_execution_update',
      toolCallId: 'call_mid_1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'partial progress 50%' }] },
    });

    // Connect a new SSE client mid-execution
    const replayed = [];
    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: addr.port,
        path: `/api/agent/${profileId}/events?holder=reattach-test`,
        method: 'GET',
      }, (res) => {
        res.on('data', (chunk) => {
          for (const line of chunk.toString().split('\n')) {
            if (line.startsWith('data: ')) {
              try { replayed.push(JSON.parse(line.slice(6))); } catch {}
            }
          }
          if (replayed.length >= 3) {
            req.destroy();
            resolve();
          }
        });
      });
      req.end();
    });

    assert.equal(replayed[0].type, 'connected');
    assert.equal(replayed[0].isStreaming, true);
    assert.equal(replayed[1].type, 'message_start');
    assert.equal(replayed[1].message.content[0].toolCallId, 'call_mid_1');
    assert.equal(replayed[2].type, 'tool_execution_update');
    assert.equal(replayed[2].toolCallId, 'call_mid_1');

    session.handleEvent({ type: 'tool_execution_end', toolCallId: 'call_mid_1', toolName: 'bash', isError: false });
    session.handleEvent({ type: 'agent_settled' });
    await request(server, `/api/sessions/${profileId}`, { method: 'DELETE' });
  });

  await t.test('Branched multi-tool turn preserves all tool calls across willRetry, auto_retry_start, and terminal error', async () => {
    const unique = `test_branch_retry_${Date.now().toString(36)}`;
    const newRes = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique },
    });
    const profileId = newRes.json.realSessionId;

    // Seed trunk entry and switch to branch mode (simulating Edit from here)
    addBranchEntry(profileId, {
      id: 'entry_b_seed_root',
      parentId: null,
      type: 'message',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Initial branched root' },
    });

    // Send a prompt in branch mode (bypassing real child process by inspecting session state)
    const session = agentPool.getSession(profileId, true);
    session.isPromptRunning = true;
    session.branchTurnCapture = {
      userEntryId: 'entry_b_seed_root',
      entries: [],
      wroteAny: false,
      skipFirstUserMessage: false,
    };

    // Emit 7 tool calls before a transient 429 retry
    for (let k = 1; k <= 7; k++) {
      const callId = `call_pre_${k}`;
      session.handleEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: `echo pre_${k}` } }],
          timestamp: Date.now(),
        },
      });
      session.handleEvent({
        type: 'message_end',
        message: {
          role: 'toolResult',
          toolCallId: callId,
          toolName: 'bash',
          content: [{ type: 'text', text: `pre_${k}_ok` }],
          timestamp: Date.now(),
        },
      });
    }

    // Transient error + agent_end with willRetry: true + auto_retry_start
    session.handleEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: '429: GATEWAY_BUSY',
        timestamp: Date.now(),
      },
    });
    session.handleEvent({ type: 'agent_end', willRetry: true });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(session.isPromptRunning, true, 'willRetry agent_end must not settle the run');
    assert.ok(session.branchTurnCapture, 'branchTurnCapture must stay active across willRetry');

    session.handleEvent({ type: 'auto_retry_start', attempt: 1 });

    // Emit 5 more tool calls after retry, followed by a terminal error without clean settle
    for (let k = 8; k <= 12; k++) {
      const callId = `call_post_${k}`;
      session.handleEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: `echo post_${k}` } }],
          timestamp: Date.now(),
        },
      });
      session.handleEvent({
        type: 'message_end',
        message: {
          role: 'toolResult',
          toolCallId: callId,
          toolName: 'bash',
          content: [{ type: 'text', text: `post_${k}_ok` }],
          timestamp: Date.now(),
        },
      });
    }
    session.handleEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'NATIVE_QUOTA_INSUFFICIENT',
        timestamp: Date.now(),
      },
    });

    // Even before settleRun (e.g. page reload right after error), all 12 tool calls must be persisted
    const reloaded = await request(server, `/api/sessions/${profileId}?deferThinking=1&deferMedia=1&tree=summary`);
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.json.allEntries, undefined, 'GET /api/sessions/:id must not leak internal allEntries payload');
    const toolCallCount = reloaded.json.context.messages.reduce(
      (acc, m) => acc + (m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b) => b.type === 'toolCall').length : 0),
      0,
    );
    assert.equal(toolCallCount, 12, 'All 12 tool calls across retry boundary must be preserved in transcript');

    session.handleEvent({ type: 'agent_settled' });
    await request(server, `/api/sessions/${profileId}`, { method: 'DELETE' });
  });

  await t.test('Cached /api/sessions, concurrent lease/debug responsiveness, and branch null-leaf fallback', async () => {
    const unique = `test_cache_leaf_${Date.now().toString(36)}`;
    const newRes = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique },
    });
    const profileId = newRes.json.realSessionId;
    const profileDir = path.join(getProfilesDir(), profileId);
    fs.mkdirSync(path.join(profileDir, 'main'), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'main', '2026-11-26.jsonl'),
      [
        JSON.stringify({ i: 0, kind: 'user', date: '2026-11-26T10:00:00.000Z', text: 'Root user message' }),
        JSON.stringify({ i: 1, kind: 'talk', date: '2026-11-26T10:00:01.000Z', text: 'Root assistant reply' }),
      ].join('\n') + '\n',
      'utf8',
    );
    // Simulate branch mode with null activeLeafId (e.g. Edit from root entry_0)
    fs.writeFileSync(
      path.join(profileDir, 'branches.json'),
      JSON.stringify({ mode: 'branch', activeLeafId: null, branches: {}, branchedEntries: [] }, null, 2) + '\n',
      'utf8',
    );

    const txRes = await request(server, `/api/sessions/${profileId}`);
    assert.equal(txRes.status, 200);
    assert.equal(txRes.json.context.messages.length, 2, 'Branch mode with null activeLeafId must fall back to latest entry instead of blank transcript');

    // Concurrent /api/sessions + /api/agent/:id/lease + /api/agent/debug must respond rapidly
    const [listRes, leaseRes, dbgRes] = await Promise.all([
      request(server, '/api/sessions'),
      request(server, `/api/agent/${profileId}/lease`, { method: 'POST' }),
      request(server, `/api/agent/debug?session=${encodeURIComponent(profileId)}`),
    ]);
    assert.equal(listRes.status, 200);
    assert.equal(leaseRes.status, 200);
    assert.equal(leaseRes.json.success, true);
    assert.equal(dbgRes.status, 200);
    assert.equal(dbgRes.json.session.sessionId, profileId);

    await request(server, `/api/sessions/${profileId}`, { method: 'DELETE' });
  });


  await t.test('Security & correctness hardening: traversal guards, image isolation, agentPool, navigateTree, socket protocol', async () => {
    const net = await import('node:net');
    const { getProfileImageFile, deleteProfile, navigateProfileTree } = await import('../src/profiles.mjs');
    const { findSubagent, sendSocketAction } = await import('../src/subagents.mjs');

    // 1. deleteProfile rejects path traversal and never escapes profiles/
    const sentinel = path.join(isolatedOptchatHome, 'keep-me');
    fs.mkdirSync(sentinel, { recursive: true });
    assert.throws(() => deleteProfile('../keep-me'));
    assert.ok(fs.existsSync(sentinel));
    const delTraversal = await request(server, '/api/sessions/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { ids: ['../keep-me'] },
    });
    assert.equal(delTraversal.status, 400);
    assert.ok(fs.existsSync(sentinel));
    fs.rmSync(sentinel, { recursive: true, force: true });

    // 2. getProfileImageFile rejects traversal and never leaks images across profiles
    assert.throws(() => getProfileImageFile('../other', imgHash));
    assert.equal(getProfileImageFile('default', imgHash), null);
    assert.ok(getProfileImageFile('optchat', imgHash));
    const crossImgRes = await request(server, `/api/sessions/default/images/${imgHash}`);
    assert.equal(crossImgRes.status, 404);

    // 3. findSubagent does exact id/basename match, not substring match
    assert.equal(findSubagent('96b'), null);
    assert.ok(findSubagent('f96b9183'));

    // 4. GET/POST /api/agent/:missing return 404 and do not pollute agentPool
    const beforePool = agentPool.sessions.size;
    const missGet = await request(server, '/api/agent/no_such_profile_xyz');
    assert.equal(missGet.status, 404);
    const missPost = await request(server, '/api/agent/no_such_profile_xyz', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'get_state' },
    });
    assert.equal(missPost.status, 404);
    assert.equal(agentPool.sessions.size, beforePool);

    // 5. navigateProfileTree rejects nonexistent targetId instead of persisting corrupt leaf
    const navBad = navigateProfileTree('default', 'entry_does_not_exist');
    assert.equal(navBad.cancelled, true);

    // 6. GET /api/sessions/:id clamps invalid/negative tail safely
    const badTail = await request(server, '/api/sessions/default?tail=-5');
    assert.equal(badTail.status, 200);
    assert.ok(Array.isArray(badTail.json.context.messages));

    // 7. sendSocketAction preserves envelope id/kind and waits for matching reply frame
    const sockProfile = 'sock_test';
    const sockDir = path.join(getProfilesDir(), sockProfile);
    fs.mkdirSync(sockDir, { recursive: true });
    const sockPath = path.join(sockDir, 'windows.sock');
    let received = null;
    const sockServer = net.createServer((conn) => {
      let buf = '';
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          received = JSON.parse(buf.slice(0, nl));
          conn.write(JSON.stringify({ kind: 'reply', id: received.id, text: 'ack' }) + '\n');
        }
      });
    });
    await new Promise((res) => sockServer.listen(sockPath, res));
    try {
      const reply = await sendSocketAction(sockProfile, { action: 'tell', id: 'must-not-clobber-req-id', text: '{}' }, 2000);
      assert.equal(reply, 'ack');
      assert.equal(received.kind, 'request');
      assert.equal(typeof received.id, 'number');
      assert.equal(received.action, 'tell');
    } finally {
      sockServer.close();
      fs.rmSync(sockDir, { recursive: true, force: true });
    }
  });

  await t.test('Parallel trunk tool calls match FIFO echo results and isolate Agent error entries', async () => {
    const unique = `test_parallel_tools_${Date.now().toString(36)}`;
    const newRes = await request(server, '/api/agent/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: unique },
    });

    const profileId = newRes.json.realSessionId;
    const profileDir = path.join(getProfilesDir(), profileId);
    fs.mkdirSync(path.join(profileDir, 'main'), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'main', '2026-12-02.jsonl'),
      [
        JSON.stringify({ i: 55, kind: 'tool', date: '2026-12-02T19:30:14.936Z', text: 'xonsh {"command":"echo one"}' }),
        JSON.stringify({ i: 56, kind: 'tool', date: '2026-12-02T19:30:14.936Z', text: 'xonsh {"command":"echo two"}' }),
        JSON.stringify({ i: 57, kind: 'tool', date: '2026-12-02T19:30:14.936Z', text: 'mcp__exa__web_search_exa {"query":"q1"}' }),
        JSON.stringify({ i: 58, kind: 'tool', date: '2026-12-02T19:30:14.936Z', text: 'mcp__exa__web_search_exa {"query":"q2"}' }),
        JSON.stringify({ i: 59, kind: 'echo', date: '2026-12-02T19:30:48.769Z', text: 'xonsh: first output' }),
        JSON.stringify({ i: 60, kind: 'echo', date: '2026-12-02T19:30:48.780Z', text: 'xonsh: second output' }),
        JSON.stringify({ i: 61, kind: 'echo', date: '2026-12-02T19:30:48.787Z', text: 'mcp__exa__web_search_exa: exa one result' }),
        JSON.stringify({ i: 62, kind: 'echo', date: '2026-12-02T19:30:48.795Z', text: 'mcp__exa__web_search_exa: exa two result' }),
        JSON.stringify({ i: 63, kind: 'echo', date: '2026-12-02T19:30:59.012Z', text: 'Agent error: 429: {"code":429,"message":"GATEWAY_BUSY"}' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const txRes = await request(server, `/api/sessions/${profileId}`);
    assert.equal(txRes.status, 200);
    const messages = txRes.json.context.messages;
    const toolResults = new Map(
      messages.filter((m) => m.role === 'toolResult').map((m) => [m.toolCallId, m]),
    );
    assert.equal(toolResults.size, 4, 'All 4 parallel tool calls must have distinct toolResult entries');
    assert.equal(toolResults.get('call_55')?.content?.[0]?.text, 'xonsh: first output');
    assert.equal(toolResults.get('call_56')?.content?.[0]?.text, 'xonsh: second output');
    assert.equal(toolResults.get('call_57')?.content?.[0]?.text, 'mcp__exa__web_search_exa: exa one result');
    assert.equal(toolResults.get('call_58')?.content?.[0]?.text, 'mcp__exa__web_search_exa: exa two result');

    const errMsg = messages.find((m) => m.role === 'custom' && m.customType === 'agent-error');
    assert.ok(errMsg, 'Agent error echo entry must be rendered as custom message, not toolResult');
    assert.match(errMsg.content, /GATEWAY_BUSY/);

    await request(server, `/api/sessions/${profileId}`, { method: 'DELETE' });
  });
});
