import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIntentCard, buildIntentHelpCard, buildIntentResolvedCard } from '../src/intent-card.js';

test('the intent card offers troubleshooting and requirement analysis', () => {
  const card = buildIntentCard({
    originMessageId: 'om_origin',
    chatId: 'oc_chat',
    question: '这个怎么弄',
  });
  const text = JSON.stringify(card);

  assert.equal(card.schema, '2.0');
  assert.match(text, /需要我做什么/);
  assert.equal(text.includes('"action":"fault"'), true);
  assert.equal(text.includes('"action":"requirements"'), true);
  assert.equal(text.includes('"originMessageId":"om_origin"'), true);
  assert.equal(text.includes('"chatId":"oc_chat"'), true);
});

test('the help card asks for a link or file and has no action buttons', () => {
  const card = buildIntentHelpCard({ originMessageId: 'om_origin' });
  const text = JSON.stringify(card);

  assert.match(text, /在线文档链接/);
  assert.match(text, /5 分钟/);
  assert.equal(text.includes('"type":"callback"'), false);
});

test('the resolved card explains where the request went', () => {
  const fault = JSON.stringify(buildIntentResolvedCard({ action: 'fault' }));
  const requirements = JSON.stringify(buildIntentResolvedCard({ action: 'requirements' }));
  assert.match(fault, /故障排查/);
  assert.match(requirements, /需求分析/);
});

test('the requirements button is hidden for senders outside the whitelist', () => {
  const card = buildIntentCard({
    originMessageId: 'om_origin',
    chatId: 'oc_chat',
    question: '这个怎么弄',
    allowRequirements: false,
  });
  const text = JSON.stringify(card);

  assert.equal(text.includes('"action":"requirements"'), false);
  assert.equal(text.includes('"action":"fault"'), true);
  assert.match(text, /白名单/);
});
