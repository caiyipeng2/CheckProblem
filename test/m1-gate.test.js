import test from 'node:test';
import assert from 'node:assert/strict';
import { isArtOnlyTitle, isExplicitAnalysis } from '../src/m1-gate.js';

const message = (text, mentions = []) => ({
  msg_type: 'text',
  body: { content: JSON.stringify({ text }) },
  sender: { id: 'ou_sender', sender_type: 'user' },
  mentions,
});

test('art, UI and interface titles are recognized as art-only documents', () => {
  assert.equal(isArtOnlyTitle('原始人V2美术需求清单'), true);
  assert.equal(isArtOnlyTitle('UI 设计稿'), true);
  assert.equal(isArtOnlyTitle('游戏UI界面'), true);
  assert.equal(isArtOnlyTitle('原画需求'), true);
  assert.equal(isArtOnlyTitle('特效需求'), true);
  assert.equal(isArtOnlyTitle('动画需求'), true);
  assert.equal(isArtOnlyTitle('界面还原清单'), true);
  assert.equal(isArtOnlyTitle('宝石系统'), false);
  assert.equal(isArtOnlyTitle('Build pipeline'), false);
  assert.equal(isArtOnlyTitle(''), false);
});

test('an explicit analysis request needs both the trigger and an analysis verb', () => {
  assert.equal(isExplicitAnalysis(message('蔡龙 帮我分析这份文档'), '蔡龙'), true);
  assert.equal(isExplicitAnalysis(message('蔡龙 看下这个需求'), '蔡龙'), true);
  assert.equal(isExplicitAnalysis(message('蔡龙 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w'), '蔡龙'), false);
  assert.equal(isExplicitAnalysis(message('需求文档 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w'), '蔡龙'), false);
  assert.equal(
    isExplicitAnalysis(message('@_user_1 分析一下', [{ id: 'ou_bot', name: '蔡龙' }]), '蔡龙'),
    true,
  );
});
