import assert from 'node:assert/strict';
import test from 'node:test';
import { KillSwitchGuidedNexaDevBot } from '../src/kill-switch-bot.js';

test('Codex dispatch is private, approval-bound, and runs once', async t => {
  const bot = new KillSwitchGuidedNexaDevBot({ OWNER_TELEGRAM_ID: '42', APPROVAL_SIGNING_SECRET: 'test-secret' });
  const approvals = new Map();
  const consumed = new Set();
  t.mock.method(bot.replayStore, 'isConfigured', () => true);
  t.mock.method(bot.replayStore, 'put', async ({ nonce, payload }) => approvals.set(nonce, payload));
  t.mock.method(bot.replayStore, 'peek', async ({ nonce }) => approvals.get(nonce));
  t.mock.method(bot.replayStore, 'consume', async ({ nonce }) => {
    if (consumed.has(nonce)) return false;
    consumed.add(nonce);
    return true;
  });

  const chat = { id: 42, type: 'private' };
  const sender = { id: 42 };
  const task = 'Fix <example> & add a test\nKeep the existing API.';
  const repo = { id: '123', fullName: 'owner/repo', defaultBranch: 'main', htmlUrl: 'https://github.com/owner/repo' };
  t.mock.method(bot.github, 'getRepository', async ref => {
    assert.ok(ref === repo.fullName || ref === Number(repo.id));
    return repo;
  });
  const dispatch = t.mock.method(bot.github, 'requestJson', async (url, label, request) => {
    assert.equal(url, 'https://api.github.com/repos/owner/repo/actions/workflows/nexa-codex.yml/dispatches');
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.body, { ref: 'main', inputs: { task }, return_run_details: true });
    return { workflow_run_id: 456 };
  });
  t.mock.method(bot.telegram, 'sendMessage', async (chatId, text, markup) => ({ text, markup }));
  t.mock.method(bot.telegram, 'editMessageText', async (chatId, messageId, text, markup) => ({ text, markup }));
  t.mock.method(bot.telegram, 'answerCallbackQuery', async () => {});
  const message = { text: `/codex owner/repo ${task}`, from: sender, chat };

  assert.equal((await bot.handleUpdate({ message: { ...message, from: { id: 43 } } })).ignored, true);
  assert.equal((await bot.handleUpdate({ message: { ...message, chat: { ...chat, type: 'group' } } })).ok, false);
  assert.equal(await bot.router.dispatchCallback('codex:dispatch', { isOwner: true, ownerId: '42' }), null);

  const prepared = await bot.handleUpdate({ message });
  assert.equal(prepared.ok, true);
  assert.match(prepared.res.text, /&lt;example&gt; &amp;/);
  const callback = prepared.res.markup.inline_keyboard[0][0].callback_data;
  assert.ok(callback.startsWith('approve:') && callback.length <= 64);
  assert.equal(dispatch.mock.callCount(), 0);

  const query = { id: 'callback', data: callback, from: sender, message: { chat, message_id: 1 } };
  const approved = await bot.handleUpdate({ callback_query: query });
  assert.equal(approved.approved, true);
  assert.equal(approved.res.markup.inline_keyboard[0][0].callback_data, 'run:123:456');
  assert.equal(approved.res.markup.inline_keyboard[0][1].url, 'https://github.com/owner/repo/actions/runs/456');
  assert.equal((await bot.handleUpdate({ callback_query: query })).approvalRejected, true);
  assert.equal(dispatch.mock.callCount(), 1);
});
