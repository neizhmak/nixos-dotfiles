import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupE2EHarness } from './e2e-harness.mjs';

test('Comprehensive GUI E2E Test Suite for pi-web-bridge', { timeout: 300000 }, async (t) => {
  const harness = await setupE2EHarness();
  t.after(async () => {
    await harness.teardown();
  });

  const { browser, baseUrl, optchatHome, customProjectDir } = harness;

  async function createTestPage() {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    return { context, page };
  }

  // 1. Basic prompt send, agent execution wait, and final response rendering
  await t.test('1. Basic prompt send and response rendering', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const testMsg = 'Hello from basic E2E prompt test';
      await page.locator('textarea').fill(testMsg);
      await page.locator('button[title="Send"]').click();

      await page.locator(`text="${testMsg}"`).first().waitFor({ state: 'visible' });
      await page.locator('text="Processed response for: Hello from basic E2E prompt test"').first().waitFor({ state: 'visible', timeout: 15000 });
      console.log('PASS: Basic prompt sent and response rendered successfully');
    } finally {
      await context.close();
    }
  });

  // 2. Clicking Cancel / aborting an active run
  await t.test('2. Clicking Cancel / aborting active run', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      await page.locator('textarea').fill('slow_response_for_cancel test prompt');
      await page.locator('button[title="Send"]').click();

      const stopBtn = page.locator('button[title="Stop agent"]');
      await stopBtn.waitFor({ state: 'visible', timeout: 5000 });
      await stopBtn.click();

      await stopBtn.waitFor({ state: 'detached', timeout: 10000 });
      await page.locator('button[title="Send"]').waitFor({ state: 'visible', timeout: 10000 });
      console.log('PASS: Cancel / abort active run stopped the agent cleanly');
    } finally {
      await context.close();
    }
  });

  // 3. "Edit from" message branching
  await t.test('3. Edit from message branching', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const msg1 = 'First root question for branching';
      await page.locator('textarea').fill(msg1);
      await page.locator('button[title="Send"]').click();
      await page.locator(`text="Processed response for: ${msg1}"`).first().waitFor({ state: 'visible', timeout: 15000 });

      // Hover over the outer UserMessage container (which owns onMouseEnter) to reveal "Edit from here"
      const userMsgOuter = page.locator('div', { has: page.locator('button[title="Edit from here — branches within this session"]') }).filter({ hasText: msg1 }).last();
      await userMsgOuter.scrollIntoViewIfNeeded();
      await userMsgOuter.hover();

      const editBtn = page.locator('button[title="Edit from here — branches within this session"]').last();
      await editBtn.waitFor({ state: 'visible', timeout: 5000 });
      await editBtn.click();

      await page.locator('button[aria-label="Cancel"]').last().waitFor({ state: 'visible', timeout: 5000 });

      const editedMsg = 'Edited branch second question';
      await page.locator('textarea').fill(editedMsg);
      await page.locator('button[title="Send"]').click();

      await page.locator(`text="Processed response for: ${editedMsg}"`).first().waitFor({ state: 'visible', timeout: 15000 });

      const branchNavBtn = page.locator('button[aria-label="Branches"]');
      await branchNavBtn.waitFor({ state: 'visible', timeout: 5000 });
      console.log('PASS: Edit from branching created a new branch in tree and view');
    } finally {
      await context.close();
    }
  });

  // 4. "Fork" session branching
  await t.test('4. Fork session branching', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const userMsgOuter = page.locator('div', { has: page.locator('button[title="New session — creates an independent copy from here"]') }).filter({ hasText: 'Hello from seed message!' }).last();
      await userMsgOuter.scrollIntoViewIfNeeded();
      await userMsgOuter.hover();

      const forkBtn = userMsgOuter.locator('button[title="New session — creates an independent copy from here"]').first();
      await forkBtn.waitFor({ state: 'visible', timeout: 5000 });
      await forkBtn.click();

      await page.waitForFunction(() => {
        const sid = new URLSearchParams(window.location.search).get('session');
        return sid && sid !== 'default' && sid.includes('fork');
      }, { timeout: 10000 });

      await page.locator('text="Hello from seed message!"').first().waitFor({ state: 'visible' });
      console.log('PASS: Fork created a new session with copied branch history');
    } finally {
      await context.close();
    }
  });

  // 5. System prompt panel tab
  await t.test('5. System prompt panel tab inspection', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const sysBtn = page.locator('button[aria-label="System prompt"]');
      await sysBtn.waitFor({ state: 'visible' });
      await sysBtn.click();

      const panel = page.locator('.system-prompt-panel');
      await panel.waitFor({ state: 'visible', timeout: 5000 });
      const promptText = await panel.innerText();
      assert.ok(promptText.includes('<cwd>'), 'System prompt must contain <cwd>');
      assert.ok(promptText.includes('<instructions>'), 'System prompt must contain <instructions>');

      await sysBtn.click();
      await panel.waitFor({ state: 'detached', timeout: 5000 });
      console.log('PASS: System prompt panel opened and displayed prompt contents');
    } finally {
      await context.close();
    }
  });

  // 6. External tools / tool definitions panel tab
  await t.test('6. External tools panel tab inspection', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const toolsBtn = page.locator('button[aria-label="Tool definitions"]');
      await toolsBtn.waitFor({ state: 'visible' });
      await toolsBtn.click();

      const panel = page.locator('.tool-definitions-panel');
      await panel.waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('.tool-definitions-item:has-text("bash")').waitFor({ state: 'visible' });
      await page.locator('.tool-definitions-item:has-text("read")').waitFor({ state: 'visible' });

      await page.locator('.tool-definitions-item:has-text("bash")').click();
      await page.locator('.tool-definition-field-name:has-text("command")').waitFor({ state: 'visible' });

      await toolsBtn.click();
      await panel.waitFor({ state: 'detached', timeout: 5000 });
      console.log('PASS: Tool definitions panel displayed declared tools and parameters');
    } finally {
      await context.close();
    }
  });

  // 7. Creating chats in non-default pwd
  await t.test('7. Creating chat in non-default pwd', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?cwd=${encodeURIComponent(customProjectDir)}`, { waitUntil: 'domcontentloaded' });
      await page.locator('.new-session-context').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const customPrompt = 'First prompt in custom project folder';
      await page.locator('textarea').fill(customPrompt);
      await page.locator('button[title="Send"]').click();

      await page.locator(`text="Processed response for: ${customPrompt}"`).first().waitFor({ state: 'visible', timeout: 15000 });

      await page.waitForFunction(() => Boolean(new URLSearchParams(window.location.search).get('session')), { timeout: 10000 });
      const newSid = await page.evaluate(() => new URLSearchParams(window.location.search).get('session'));
      assert.ok(newSid, 'Session ID must be set in URL');

      const cwdTxt = fs.readFileSync(path.join(optchatHome, 'profiles', newSid, 'cwd.txt'), 'utf8').trim();
      assert.equal(cwdTxt, customProjectDir, 'Profile cwd must match customProjectDir');
      console.log('PASS: Chat created in non-default pwd with correct project grouping');
    } finally {
      await context.close();
    }
  });

  // 8. Switching models in existing chats
  await t.test('8. Switching models in existing chat', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const modelBtn = page.locator('.model-selector.is-toolbar > button');
      await modelBtn.waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const btn = document.querySelector('.model-selector.is-toolbar > button');
        return btn && !btn.disabled;
      }, { timeout: 10000 });
      await modelBtn.click();

      const listbox = page.locator('[role="listbox"]');
      await listbox.waitFor({ state: 'visible' });

      const claudeOption = listbox.locator('[role="option"]:has-text("Claude Sonnet 4.6")');
      await claudeOption.click();

      await listbox.waitFor({ state: 'detached' });

      await page.waitForTimeout(200);
      const cfg = JSON.parse(fs.readFileSync(path.join(optchatHome, 'profiles', 'default', 'config.json'), 'utf8'));
      assert.equal(cfg.main.model, 'claude-sonnet-4-6');
      assert.equal(cfg.main.provider, cfg.compactor.provider);
      assert.equal(cfg.main.model, cfg.compactor.model);
      console.log('PASS: Model switched in existing chat and synced config.json');
    } finally {
      await context.close();
    }
  });

  // 9. Switching models in yet-to-be-created chats (creation stage)
  await t.test('9. Switching models in fresh new session before sending prompt', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?cwd=${encodeURIComponent(customProjectDir)}`, { waitUntil: 'domcontentloaded' });
      await page.locator('.new-session-context').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const modelBtn = page.locator('.model-selector.is-toolbar > button');
      await modelBtn.waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const btn = document.querySelector('.model-selector.is-toolbar > button');
        return btn && !btn.disabled;
      }, { timeout: 10000 });
      await modelBtn.click();

      const listbox = page.locator('[role="listbox"]');
      await listbox.waitFor({ state: 'visible' });
      const claudeOption = listbox.locator('[role="option"]:has-text("Claude Sonnet 4.6")');
      await claudeOption.click();

      await page.locator('textarea').fill('Prompt with pre-selected model');
      await page.locator('button[title="Send"]').click();

      await page.locator('text="Processed response for: Prompt with pre-selected model"').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForFunction(() => Boolean(new URLSearchParams(window.location.search).get('session')), { timeout: 10000 });
      const newSid = await page.evaluate(() => new URLSearchParams(window.location.search).get('session'));
      assert.ok(newSid);

      const cfg = JSON.parse(fs.readFileSync(path.join(optchatHome, 'profiles', newSid, 'config.json'), 'utf8'));
      assert.equal(cfg.main.model, 'claude-sonnet-4-6');
      assert.equal(cfg.main.model, cfg.compactor.model);
      console.log('PASS: Pre-creation model selection properly initialized new profile');
    } finally {
      await context.close();
    }
  });

  // 10. Renaming chats (manual rename via sidebar menu)
  await t.test('10. Renaming chat via sidebar menu', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      const defaultRow = page.locator('[data-row-key="session:group:default"]');
      await defaultRow.waitFor({ state: 'visible' });
      await defaultRow.hover();

      await defaultRow.locator('button[aria-label="More actions"]').click();
      const menu = page.locator('[role="menu"]');
      await menu.waitFor({ state: 'visible' });

      await menu.locator('[role="menuitem"]:has-text("Rename")').click();

      const renameInput = defaultRow.locator('input');
      await renameInput.waitFor({ state: 'visible' });
      await renameInput.fill('Renamed Test Profile 🌟');
      await page.keyboard.press('Enter');

      await defaultRow.locator('text="Renamed Test Profile 🌟"').waitFor({ state: 'visible', timeout: 5000 });

      const nameTxt = fs.readFileSync(path.join(optchatHome, 'profiles', 'default', 'name.txt'), 'utf8').trim();
      assert.equal(nameTxt, 'Renamed Test Profile 🌟');
      console.log('PASS: Chat renamed via sidebar menu');
    } finally {
      await context.close();
    }
  });

  // 11. Accurate display, live updates, and switching between chat subagents (SubagentViewer)
  await t.test('11. Subagent execution, side panel tab viewer, and switcher', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      await page.locator('textarea').fill('spawn subagent for automated testing');
      await page.locator('button[title="Send"]').click();

      // Wait for final response so Process details group renders, then expand it if collapsed
      await page.locator('text="Processed response for: spawn subagent for automated testing"').first().waitFor({ state: 'visible', timeout: 15000 });

      const expandProcessBtn = page.locator('button[title="Expand process details"]').last();
      if (await expandProcessBtn.isVisible().catch(() => false)) {
        await expandProcessBtn.click();
      }

      const subTabBtn = page.locator('button[title="View sub-agent work in side panel"]').last();
      await subTabBtn.waitFor({ state: 'visible', timeout: 10000 });
      await subTabBtn.click();

      // Verify right panel opens with SubagentViewer
      await page.locator('text="Verification Subagent"').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('text="All subagent checks passed cleanly."').first().waitFor({ state: 'visible', timeout: 5000 });

      // Open top bar Agents switcher dropdown
      const agentsBtn = page.locator('button[aria-label^="Agents"]').first();
      await agentsBtn.waitFor({ state: 'visible', timeout: 5000 });
      await agentsBtn.click();

      const agentListbox = page.locator('[role="listbox"][aria-label="Agents"]');
      await agentListbox.waitFor({ state: 'visible', timeout: 5000 });
      await agentListbox.locator('text="Verification Subagent"').first().waitFor({ state: 'visible' });

      await agentsBtn.click();
      console.log('PASS: Subagent spawned, opened in side panel viewer, and listed in switcher');
    } finally {
      await context.close();
    }
  });

  // 12. Real-time streaming of thinking, toolCall, and tool_execution_update BEFORE final reply
  await t.test('12. Live mid-run streaming of thinking and tool execution events', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      await page.locator('textarea').fill('live_stream_mid_flight test');
      await page.locator('button[title="Send"]').click();

      // 1. Verify Stop agent button is visible (agent is actively executing)
      const stopBtn = page.locator('button[title="Stop agent"]');
      await stopBtn.waitFor({ state: 'visible', timeout: 5000 });

      // 2. Verify live thinking block appears in DOM BEFORE final answer arrives (collapsed preview -> click to expand full thinking)
      const thinkingBtn = page.locator('button[title="Thinking"]').last();
      await thinkingBtn.waitFor({ state: 'visible', timeout: 5000 });
      await thinkingBtn.click();
      await page.locator('text=/Live thinking step 1/').first().waitFor({ state: 'visible', timeout: 5000 });

      // 3. Verify live bash tool call card appears and expands to show streaming tool_execution_update chunks while still running
      const toolCardBtn = page.locator('button:has-text("bash")').last();
      await toolCardBtn.waitFor({ state: 'visible', timeout: 5000 });
      await toolCardBtn.click();

      await page.locator('text=/Streaming tool output chunk \\d+/').first().waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await stopBtn.isVisible(), true, 'Agent must still be running while streaming tool output chunks');

      // 4. Now wait for completion without reloading
      await page.locator('text="Processed response for: live_stream_mid_flight test"').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('button[title="Send"]').waitFor({ state: 'visible', timeout: 5000 });
      console.log('PASS: Live thinking, tool call, and streaming tool output rendered in real time during execution');
    } finally {
      await context.close();
    }
  });

  // 13. Switching chats & reloading tab mid-run immediately reattaches to active stream
  await t.test('13. Mid-run chat switch and tab reload reattach to active execution', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      // Start a 2.8s multi-phase live run in default session
      await page.locator('textarea').fill('live_stream_mid_flight switch_and_reload');
      await page.locator('button[title="Send"]').click();

      const stopBtn = page.locator('button[title="Stop agent"]');
      await stopBtn.waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('button:has-text("bash")').last().waitFor({ state: 'visible', timeout: 5000 });

      // Switch to secondary_chat in sidebar while default is still running
      const secondaryRow = page.locator('[data-row-key="session:group:secondary_chat"]');
      await secondaryRow.waitFor({ state: 'visible', timeout: 5000 });
      await secondaryRow.click();
      await page.locator('text="Seed message in secondary chat"').first().waitFor({ state: 'visible', timeout: 5000 });

      // Switch back to default session while it is still running
      const defaultRow = page.locator('[data-row-key="session:group:default"]');
      await defaultRow.click();

      // Verify active run state is immediately restored (Stop agent button + bash tool card)
      await stopBtn.waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('button:has-text("bash")').last().waitFor({ state: 'visible', timeout: 5000 });

      // Also reload the page mid-run and verify seamless reattach + final response delivery
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('text="Processed response for: live_stream_mid_flight switch_and_reload"').first().waitFor({ state: 'visible', timeout: 10000 });
      console.log('PASS: Mid-run chat switch and page reload reattached cleanly and rendered final result');
    } finally {
      await context.close();
    }
  });

  // 14. Concurrent operation across two browser contexts simultaneously (two devices)
  await t.test('14. Concurrent operation from two browser contexts (device sync)', async () => {
    const devA = await createTestPage();
    const devB = await createTestPage();
    try {
      await devA.page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await devB.page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });

      await devA.page.locator('textarea').waitFor({ state: 'visible' });
      await devB.page.locator('textarea').waitFor({ state: 'visible' });

      const concurrentMsg = 'Message sent from Device A';
      await devA.page.locator('textarea').fill(concurrentMsg);
      await devA.page.locator('button[title="Send"]').click();

      await devA.page.locator(`text="Processed response for: ${concurrentMsg}"`).first().waitFor({ state: 'visible', timeout: 15000 });
      await devB.page.locator(`text="Processed response for: ${concurrentMsg}"`).first().waitFor({ state: 'visible', timeout: 15000 });
      console.log('PASS: Device A and Device B remained in sync in real time via SSE');
    } finally {
      await devA.context.close();
      await devB.context.close();
    }
  });

  // 15. Starting chat -> closing tab -> reopening same chat
  await t.test('15. Closing tab and reopening same chat restores full state', async () => {
    const tab1 = await createTestPage();
    const reattachMsg = 'Message before closing tab';

    await tab1.page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
    await tab1.page.locator('textarea').waitFor({ state: 'visible' });

    await tab1.page.locator('textarea').fill(reattachMsg);
    await tab1.page.locator('button[title="Send"]').click();
    await tab1.page.locator(`text="Processed response for: ${reattachMsg}"`).first().waitFor({ state: 'visible', timeout: 15000 });

    await tab1.context.close();

    const tab2 = await createTestPage();
    try {
      await tab2.page.goto(`${baseUrl}/?session=default`, { waitUntil: 'domcontentloaded' });
      await tab2.page.locator(`text="Processed response for: ${reattachMsg}"`).first().waitFor({ state: 'visible', timeout: 10000 });
      console.log('PASS: Reopening chat after tab close restored full message history');
    } finally {
      await tab2.context.close();
    }
  });

  // 16. Deleting chats via sidebar
  await t.test('16. Deleting chat via sidebar', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?cwd=${encodeURIComponent(customProjectDir)}`, { waitUntil: 'domcontentloaded' });
      await page.locator('.new-session-context').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('textarea').waitFor({ state: 'visible' });
      await page.locator('textarea').fill('Temporary chat to be deleted');
      await page.locator('button[title="Send"]').click();
      await page.locator('text="Processed response for: Temporary chat to be deleted"').first().waitFor({ state: 'visible', timeout: 15000 });

      await page.waitForFunction(() => Boolean(new URLSearchParams(window.location.search).get('session')), { timeout: 10000 });
      const delSid = await page.evaluate(() => new URLSearchParams(window.location.search).get('session'));
      assert.ok(delSid);

      const row = page.locator(`[data-row-key="session:group:${delSid}"]`);
      await row.waitFor({ state: 'visible' });
      await row.hover();
      await row.locator('button[aria-label="More actions"]').click();

      const menu = page.locator('[role="menu"]');
      await menu.waitFor({ state: 'visible' });
      await menu.locator('[role="menuitem"]:has-text("Delete")').click();

      const confirmBtn = row.locator('button:has-text("Delete")');
      await confirmBtn.waitFor({ state: 'visible', timeout: 5000 });
      await confirmBtn.click();

      await row.waitFor({ state: 'detached', timeout: 10000 });

      assert.ok(!fs.existsSync(path.join(optchatHome, 'profiles', delSid)), 'Profile directory must be removed from disk');
      console.log('PASS: Chat deleted cleanly from sidebar and filesystem');
    } finally {
      await context.close();
    }
  });

  // 17. Branched multi-tool turn preserves all tool calls across retry + error + reload, and Debug panel shows healthy lease
  await t.test('17. Branched multi-tool turn persistence across retry/error/reload and healthy Debug panel', async () => {
    const { context, page } = await createTestPage();
    try {
      await page.goto(`${baseUrl}/?session=secondary_chat`, { waitUntil: 'domcontentloaded' });
      await page.locator('textarea').waitFor({ state: 'visible' });

      // Edit from seed message in secondary_chat to enter branch mode cleanly
      const userMsgOuter = page.locator('div', { has: page.locator('button[title="Edit from here — branches within this session"]') }).filter({ hasText: 'Seed message in secondary chat' }).last();
      await userMsgOuter.scrollIntoViewIfNeeded();
      await userMsgOuter.hover();
      const editBtn = page.locator('button[title="Edit from here — branches within this session"]').last();
      await editBtn.waitFor({ state: 'visible', timeout: 5000 });
      await editBtn.click();
      await page.locator('button[aria-label="Cancel"]').last().waitFor({ state: 'visible', timeout: 5000 });

      await page.locator('textarea').fill('multi_tool_retry_branch test');
      await page.locator('button[title="Send"]').click();

      // Wait for all 10 tool calls and terminal error banner to render
      await page.locator('text=/NATIVE_QUOTA_INSUFFICIENT/').first().waitFor({ state: 'visible', timeout: 15000 });
      const beforeReloadCount = await page.locator('button:has-text("bash")').count();
      assert.ok(beforeReloadCount >= 10, `Expected at least 10 bash calls before reload, got ${beforeReloadCount}`);

      // Reload the page and verify all 10 tool calls persist in the branched transcript
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('text=/NATIVE_QUOTA_INSUFFICIENT/').first().waitFor({ state: 'visible', timeout: 15000 });
      const afterReloadCount = await page.locator('button:has-text("bash")').count();
      assert.ok(afterReloadCount >= 10, `Expected at least 10 bash calls after reload, got ${afterReloadCount}`);

      // Open Debug panel and verify no lease/poll timeout issues
      const debugBtn = page.locator('button[aria-label="Debug"]').first();
      await debugBtn.waitFor({ state: 'visible', timeout: 5000 });
      await debugBtn.click();
      await page.waitForTimeout(600);
      const bodyText = await page.evaluate(() => document.body.innerText);
      assert.ok(!bodyText.includes('No answer in 5 s'), 'Debug panel must not report 5s timeout');
      console.log('PASS: All 10 branched tool calls persisted across retry/error/reload and Debug panel is healthy');
    } finally {
      await context.close();
    }
  });
});
