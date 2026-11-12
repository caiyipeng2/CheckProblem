import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedDocument,
  extractFileAttachment,
  m1CommandOf,
  safeSourceName,
} from '../src/m1-input.js';

function textMessage(text) {
  return {
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: 'ou_sender' },
  };
}

function fileMessage(content) {
  return {
    msg_type: 'file',
    body: { content: typeof content === 'string' ? content : JSON.stringify(content) },
    sender: { id: 'ou_sender' },
  };
}

const options = { keyword: '蔡龙' };

test('the exact M1 commands are recognized after the bot prefix and punctuation', () => {
  assert.equal(m1CommandOf(textMessage('M1提取'), options), 'extract');
  assert.equal(m1CommandOf(textMessage('m1提取'), options), 'extract');
  assert.equal(m1CommandOf(textMessage('蔡龙：M1提取'), options), 'extract');
  assert.equal(m1CommandOf(textMessage('蔡龙，请帮我 M1提取'), options), 'extract');
  assert.equal(m1CommandOf(textMessage('  M1分析  '), options), 'analyze');
  assert.equal(m1CommandOf(textMessage('@_user_1 M1提取'), options), 'extract');
});

test('sentences around the command are not commands', () => {
  assert.equal(m1CommandOf(textMessage('M1提取一下'), options), null);
  assert.equal(m1CommandOf(textMessage('请问M1提取是什么'), options), null);
  assert.equal(m1CommandOf(textMessage('M1提取 请处理这个文件'), options), null);
  assert.equal(m1CommandOf(textMessage('这个需求要做M1提取'), options), null);
  assert.equal(m1CommandOf(textMessage(''), options), null);
});

test('non-text messages carry no command', () => {
  assert.equal(m1CommandOf(fileMessage({ file_key: 'file_a', file_name: 'a.docx' }), options), null);
  assert.equal(m1CommandOf({ msg_type: 'text', body: { content: '{' } }, options), null);
});

test('a file message yields its resource reference', () => {
  const file = extractFileAttachment(fileMessage({
    file_key: 'file_v3_abc-123',
    file_name: ' 需求说明.docx ',
    file_size: 2048,
  }));

  assert.deepEqual(file, { fileKey: 'file_v3_abc-123', fileName: '需求说明.docx', fileSize: 2048 });
});

test('malformed or hostile file messages are refused', () => {
  assert.equal(extractFileAttachment(fileMessage({ file_name: 'a.docx' })), null);
  assert.equal(extractFileAttachment(fileMessage({ file_key: 'img_x', file_name: 'a.docx' })), null);
  assert.equal(extractFileAttachment(fileMessage({ file_key: 'file_a;rm -rf', file_name: 'a.docx' })), null);
  assert.equal(extractFileAttachment(fileMessage({ file_key: 'file_a' })), null);
  assert.equal(extractFileAttachment(fileMessage('{')), null);
  assert.equal(extractFileAttachment(textMessage('M1提取')), null);
});

test('only DOCX, Markdown and plain text are accepted', () => {
  for (const name of ['需求.DOCX', 'a.md', 'b.markdown', 'c.txt']) {
    assert.equal(allowedDocument(name), true, name);
  }
  for (const name of ['a.exe', 'b.pdf', 'c.docx.zip', 'docx', '', '../x.docx']) {
    assert.equal(allowedDocument(name), false, name);
  }
});

test('the stored source name cannot escape the run directory', () => {
  assert.equal(safeSourceName('需求说明.docx'), '需求说明.docx');
  assert.equal(safeSourceName('../../etc/passwd.docx'), 'passwd.docx');
  assert.equal(safeSourceName('C:\\temp\\a.md'), 'a.md');
  assert.equal(safeSourceName('///'), 'source');
  assert.equal(safeSourceName('x'.repeat(300) + '.docx').length, 120);
});
