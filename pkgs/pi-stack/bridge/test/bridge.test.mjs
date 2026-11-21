import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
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

  await t.test('POST /api/sessions/:id/fork forks session into a new profile', async () => {
    assert.ok(testProfileId);
    const res = await request(server, `/api/sessions/${testProfileId}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.sessionId);
    assert.notEqual(res.json.sessionId, testProfileId);

    // Clean up forked profile
    await request(server, `/api/sessions/${res.json.sessionId}`, { method: 'DELETE' });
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
    const res = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'get_tools' },
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.data));
    assert.equal(res.json.data.length, CORE_TOOLS.length);

    const setRes = await request(server, `/api/agent/${testProfileId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'set_tools', toolNames: ['read', 'write'] },
    });
    assert.equal(setRes.status, 200);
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
});
