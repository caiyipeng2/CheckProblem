import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventDeduper, isCandidate, normalizeEvent } from '../src/event-intake.js';

const cfg = {
  triggerKeyword: '蔡龙',
  documentHosts: ['hellowd.feishu.cn'],
  autoSenders: ['ou_nanke', '丁可'],
  selfOpenId: 'ou_self',
};

test('bot echoes, edited messages and non-group chats never become candidates', () => {
  assert.equal(isCandidate({ chat_type: 'group', sender_type: 'bot', content: '蔡龙' }, cfg), false);
  assert.equal(isCandidate({ chat_type: 'group', sender_type: 'user', content: '蔡龙 报错', update_time: '1' }, cfg), false);
  assert.equal(isCandidate({ chat_type: 'p2p', sender_type: 'user', content: '蔡龙 报错' }, cfg), false);
});

test('an addressed message is a candidate even without a signal', () => {
  assert.equal(isCandidate({ chat_type: 'group', sender_type: 'user', content: '蔡龙 这个怎么弄' }, cfg), true);
  assert.equal(isCandidate({
    chat_type: 'group', sender_type: 'user', content: '看下',
    mentions: [{ id: 'ou_bot', name: '蔡龙' }],
  }, cfg), true);
});

test('passive planners trigger only on a document link or an M1 command', () => {
  assert.equal(isCandidate({
    chat_type: 'group', sender_type: 'user', sender_id: 'ou_nanke',
    content: 'https://hellowd.feishu.cn/docx/Abc1234567890',
  }, cfg), true);
  assert.equal(isCandidate({
    chat_type: 'group', sender_type: 'user', sender_id: 'ou_nanke', content: '大家好',
  }, cfg), false);
  assert.equal(isCandidate({
    chat_type: 'group', sender_type: 'user', sender_id: 'ou_nanke', content: 'M1分析',
  }, cfg), true);
  assert.equal(isCandidate({
    chat_type: 'group', sender_type: 'user', sender_id: 'ou_other', senderNameAtFilter: '丁可',
    content: 'https://hellowd.feishu.cn/docx/Abc1234567890',
  }, { ...cfg, senderName: '丁可' }), true);
});

test('files and images are fetched so the engine can attach them to a task', () => {
  assert.equal(isCandidate({ chat_type: 'group', sender_type: 'user', message_type: 'file', content: '' }, cfg), true);
  assert.equal(isCandidate({ chat_type: 'group', sender_type: 'user', message_type: 'image', content: '' }, cfg), true);
});

test('normalizeEvent fetches the raw message and the preceding context', async () => {
  const raw = {
    message_id: 'om_1', chat_id: 'oc_x', create_time: '1790000000300',
    msg_type: 'text', body: { content: JSON.stringify({ text: '蔡龙 报错' }) },
    sender: { id: 'ou_a', sender_type: 'user' }, mentions: [],
  };
  const page = [
    { message_id: 'om_0', create_time: '1790000000100' },
    { message_id: 'om_1', create_time: '1790000000300' },
  ];
  const lark = {
    got: '',
    async getMessage(id) { this.got = id; return raw; },
    async listMessagesAsBot(chatId, { pageSize }) {
      assert.equal(chatId, 'oc_x');
      assert.ok(pageSize >= 10);
      return page;
    },
  };

  const message = await normalizeEvent({ message_id: 'om_1', chat_id: 'oc_x' }, { lark, contextMessages: 2 });

  assert.equal(lark.got, 'om_1');
  assert.equal(message.chat_id, 'oc_x');
  assert.equal(message.body.content.includes('报错'), true);
  assert.deepEqual(message.context.map((item) => item.message_id), ['om_0']);
});

test('normalizeEvent returns null when the raw message cannot be read', async () => {
  const lark = { async getMessage() { throw new Error('nope'); } };
  assert.equal(await normalizeEvent({ message_id: 'om_1' }, { lark }), null);
});

test('the deduper claims each message id once and evicts the oldest', () => {
  const dedupe = createEventDeduper({ limit: 2 });
  assert.equal(dedupe.claim('om_1'), true);
  assert.equal(dedupe.claim('om_1'), false);
  assert.equal(dedupe.claim('om_2'), true);
  assert.equal(dedupe.claim('om_3'), true);
  assert.equal(dedupe.claim('om_1'), true, 'evicted ids may be claimed again');
});
