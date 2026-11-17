import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectWhiteboardTexts,
  composeDocument,
  parseDocumentStructure,
  renderSupplement,
  sheetToMarkdown,
} from '../src/m1-doc-source.js';

const XML = [
  '<title id="t">需求</title>',
  '<img id="i1" name="image.png" alt="图为商店界面，右上角显示金币。" />',
  '<img id="i2" name="empty.png" alt="" />',
  '<whiteboard id="w1" token="board_1"></whiteboard>',
  '<sheet id="s1" sheet-id="sheet_a" token="sht_1"></sheet>',
  '<p><source name="配置.xlsx" mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" size="761147" token="file_1"/></p>',
  '<figure id="f1"><source name="演示.mp4" mime="video/mp4" size="6548968" token="file_2"/></figure>',
].join('');

test('the structure parser finds images, boards, sheets, attachments and videos', () => {
  const structure = parseDocumentStructure(XML);

  assert.deepEqual(structure.images, [
    { name: 'image.png', alt: '图为商店界面，右上角显示金币。' },
    { name: 'empty.png', alt: '' },
  ]);
  assert.deepEqual(structure.whiteboards, [{ token: 'board_1' }]);
  assert.deepEqual(structure.sheets, [{ token: 'sht_1', sheetId: 'sheet_a' }]);
  assert.equal(structure.attachments[0].name, '配置.xlsx');
  assert.equal(structure.attachments[0].token, 'file_1');
  assert.equal(structure.videos[0].name, '演示.mp4');
  assert.equal(structure.videos[0].token, 'file_2');
});

test('whiteboard text nodes are collected without duplicates', () => {
  const nodes = [
    { text: { text: '开始', rich_text: { paragraphs: [{ elements: [{ text_element: { text: '开始' } }] }] } } },
    { text: '结束' },
    { shape: { text: '结束' } },
  ];

  assert.deepEqual(collectWhiteboardTexts(nodes), ['开始', '结束']);
});

test('a sheet becomes a markdown table inside the row and column caps', () => {
  const cells = [
    [{ value: '名称' }, { value: '目标' }],
    [{ value: '百万富翁' }, { value: '6000|金币\n第二行' }],
    [{ value: '' }, { value: '' }],
  ];

  const table = sheetToMarkdown(cells, { maxRows: 10, maxCols: 10 });

  assert.match(table, /\| 名称 \| 目标 \|/);
  assert.match(table, /百万富翁/);
  assert.equal(table.includes('6000\\|金币 第二行'), true);
});

test('the supplement renders every asset class and the unread list', () => {
  const doc = renderSupplement({
    images: [{ name: 'image.png', alt: '界面说明' }],
    whiteboards: [{ token: 'board_1', texts: ['开始', '结束'] }],
    sheets: [{ sheetId: 'sheet_a', table: '| A |\n| --- |\n| 1 |' }],
    linkedDocs: [{ title: '关联需求', url: 'https://x/docx/2', content: '关联正文' }],
    attachments: [{ name: '配置.xlsx' }],
    videos: [{ name: '演示.mp4' }],
    unresolved: ['外部链接：https://example.com'],
  });

  assert.match(doc, /画面文字说明/);
  assert.match(doc, /界面说明/);
  assert.match(doc, /未附图片文件/);
  assert.match(doc, /画板 board_1/);
  assert.match(doc, /开始/);
  assert.match(doc, /内嵌表格 sheet_a/);
  assert.match(doc, /关联需求/);
  assert.match(doc, /关联正文/);
  assert.match(doc, /未读取内容/);
  assert.match(doc, /配置\.xlsx/);
  assert.match(doc, /演示\.mp4/);
  assert.match(doc, /example\.com/);
});

test('composition keeps the primary text and truncates an oversize supplement', () => {
  const primary = '# 主文档\n\n正文';
  const supplement = '补充'.repeat(200);

  const full = composeDocument({ primary, supplement, maxBytes: 100_000 });
  const cut = composeDocument({ primary, supplement, maxBytes: Buffer.byteLength(primary) + 200 });

  assert.match(full, /# 主文档/);
  assert.match(full, /补充补充/);
  assert.match(cut, /# 主文档/);
  assert.match(cut, /已截断/);
  assert.ok(Buffer.byteLength(cut) <= Buffer.byteLength(primary) + 200);
});

test('an absurdly small byte budget still terminates', () => {
  const out = composeDocument({ primary: '# 主文档\n正文', supplement: '补充', maxBytes: 1 });

  assert.match(out, /已截断/);
});
