import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIntent, extractDocLinks, findRecentDocLink, isAnalysisFollowUp } from '../src/intent.js';

const OPTIONS = {
  keyword: '蔡龙',
  documentHosts: ['hellowd.feishu.cn'],
  faultKeywords: ['报错', '崩溃', '未到账', 'bug'],
};

function textMessage(text, mentions = []) {
  return {
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: 'ou_sender' },
    mentions,
  };
}

function postWithImage(text) {
  return {
    msg_type: 'post',
    body: {
      content: JSON.stringify({
        content: [[{ tag: 'text', text }, { tag: 'img', image_key: 'img_v3_abc' }]],
      }),
    },
    sender: { id: 'ou_sender' },
  };
}

function fileMessage(name = '需求.docx') {
  return {
    msg_type: 'file',
    body: { content: JSON.stringify({ file_key: 'file_v3_a', file_name: name }) },
    sender: { id: 'ou_sender' },
  };
}

test('docx and wiki links are parsed only from allowed hosts', () => {
  const links = extractDocLinks(
    '看看 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w 和 https://evil.example.com/docx/ABC',
    OPTIONS.documentHosts,
  );

  assert.deepEqual(links, [{
    url: 'https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w',
    host: 'hellowd.feishu.cn',
    kind: 'docx',
    token: 'OCgddiDEfo9jojxG5v1cMsh5n1w',
  }]);
});

test('a wiki link is recognized as a document link', () => {
  const [link] = extractDocLinks('https://hellowd.feishu.cn/wiki/LZvMw9abcDEF123', ['hellowd.feishu.cn']);
  assert.equal(link.kind, 'wiki');
  assert.equal(link.token, 'LZvMw9abcDEF123');
});

test('an addressed fault keyword goes to troubleshooting', () => {
  assert.equal(classifyIntent(textMessage('蔡龙 奖励一直未到账'), OPTIONS).kind, 'fault');
  assert.equal(classifyIntent(textMessage('@_user_1 又崩溃了', [{ id: 'ou_bot', name: '蔡龙' }]), OPTIONS).kind, 'fault');
});

test('an explicit 故障排查 wins even when a document link is present', () => {
  const message = textMessage('蔡龙 故障排查 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w');
  assert.equal(classifyIntent(message, OPTIONS).kind, 'fault');
});

test('a document link is M1 even when the text also carries a fault keyword', () => {
  const message = textMessage('蔡龙 这个需求有点异常，看文档 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w');
  const result = classifyIntent(message, OPTIONS);
  assert.equal(result.kind, 'm1_document');
  assert.equal(result.links.length, 1);
});

test('a document file is M1 even without addressing', () => {
  const result = classifyIntent(fileMessage(), OPTIONS);
  assert.equal(result.kind, 'm1_document');
  assert.equal(result.file.fileName, '需求.docx');
});

test('an addressed message with no signal asks what to do', () => {
  assert.equal(classifyIntent(textMessage('蔡龙 这个怎么弄'), OPTIONS).kind, 'ask');
});

test('an addressed message with an image goes to troubleshooting', () => {
  assert.equal(classifyIntent(postWithImage('蔡龙 看下这个'), OPTIONS).kind, 'fault');
});

test('unaddressed chatter, fault words and unsupported links do nothing', () => {
  assert.equal(classifyIntent(textMessage('今天天气不错'), OPTIONS).kind, 'none');
  assert.equal(classifyIntent(textMessage('又崩溃了'), OPTIONS).kind, 'none');
  assert.equal(classifyIntent(textMessage('蔡龙 看看 https://example.com/docx/ABC'), OPTIONS).kind, 'ask');
});

test('a spreadsheet link is recognized as a document link', () => {
  const [link] = extractDocLinks('https://hellowd.feishu.cn/sheets/PKLnsHeRShnUlNtgEGwcyw2Mn6d', ['hellowd.feishu.cn']);
  assert.equal(link.kind, 'sheets');
  assert.equal(link.token, 'PKLnsHeRShnUlNtgEGwcyw2Mn6d');
});

test('a short analysis follow-up is still a document request', () => {
  assert.equal(isAnalysisFollowUp('帮我分析这份文档'), true);
  assert.equal(isAnalysisFollowUp('蔡龙 分析一下'), true);
  assert.equal(isAnalysisFollowUp('这个文档不错'), false);
  assert.equal(isAnalysisFollowUp('今天吃什么'), false);
});

test('the nearest same-sender document link is recovered from context', () => {
  const link = textMessage('https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w');
  link.sender.id = 'ou_planner';
  const other = textMessage('https://hellowd.feishu.cn/docx/AAAAAAAAAAAA');
  other.sender.id = 'ou_other';
  const follow = textMessage('蔡龙 帮我分析这份文档');
  follow.sender.id = 'ou_planner';

  const found = findRecentDocLink([link, other, follow], follow, OPTIONS.documentHosts);
  assert.equal(found.link.token, 'OCgddiDEfo9jojxG5v1cMsh5n1w');
  assert.equal(found.message, link);
});

test('a link from another sender is not reused for a follow-up', () => {
  const link = textMessage('https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w');
  link.sender.id = 'ou_other';
  const follow = textMessage('蔡龙 帮我分析这份文档');
  follow.sender.id = 'ou_planner';

  assert.equal(findRecentDocLink([link, follow], follow, OPTIONS.documentHosts), null);
});
