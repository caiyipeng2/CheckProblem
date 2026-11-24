import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openM1Store } from '../src/m1-store.js';
import { createM1Requests } from '../src/m1-requests.js';
import { createWorkSlot } from '../src/work-slot.js';

const MANIFEST = {
  extractor_version: 'm1-documents-v1',
  file_sha256: 'aeffd16bc6d6aa724cec61c7f48f46ca36a6bd43f129e2a90385c4243e5ad369',
  fingerprint: { name: '需求.docx', sha256: 'aeffd16bc6d6aa724cec61c7f48f46ca36a6bd43f129e2a90385c4243e5ad369', bytes: 10 },
  blocks: [{ block_id: 'b1' }, { block_id: 'b2' }],
};
const SOURCE = {
  source_id: 'source-c6cea9f3ed755d9e2dfe',
  model_access: false,
  sections: [{ section_id: 'section-1', title: '需求', text: '附件正文' }],
};

const ANALYSIS = {
  analysis_id: 'analysis-1',
  requirements: [{ requirement_id: 'req-1' }],
  risks: [{ risk_id: 'risk-1' }, { risk_id: 'risk-2' }],
  testpoints: [{ testpoint_id: 'tp-1' }],
  questions: [],
  gaps: [],
  cases: [{
    case_id: 'case-1',
    title: '打开商店',
    review_status: 'DRAFT',
    approved: false,
    preconditions: ['已登录'],
    steps: ['点击商店'],
    expectation: { assertions: [{ assertion_id: 'assert-1', description: '商店打开' }] },
  }],
};
const ANALYSIS_RUN = {
  status: 'PASS',
  counts: { requirements: 1, risks: 2, testpoints: 1, cases: 1, questions: 0, gaps: 0 },
};

function tmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-m1-requests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function textMessage(id, text, sender = 'ou_sender') {
  return {
    message_id: id,
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: sender, sender_type: 'user' },
  };
}

function fileMessage(id, fileName, { sender = 'ou_sender', fileSize = 2048 } = {}) {
  return {
    message_id: id,
    msg_type: 'file',
    body: {
      content: JSON.stringify({ file_key: `file_${id}`, file_name: fileName, file_size: fileSize }),
    },
    sender: { id: sender, sender_type: 'user' },
  };
}

function makeHarness(t, {
  bridgeResult, bridgeGate, analyzeResult, analyzeRun = ANALYSIS_RUN, analyzeAnalysis = ANALYSIS,
  m1Overrides = {}, larkOverrides = {}, bridgeOverrides = {}, docClient = null, tapdCases = null,
  withTapd = false, videoFrames = null,
} = {}) {
  const dir = tmpDir(t);
  const m1 = {
    enabled: true,
    allowedSenders: ['ou_sender'],
    reviewers: ['ou_sender', 'ou_reviewer'],
    model: { allow: false },
    limits: {
      maxDocumentBytes: 1024 * 1024,
      maxCasesPerBatch: 50,
      tapdCaseTimeoutMs: 15_000,
      casePageSize: 5,
    },
    paths: { dir: join(dir, 'state', 'm1'), ledgerFile: join(dir, 'state', 'm1', 'ledger.json') },
    ...m1Overrides,
  };
  const config = {
    chatId: 'oc_chat',
    root: dir,
    triggerKeyword: '蔡龙',
    m1,
    paths: { imagesDir: join(dir, 'tmp') },
  };
  if (withTapd) {
    config.projects = [{ id: 'weapon', name: '武器店' }];
    config.tapd = { tokenFile: 'C:/secrets/tapd.token', workspaces: { weapon: { workspaceId: '59180547' } } };
    m1.tapd = { enabled: true, workspaces: { weapon: { workspaceId: '59180547', categoryId: -1, type: '功能测试' } } };
  }
  const store = openM1Store(m1.paths.ledgerFile, { dir: m1.paths.dir });
  const larkCalls = [];
  const lark = {
    async reply(messageId, text) {
      larkCalls.push({ op: 'reply', messageId, text });
      return { messageId: 'om_reply' };
    },
    async sendCard(chatId, card) {
      larkCalls.push({ op: 'sendCard', chatId, card });
      return { messageId: 'om_card' };
    },
    async sendFile({ chatId, filePath }) {
      larkCalls.push({ op: 'sendFile', chatId, filePath });
      return { messageId: 'om_file_sent' };
    },
    async updateCard(messageId, card) {
      larkCalls.push({ op: 'updateCard', messageId, card });
      return { messageId };
    },
    async fetchDocument({ doc, format = 'markdown' }) {
      larkCalls.push({ op: 'fetch', doc, format });
      if (format === 'xml') {
        return {
          documentId: 'docx_1',
          revisionId: 7,
          content: '<img name="i.png" alt="商店界面描述"/><whiteboard token="board_1"/><sheet token="sht_1" sheet-id="sheet_a"/>',
        };
      }
      return { documentId: 'docx_1', revisionId: 7, content: '# 需求\n\n正文' };
    },
    async getDocumentMeta({ token }) {
      larkCalls.push({ op: 'docMeta', token });
      return { title: '转生需求', url: 'https://hellowd.feishu.cn/docx/' + token };
    },
    async exportWhiteboardRaw({ token }) {
      larkCalls.push({ op: 'board', token });
      return [{ text: '开始' }, { text: '结束' }];
    },
    async getWorkbookInfo({ token }) {
      larkCalls.push({ op: 'workbook', token });
      return { title: '伐木狗策划工作分配', revision: 173, sheets: [{ sheetId: 'ea3469', sheetName: 'Sheet1', rowCount: 199, columnCount: 20, hidden: false }] };
    },
    async readSheet({ token, sheetId }) {
      larkCalls.push({ op: 'sheet', token, sheetId });
      return [[{ value: '名称' }, { value: '目标' }], [{ value: '金币' }, { value: '6000' }]];
    },
    async readSheetCells({ token, sheetId }) {
      larkCalls.push({ op: 'sheetCells', token, sheetId });
      return [[{ value: '名称' }, { value: '目标' }], [{ value: '金币' }, { value: '6000' }]];
    },
    async downloadDriveFile({ token, outputPath }) {
      larkCalls.push({ op: 'downloadDrive', token, outputPath });
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, 'asset-bytes');
      return { path: outputPath, size: 11 };
    },
    async downloadFile({ messageId, fileKey, outputPath }) {
      larkCalls.push({ op: 'downloadFile', messageId, fileKey, outputPath });
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, 'document-bytes');
      return { path: outputPath, size: 10 };
    },
    ...larkOverrides,
  };
  const bridgeCalls = [];
  const bridge = {
    async extractDocument({ input, outputDir }) {
      bridgeCalls.push({ op: 'extract', input, outputDir });
      if (bridgeGate) await bridgeGate;
      if (bridgeResult && !bridgeResult.ok) return bridgeResult;
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, 'document-manifest.json'), JSON.stringify(MANIFEST));
      writeFileSync(join(outputDir, 'source.json'), JSON.stringify(SOURCE));
      return bridgeResult ?? { ok: true };
    },
    async describeMedia({ frames, output }) {
      bridgeCalls.push({ op: 'describeMedia', frames, output });
      return { ok: true, json: { summary: '视频演示升级', scenes: [{ frame: 1, description: '点击升级' }], uncertain: [] } };
    },
    async extractAsset({ script, file, kind, output }) {
      bridgeCalls.push({ op: 'asset', script, file, kind, output });
      if (kind === 'xlsx') {
        return { ok: true, json: { ok: true, rows: [['名称', '目标'], ['金币', '6000']], truncated: false } };
      }
      return { ok: true, json: { ok: true, text: 'PDF 正文', truncated: false } };
    },
    async analyzeDocument({ input, outputDir, allowModel }) {
      bridgeCalls.push({ op: 'analyze', input, outputDir, allowModel });
      if (analyzeResult && !analyzeResult.ok) return analyzeResult;
      mkdirSync(outputDir, { recursive: true });
      const analysis = typeof analyzeAnalysis === 'function' ? analyzeAnalysis({ input }) : analyzeAnalysis;
      writeFileSync(join(outputDir, 'run.json'), JSON.stringify(analyzeRun));
      writeFileSync(join(outputDir, 'analysis.json'), JSON.stringify(analysis));
      return analyzeResult ?? { ok: true };
    },
    async reviewM1({ input, output, reviewer, decision, comment, caseIds }) {
      bridgeCalls.push({ op: 'review', input, output, reviewer, decision, comment, caseIds });
      const analysis = JSON.parse(readFileSync(input, 'utf8'));
      const status = { approved: 'APPROVED', changes_requested: 'CHANGES_REQUESTED', rejected: 'REJECTED' }[decision];
      for (const item of analysis.cases) {
        if (!caseIds.includes(item.case_id)) continue;
        item.review_status = status;
        item.approved = decision === 'approved';
      }
      writeFileSync(output, JSON.stringify(analysis));
      return { ok: true };
    },
    async recordResult({ analysis: analysisPath, result, output }) {
      const payload = JSON.parse(readFileSync(result, 'utf8'));
      bridgeCalls.push({ op: 'record', payload });
      const data = JSON.parse(readFileSync(analysisPath, 'utf8'));
      data.result_history = [...(data.result_history ?? []), payload];
      writeFileSync(output, JSON.stringify(data));
      return { ok: true };
    },
    async reportGaps({ input, output }) {
      const analysis = JSON.parse(readFileSync(input, 'utf8'));
      const report = {
        blocked_reason: ['unreviewed_cases'],
        planned_cases: analysis.cases.length,
        coverage_by_category: { normal: { planned: 1, reviewed: 0, approved: 0, executed: 0 } },
        manual_result_summary: { recorded: 0, pass: 0, fail: 0, blocked: 0 },
      };
      bridgeCalls.push({ op: 'gaps', input, output });
      writeFileSync(output, JSON.stringify(report));
      return { ok: true, json: report };
    },
    async promoteM1({ input, output }) {
      const analysis = JSON.parse(readFileSync(input, 'utf8'));
      const handoff = { status: 'BLOCKED', analysis_id: analysis.analysis_id, unresolved_bindings: ['build_id'] };
      bridgeCalls.push({ op: 'handoff', input, output });
      writeFileSync(output, JSON.stringify(handoff));
      return { ok: true, json: handoff };
    },
    ...bridgeOverrides,
  };
  const slot = createWorkSlot();
  let now = 1_000_000;
  const requests = createM1Requests({
    config,
    store,
    bridge,
    lark,
    slot,
    doc: docClient,
    tapdCases,
    videoFrames: videoFrames ?? undefined,
    clock: () => now,
    log: null,
  });

  return {
    requests,
    store,
    larkCalls,
    bridgeCalls,
    slot,
    advance: (ms) => { now += ms; },
    dir,
  };
}

const ops = (calls, op) => calls.filter((call) => call.op === op);
const lastCard = (calls) => ops(calls, 'updateCard').at(-1)?.card;

test('an unauthorized sender is refused and never opens a pending window', async (t) => {
  const h = makeHarness(t);

  const consumed = await h.requests.handleMessage(textMessage('om_1', 'M1提取', 'ou_stranger'));
  const fileConsumed = await h.requests.handleMessage(fileMessage('om_2', '需求.docx', { sender: 'ou_stranger' }));

  assert.equal(consumed, true);
  assert.equal(fileConsumed, false);
  assert.match(ops(h.larkCalls, 'reply')[0].text, /权限/);
  assert.equal(h.store.list().length, 0);
});

test('the command opens a five minute file window', async (t) => {
  const h = makeHarness(t);

  const consumed = await h.requests.handleMessage(textMessage('om_1', '蔡龙：M1提取'));

  assert.equal(consumed, true);
  assert.match(ops(h.larkCalls, 'reply')[0].text, /5 分钟/);
});

test('a document without a pending command is left to the other flows', async (t) => {
  const h = makeHarness(t);

  assert.equal(await h.requests.handleMessage(fileMessage('om_1', '需求.docx')), false);
  assert.equal(h.bridgeCalls.length, 0);
});

test('an expired window no longer accepts a document', async (t) => {
  const h = makeHarness(t);
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));

  h.advance(5 * 60 * 1000 + 1);
  assert.equal(await h.requests.handleMessage(fileMessage('om_2', '需求.docx')), false);
  assert.equal(h.store.list().length, 0);
});

test('an unsupported file is refused but the window stays open', async (t) => {
  const h = makeHarness(t);
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));

  assert.equal(await h.requests.handleMessage(fileMessage('om_2', '需求.pdf')), true);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /docx/);
  assert.equal(h.store.list().length, 0);

  assert.equal(await h.requests.handleMessage(fileMessage('om_3', '需求.docx')), true);
  await h.requests.whenIdle();
  assert.equal(h.store.list().length, 1);
});

test('an oversized document is refused before any extraction', async (t) => {
  const h = makeHarness(t, { m1Overrides: { limits: { maxDocumentBytes: 1024 } } });
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));

  assert.equal(await h.requests.handleMessage(fileMessage('om_2', '需求.docx', { fileSize: 4096 })), true);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /大小上限/);
  assert.equal(h.bridgeCalls.length, 0);
});

test('a valid document is extracted, stored and reported on the card', async (t) => {
  const h = makeHarness(t);
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));

  assert.equal(await h.requests.handleMessage(fileMessage('om_2', '需求.docx')), true);
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'extracted');
  assert.equal(run.projectId, null);
  assert.equal(run.analysisId, null);
  assert.equal(run.file.fileName, '需求.docx');
  assert.deepEqual(run.summary, {
    sha256: MANIFEST.file_sha256,
    extractorVersion: 'm1-documents-v1',
    sections: 1,
    blocks: 2,
    sourceId: 'source-c6cea9f3ed755d9e2dfe',
    modelAccess: false,
  });

  assert.equal(h.bridgeCalls.length, 1);
  assert.equal(h.bridgeCalls[0].input, join(h.dir, 'state', 'm1', run.runId, 'source', '需求.docx'));
  assert.equal(existsSync(h.bridgeCalls[0].input), true);
  assert.equal(readFileSync(h.bridgeCalls[0].input, 'utf8'), 'document-bytes');

  assert.equal(ops(h.larkCalls, 'sendCard').length, 1);
  const card = lastCard(h.larkCalls);
  assert.match(JSON.stringify(card), /抽取完成/);
  assert.match(JSON.stringify(card), /章节：1/);
});

test('an extraction failure is recorded as a fixed code instead of throwing', async (t) => {
  const h = makeHarness(t, { bridgeResult: { ok: false, code: 'M1_TIMEOUT', exitCode: 124 } });
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'extract_failed');
  assert.equal(run.error, 'M1_TIMEOUT');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /M1_TIMEOUT/);
});

test('a busy work slot is reported instead of starting a second extraction', async (t) => {
  const h = makeHarness(t);
  h.slot.tryStart('other-heavy-work', () => new Promise(() => {}));
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));

  assert.equal(await h.requests.handleMessage(fileMessage('om_2', '需求.docx')), true);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /其他任务/);
  assert.equal(h.store.list().length, 0);
});

test('messages sent by an app are never treated as M1 input', async (t) => {
  const h = makeHarness(t);
  const message = textMessage('om_1', 'M1提取');
  message.sender.sender_type = 'app';

  assert.equal(await h.requests.handleMessage(message), false);
  assert.equal(h.larkCalls.length, 0);
});

test('whenIdle waits for a slow extraction instead of returning early', async (t) => {
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const h = makeHarness(t, { bridgeGate: gate });
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));

  let idle = false;
  const waiting = h.requests.whenIdle().then(() => { idle = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(idle, false, 'whenIdle must not resolve while the extraction is still running');
  assert.equal(h.store.list()[0].status, 'extracting');

  release();
  await waiting;
  assert.equal(h.store.list()[0].status, 'extracted');
});

test('flush turns an extraction interrupted by a crash into a fixed failure', async (t) => {
  const h = makeHarness(t);
  const run = h.store.create({
    chatId: 'oc_chat',
    messageId: 'om_old',
    initiator: 'ou_sender',
    projectId: null,
  });
  h.store.update(run.runId, (record) => {
    record.status = 'extracting';
    record.file = { fileName: '旧需求.docx', bytes: 1 };
    record.cardMessageId = 'om_card';
  });

  await h.requests.flush();

  const [after] = h.store.list();
  assert.equal(after.status, 'extract_failed');
  assert.equal(after.error, 'M1_INTERRUPTED');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /M1_INTERRUPTED/);

  await h.requests.flush();
  assert.equal(h.store.list()[0].status, 'extract_failed');
  assert.equal(ops(h.larkCalls, 'updateCard').length, 1, 'flush is idempotent');
});

test('a download failure is recorded as a fixed code instead of staying in progress', async (t) => {
  const h = makeHarness(t, {
    larkOverrides: {
      async downloadFile() {
        throw new Error('token=secret');
      },
    },
  });
  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'extract_failed');
  assert.equal(run.error, 'M1_DOWNLOAD_FAILED');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /M1_DOWNLOAD_FAILED/);
  assert.equal(JSON.stringify(lastCard(h.larkCalls)).includes('secret'), false);
});

test('M1分析 without model permission falls back to extraction', async (t) => {
  const h = makeHarness(t);

  assert.equal(await h.requests.handleMessage(textMessage('om_1', 'M1分析')), true);
  assert.match(ops(h.larkCalls, 'reply')[0].text, /未授权模型分析/);

  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.kind, 'extract');
  assert.equal(run.status, 'extracted');
  assert.deepEqual(h.bridgeCalls.map((call) => call.op), ['extract']);
});

test('M1分析 with permission drafts cases and shows the case-list button', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });
  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.kind, 'analyze');
  assert.equal(run.status, 'drafted');
  assert.equal(run.analysisId, 'analysis-1');
  assert.equal(run.counts.cases, 1);
  assert.equal(h.store.readArtifact(run.runId, 'analysis').analysis_id, 'analysis-1');

  const analyzeCall = h.bridgeCalls.find((call) => call.op === 'analyze');
  assert.equal(analyzeCall.allowModel, true);
  assert.equal(analyzeCall.input, join(h.dir, 'state', 'm1', run.runId, 'source', '需求.docx'));
  assert.equal(existsSync(analyzeCall.input), true);

  const card = JSON.stringify(lastCard(h.larkCalls));
  assert.match(card, /草稿完成/);
  assert.match(card, /用例列表/);
});

test('a BLOCKED run with a usable analysis still becomes a draft with gaps', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { model: { allow: true } },
    analyzeRun: { status: 'BLOCKED', category: 'DOCUMENT_ANALYSIS_FAILED', counts: { cases: 1, gaps: 1 } },
  });
  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  assert.equal(run.counts.gaps, 1);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /覆盖缺口 1 个/);
});

test('a BLOCKED run without a usable analysis is recorded with its category', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { model: { allow: true } },
    analyzeRun: { status: 'BLOCKED', category: 'MODEL_ACCESS_NOT_AUTHORIZED', counts: {} },
    analyzeAnalysis: null,
  });
  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'analysis_failed');
  assert.equal(run.error, 'MODEL_ACCESS_NOT_AUTHORIZED');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /MODEL_ACCESS_NOT_AUTHORIZED/);
});

test('an analysis call failure is recorded as a fixed code', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { model: { allow: true } },
    analyzeResult: { ok: false, code: 'M1_TIMEOUT', exitCode: 124 },
  });
  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'analysis_failed');
  assert.equal(run.error, 'M1_TIMEOUT');
});

function draftedRun(h, { analysis = ANALYSIS, projectId = null } = {}) {
  const run = h.store.create({
    chatId: 'oc_chat',
    messageId: 'om_file',
    initiator: 'ou_sender',
    projectId,
  });
  h.store.writeArtifact(run.runId, 'analysis', analysis);
  h.store.update(run.runId, (record) => {
    record.status = 'drafted';
    record.kind = 'analyze';
    record.analysisId = analysis.analysis_id;
    record.cardMessageId = 'om_card';
    record.counts = { cases: analysis.cases.length };
  });
  return h.store.get(run.runId);
}

function cardEvent(run, action, extra = {}) {
  return {
    type: 'card.action.trigger',
    chat_id: run.chatId,
    message_id: run.cardMessageId,
    operator_id: 'ou_reviewer',
    action_value: JSON.stringify({
      workflow: 'm1', action, runId: run.runId, revision: run.revision, page: 0, ...extra,
    }),
  };
}

function replyMessage(text, parentId) {
  return {
    message_id: 'om_reply',
    msg_type: 'text',
    parent_id: parentId,
    body: { content: JSON.stringify({ text }) },
    sender: { id: 'ou_reviewer', sender_type: 'user' },
  };
}

test('the case list and case detail update the same card', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'list')), true);
  await h.requests.whenIdle();
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /打开商店/);

  assert.equal(h.requests.enqueue(cardEvent(run, 'detail', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();
  const text = JSON.stringify(lastCard(h.larkCalls));
  assert.match(text, /已登录/);
  assert.match(text, /点击商店/);
  assert.equal(text.includes('"action":"approve"'), true);
});

test('a stale revision is refused and the card is repainted at the current one', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);
  const stale = cardEvent(run, 'detail', { caseId: 'case-1' });
  stale.action_value = stale.action_value.replace(`"revision":${run.revision}`, '"revision":0');

  assert.equal(h.requests.enqueue(stale), true);
  await h.requests.whenIdle();

  assert.equal(ops(h.larkCalls, 'updateCard').length, 1);
  assert.equal(JSON.stringify(lastCard(h.larkCalls)).includes(`"revision":${run.revision}`), true);
});

test('a non-reviewer cannot approve', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);
  const event = cardEvent(run, 'approve', { caseId: 'case-1' });
  event.operator_id = 'ou_stranger';

  assert.equal(h.requests.enqueue(event), true);
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.some((call) => call.op === 'review'), false);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /审核/);
});

test('approving a case reviews exactly that case and refreshes the card', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'approve', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();

  const review = h.bridgeCalls.find((call) => call.op === 'review');
  assert.deepEqual(review.caseIds, ['case-1']);
  assert.equal(review.decision, 'approved');
  assert.equal(review.reviewer, 'ou_reviewer');
  assert.equal(h.store.readArtifact(run.runId, 'analysis').cases[0].review_status, 'APPROVED');
  assert.equal(h.store.get(run.runId).status, 'reviewing');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /已通过/);
});

test('rejecting asks for a thread comment and applies it', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'reject', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /请回复本条消息/);

  assert.equal(await h.requests.handleMessage(replyMessage('不符合需求', 'om_card')), true);
  await h.requests.whenIdle();

  const review = h.bridgeCalls.find((call) => call.op === 'review');
  assert.equal(review.decision, 'rejected');
  assert.equal(review.comment, '不符合需求');
  assert.equal(h.store.readArtifact(run.runId, 'analysis').cases[0].review_status, 'REJECTED');
});

test('an expired comment prompt refuses the reply but still consumes it', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);
  h.requests.enqueue(cardEvent(run, 'changes_requested', { caseId: 'case-1' }));
  await h.requests.whenIdle();

  h.advance(5 * 60 * 1000 + 1);
  assert.equal(await h.requests.handleMessage(replyMessage('补充步骤', 'om_card')), true);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /超时/);
  assert.equal(h.bridgeCalls.some((call) => call.op === 'review'), false);
});

test('a result reply is parsed, recorded and stored', async (t) => {
  const h = makeHarness(t);
  const analysis = structuredClone(ANALYSIS);
  analysis.cases[0].review_status = 'APPROVED';
  analysis.cases[0].approved = true;
  analysis.provenance = { output_digest: 'a'.repeat(64) };
  const run = draftedRun(h, { analysis });

  assert.equal(h.requests.enqueue(cardEvent(run, 'result', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /结果登记/);

  const reply = replyMessage('1 PASS 商店正常打开\n证据：om_evidence1', 'om_card');
  assert.equal(await h.requests.handleMessage(reply), true);
  await h.requests.whenIdle();

  const record = h.bridgeCalls.find((call) => call.op === 'record');
  assert.equal(record.payload.decision, 'PASS');
  assert.equal(record.payload.case_id, 'case-1');
  assert.deepEqual(record.payload.evidence_ids, ['om_evidence1']);
  assert.equal(h.store.readArtifact(run.runId, 'analysis').result_history.length, 1);
  assert.equal(h.store.get(run.runId).status, 'result_recorded');
});

test('PASS/FAIL on a case that is not approved is refused before the CLI', async (t) => {
  const h = makeHarness(t);
  const analysis = structuredClone(ANALYSIS);
  analysis.provenance = { output_digest: 'a'.repeat(64) };
  const run = draftedRun(h, { analysis });
  h.requests.enqueue(cardEvent(run, 'result', { caseId: 'case-1' }));
  await h.requests.whenIdle();

  assert.equal(await h.requests.handleMessage(replyMessage('1 PASS 正常\n证据：om_e1', 'om_card')), true);
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.some((call) => call.op === 'record'), false);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /APPROVED/);
});

test('a later review is still allowed after a result was recorded', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);
  h.store.update(run.runId, (record) => {
    record.status = 'result_recorded';
  });
  const current = h.store.get(run.runId);

  assert.equal(h.requests.enqueue(cardEvent(current, 'approve', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();

  assert.equal(h.bridgeCalls.some((call) => call.op === 'review'), true);
  assert.equal(h.store.get(run.runId).status, 'result_recorded');
});

test('the gap action stores a report and shows its blocking reasons', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'gaps')), true);
  await h.requests.whenIdle();

  const gap = h.store.readArtifact(run.runId, 'gap-report');
  assert.deepEqual(gap.blocked_reason, ['unreviewed_cases']);
  assert.equal(h.store.get(run.runId).gaps.status, 'BLOCKED');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /未审核用例/);
});

test('the handoff action stores a blocked envelope with unresolved bindings', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'handoff')), true);
  await h.requests.whenIdle();

  const handoff = h.store.readArtifact(run.runId, 'handoff');
  assert.equal(handoff.status, 'BLOCKED');
  assert.deepEqual(handoff.unresolved_bindings, ['build_id']);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /build_id/);
});

test('the export action writes five files, sends them and reports the count', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'export')), true);
  await h.requests.whenIdle();

  const exportDir = join(h.dir, 'state', 'm1', run.runId, 'export');
  for (const name of ['report.md', 'cases.csv', 'coverage.json', 'gap.json', 'handoff.json']) {
    assert.equal(existsSync(join(exportDir, name)), true, name);
  }
  assert.equal(ops(h.larkCalls, 'sendFile').length, 5);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /已导出 5 个文件/);
  assert.equal(h.store.get(run.runId).exports.files.length, 5);
});

test('only reviewers or the initiator can run gap/handoff/export', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);
  const event = cardEvent(run, 'gaps');
  event.operator_id = 'ou_stranger';

  assert.equal(h.requests.enqueue(event), true);
  await h.requests.whenIdle();

  assert.equal(h.bridgeCalls.some((call) => call.op === 'gaps'), false);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /审核/);
});

test('the summary action repaints the analysis card from the ledger', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  assert.equal(h.requests.enqueue(cardEvent(run, 'summary')), true);
  await h.requests.whenIdle();

  const text = JSON.stringify(lastCard(h.larkCalls));
  assert.match(text, /草稿完成/);
  assert.match(text, /用例 1/);
  assert.equal(text.includes('"action":"gaps"'), true);
});

function fakeDocClient(overrides = {}) {
  const calls = { create: [], update: [], ledger: [] };
  const client = {
    async createDoc({ title, content }) {
      calls.create.push({ title, content });
      return { status: 'ready', token: 'docx_1', url: 'https://x.feishu.cn/docx/docx_1', title };
    },
    async updateDoc({ token, content }) {
      calls.update.push({ token, content });
      return { status: 'ready' };
    },
    async upsertLedger({ projectId, projectName, entry }) {
      calls.ledger.push({ projectId, projectName, entry });
      return { token: 'docx_ledger', url: 'https://x.feishu.cn/docx/ledger', status: 'ready' };
    },
    ...overrides,
  };
  return { client, calls };
}

test('an analysis creates its retained document and links it on the card', async (t) => {
  const doc = fakeDocClient();
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } }, docClient: doc.client });
  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(doc.calls.create.length, 1);
  assert.match(doc.calls.create[0].title, /M1 需求分析｜需求\.docx｜/);
  assert.equal(run.doc.status, 'ready');
  assert.equal(run.doc.url, 'https://x.feishu.cn/docx/docx_1');
  assert.equal(run.ledger.token, 'docx_ledger');
  assert.equal(doc.calls.ledger.length, 1);

  const card = JSON.stringify(lastCard(h.larkCalls));
  assert.equal(card.includes('"type":"open_url"'), true);
  assert.equal(card.includes('https://x.feishu.cn/docx/docx_1'), true);
});

test('a review updates the retained document and the ledger entry', async (t) => {
  const doc = fakeDocClient();
  const h = makeHarness(t, { docClient: doc.client });
  const run = draftedRun(h);
  h.store.update(run.runId, (record) => {
    record.doc = { status: 'ready', token: 'docx_1', url: 'https://x.feishu.cn/docx/docx_1', title: 'T' };
  });
  const current = h.store.get(run.runId);

  assert.equal(h.requests.enqueue(cardEvent(current, 'approve', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();

  assert.equal(doc.calls.update.length, 1);
  assert.equal(doc.calls.update[0].token, 'docx_1');
  assert.equal(doc.calls.ledger.length, 1);
  assert.equal(doc.calls.ledger[0].entry.approved, 1);
});

test('a document failure never blocks the analysis', async (t) => {
  const doc = fakeDocClient({
    async createDoc() {
      throw new Error('doc api down');
    },
  });
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } }, docClient: doc.client });
  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  assert.equal(run.doc.status, 'unknown');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /草稿完成/);
});

function approvedAnalysis(count = 1) {
  const analysis = structuredClone(ANALYSIS);
  analysis.cases = Array.from({ length: count }, (_, index) => ({
    ...structuredClone(ANALYSIS.cases[0]),
    case_id: `case-${index + 1}`,
    title: `用例${index + 1}`,
    review_status: 'APPROVED',
    approved: true,
  }));
  analysis.provenance = { output_digest: 'a'.repeat(64) };
  return analysis;
}

function fakeTapd({ existing, onCreate } = {}) {
  const calls = { find: [], create: [] };
  const client = {
    async findCases({ workspaceId, name, tokenFile }) {
      calls.find.push({ workspaceId, name, tokenFile });
      return typeof existing === 'function' ? existing({ name }) : (existing ?? []);
    },
    async createCase(payload, { tokenFile }) {
      calls.create.push({ payload, tokenFile });
      if (onCreate) return onCreate(calls.create.length, payload);
      return { caseId: `tc_${calls.create.length}` };
    },
  };
  return { client, calls };
}

test('the TAPD action shows a confirmation card with the planned counts', async (t) => {
  const tapd = fakeTapd();
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(2), projectId: 'weapon' });

  assert.equal(h.requests.enqueue(cardEvent(run, 'tapd_cases')), true);
  await h.requests.whenIdle();

  const text = JSON.stringify(lastCard(h.larkCalls));
  assert.match(text, /待创建 2/);
  assert.equal(text.includes('"action":"tapd_cases_commit"'), true);
  assert.equal(tapd.calls.create.length, 0);
});

test('confirming creates every approved case and records its TAPD id', async (t) => {
  const tapd = fakeTapd();
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(1), projectId: 'weapon' });

  assert.equal(h.requests.enqueue(cardEvent(run, 'tapd_cases_commit')), true);
  await h.requests.whenIdle();

  assert.equal(tapd.calls.create.length, 1);
  assert.match(tapd.calls.create[0].payload.name, /^\[武器店\] 用例1（case-1）$/);
  assert.match(tapd.calls.create[0].payload.steps, /\[M1:analysis-1:case-1\]/);
  assert.equal(tapd.calls.create[0].tokenFile, 'C:/secrets/tapd.token');

  const saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'done');
  assert.equal(saved.tapdCases['case-1'].tapdId, 'tc_1');
  assert.equal(saved.tapdBatch.attempted, 1);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /成功 1/);
});

test('an existing name plus marker is reused instead of created again', async (t) => {
  const tapd = fakeTapd({
    existing: ({ name }) => [{ id: '1159180547001008888', name, steps: '[M1:analysis-1:case-1]' }],
  });
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(1), projectId: 'weapon' });

  h.requests.enqueue(cardEvent(run, 'tapd_cases_commit'));
  await h.requests.whenIdle();

  assert.equal(tapd.calls.create.length, 0);
  const saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'done');
  assert.equal(saved.tapdCases['case-1'].reused, true);
  assert.equal(saved.tapdCases['case-1'].tapdId, '1159180547001008888');
});

test('an explicit rejection fails one case but the batch continues', async (t) => {
  const tapd = fakeTapd({
    onCreate: (index) => {
      if (index === 1) {
        const error = new Error('rejected');
        error.code = 'TAPD_REJECTED';
        throw error;
      }
      return { caseId: 'tc_ok' };
    },
  });
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(2), projectId: 'weapon' });

  h.requests.enqueue(cardEvent(run, 'tapd_cases_commit'));
  await h.requests.whenIdle();

  const saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'failed');
  assert.equal(saved.tapdCases['case-1'].error, 'TAPD_REJECTED');
  assert.equal(saved.tapdCases['case-2'].status, 'done');
  assert.equal(saved.tapdBatch.stopped, false);
  assert.equal(tapd.calls.create.length, 2);
});

test('an unknown result stops the batch and check reconciles it later', async (t) => {
  const onUnknown = fakeTapd({
    onCreate: () => {
      const error = new Error('unknown');
      error.code = 'TAPD_UNKNOWN';
      throw error;
    },
  });
  const h = makeHarness(t, { withTapd: true, tapdCases: onUnknown.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(2), projectId: 'weapon' });

  h.requests.enqueue(cardEvent(run, 'tapd_cases_commit'));
  await h.requests.whenIdle();

  assert.equal(onUnknown.calls.create.length, 1, 'the second case is never attempted');
  let saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'unknown');
  assert.equal(saved.tapdBatch.stopped, true);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /未确认 1/);

  const reconcile = fakeTapd({
    existing: ({ name }) => [{ id: 'tc_found', name, steps: '[M1:analysis-1:case-1]' }],
  });
  const h2 = makeHarness(t, { withTapd: true, tapdCases: reconcile.client });
  const run2 = draftedRun(h2, { analysis: approvedAnalysis(1), projectId: 'weapon' });
  h2.store.update(run2.runId, (record) => {
    record.tapdCases = { 'case-1': { status: 'unknown', error: 'TAPD_UNKNOWN' } };
  });
  const current = h2.store.get(run2.runId);

  h2.requests.enqueue(cardEvent(current, 'tapd_cases_check'));
  await h2.requests.whenIdle();

  saved = h2.store.get(run2.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'done');
  assert.equal(saved.tapdCases['case-1'].tapdId, 'tc_found');
  assert.equal(saved.tapdCases['case-1'].reconciled, true);
});

test('a non-reviewer cannot create TAPD cases', async (t) => {
  const tapd = fakeTapd();
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(1), projectId: 'weapon' });
  const event = cardEvent(run, 'tapd_cases_commit');
  event.operator_id = 'ou_stranger';

  assert.equal(h.requests.enqueue(event), true);
  await h.requests.whenIdle();

  assert.equal(tapd.calls.create.length, 0);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /审核/);
});

test('openWindow lets the next file start an analysis without a command', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });

  const opened = h.requests.openWindow('ou_sender');
  assert.deepEqual(opened, { ok: true, mode: 'analyze' });

  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.kind, 'analyze');
  assert.equal(run.status, 'drafted');
  assert.deepEqual(h.bridgeCalls.map((call) => call.op), ['analyze']);
});

const LINK = 'https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w';
const LINK_M1 = { model: { allow: true }, documentHosts: ['hellowd.feishu.cn'] };

test('an addressed link from an allowed sender runs the M1 analysis', async (t) => {
  const h = makeHarness(t, { m1Overrides: LINK_M1 });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `蔡龙 看下 ${LINK}`)), true);
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  assert.equal(run.source.key, 'docx_1:7');
  assert.equal(run.file.fileName, '转生需求');
  const analyze = h.bridgeCalls.find((call) => call.op === 'analyze');
  assert.equal(analyze.input, join(h.dir, 'state', 'm1', run.runId, 'source', 'document.md'));
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /草稿完成/);
});

test('a planner on the auto list triggers without being addressed', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { ...LINK_M1, auto: { enabled: true, senders: ['南柯'] } },
    larkOverrides: { async getSenderName() { return '南柯'; } },
  });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `需求文档 ${LINK}`, 'ou_planner')), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list()[0].status, 'drafted');
});

test('an art/UI document from an auto planner is skipped before a run starts', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { ...LINK_M1, auto: { enabled: true, senders: ['南柯'] } },
    larkOverrides: {
      async getSenderName() { return '南柯'; },
      async getDocumentMeta() { return { title: '原始人V2美术需求清单' }; },
    },
  });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `美术需求 ${LINK}`, 'ou_planner')), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list().length, 0);
  assert.equal(h.bridgeCalls.some((call) => call.op === 'analyze'), false);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /美术|跳过/);
});

test('an explicit analysis request still analyzes an art/UI document', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: { async getDocumentMeta() { return { title: 'UI 设计稿' }; } },
  });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `蔡龙 帮我分析这份文档 ${LINK}`)), true);
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  assert.equal(run.file.fileName, 'UI 设计稿');
});

test('an auto-listed planner can also upload a file without a command', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { ...LINK_M1, auto: { enabled: true, senders: ['南柯'] } },
    larkOverrides: { async getSenderName() { return '南柯'; } },
  });

  assert.equal(await h.requests.handleMessage(fileMessage('om_1', '需求.docx', { sender: 'ou_planner' })), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list()[0].status, 'drafted');
});

test('an art/UI file from an auto planner is skipped without a run', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { ...LINK_M1, auto: { enabled: true, senders: ['南柯'] } },
    larkOverrides: { async getSenderName() { return '南柯'; } },
  });

  assert.equal(await h.requests.handleMessage(fileMessage('om_1', '美术需求.docx', { sender: 'ou_planner' })), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list().length, 0);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /美术|跳过/);
});

test('an addressed link from a stranger is refused before fetching', async (t) => {
  const h = makeHarness(t, { m1Overrides: LINK_M1 });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `蔡龙 看下 ${LINK}`, 'ou_stranger')), true);

  assert.equal(h.store.list().length, 0);
  assert.equal(h.larkCalls.some((call) => call.op === 'fetch'), false);
  assert.match(ops(h.larkCalls, 'reply')[0].text, /权限/);
});

test('multiple links are refused instead of picking one', async (t) => {
  const h = makeHarness(t, { m1Overrides: LINK_M1 });
  const text = `蔡龙 ${LINK} ${LINK.replace('OCgddiDEfo9jojxG5v1cMsh5n1w', 'AAAAdiDEfo9jojxG5v1cMsh5n1w')}`;

  assert.equal(await h.requests.handleMessage(textMessage('om_1', text)), true);

  assert.equal(h.store.list().length, 0);
  assert.equal(h.larkCalls.some((call) => call.op === 'fetch'), false);
  assert.match(ops(h.larkCalls, 'reply')[0].text, /一次只处理一个/);
});

test('the same revision is reused but a new revision reruns', async (t) => {
  let revision = 7;
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: {
      async fetchDocument() {
        return { documentId: 'docx_1', revisionId: revision, content: '# 需求\n\n正文' };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 1);

  await h.requests.handleMessage(textMessage('om_2', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 1);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /已分析过/);

  revision = 8;
  await h.requests.handleMessage(textMessage('om_3', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 2);
  assert.equal(h.store.list().length, 2);
});

test('a document window accepts a link without another command', async (t) => {
  const h = makeHarness(t, { m1Overrides: LINK_M1 });
  assert.deepEqual(h.requests.openWindow('ou_stranger'), { ok: false, reason: 'forbidden' });
  h.requests.openWindow('ou_sender');

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `看下 ${LINK}`, 'ou_sender')), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list()[0].status, 'drafted');
});

test('a fetch failure is reported with a fixed code and creates no run', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: {
      async fetchDocument() {
        throw new Error('token=secret');
      },
    },
  });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`)), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list().length, 0);
  assert.equal(ops(h.larkCalls, 'reply').at(-1).text, 'M1_DOC_FETCH_FAILED');
  assert.equal(ops(h.larkCalls, 'reply').at(-1).text.includes('secret'), false);
});

test('the same file content is analyzed once', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });

  h.requests.openWindow('ou_sender');
  await h.requests.handleMessage(fileMessage('om_1', '需求.docx'));
  await h.requests.whenIdle();

  h.requests.openWindow('ou_sender');
  await h.requests.handleMessage(fileMessage('om_2', '需求副本.docx'));
  await h.requests.whenIdle();

  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 1);
  const runs = h.store.list();
  assert.equal(runs.length, 2);
  assert.equal(runs.find((run) => run.messageId === 'om_2').status, 'duplicate');
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /已分析过/);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /重复文档/);
});

test('link analysis enriches images, boards, sheets, related docs and unread links', async (t) => {
  const main = '# 需求\n\n正文\n\n关联：https://hellowd.feishu.cn/docx/AAAAdiDEfo9jojxG5v1cMsh5n1w\n外部：https://example.com/page';
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: {
      async fetchDocument({ doc, format = 'markdown' }) {
        if (format === 'xml') {
          return {
            documentId: 'docx_1',
            revisionId: 7,
            content: '<img name="i.png" alt="商店界面描述"/><whiteboard token="board_1"/><sheet token="sht_1" sheet-id="sheet_a"/>',
          };
        }
        if (doc.includes('AAAAdiDEfo9jojxG5v1cMsh5n1w')) {
          return { documentId: 'docx_2', revisionId: 2, content: '# 关联\n\n关联正文' };
        }
        return { documentId: 'docx_1', revisionId: 7, content: main };
      },
      async exportWhiteboardRaw() {
        return [{ text: '开始' }];
      },
      async readSheet() {
        return [[{ value: '名称' }, { value: '目标' }], [{ value: '金币' }, { value: '6000' }]];
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  const dir = join(h.dir, 'state', 'm1', run.runId, 'source');
  const doc = readFileSync(join(dir, 'document.md'), 'utf8');
  assert.match(doc, /补充资料/);
  assert.match(doc, /商店界面描述/);
  assert.match(doc, /画板 board_1/);
  assert.match(doc, /开始/);
  assert.match(doc, /内嵌表格 sheet_a/);
  assert.match(doc, /金币/);
  assert.match(doc, /关联正文/);
  assert.match(doc, /外部链接：https:\/\/example\.com\/page/);
  assert.equal(existsSync(join(dir, 'raw.md')), true);
  assert.equal(existsSync(join(dir, 'structure.xml')), true);
  assert.equal(run.enrichment.images, 1);
  assert.equal(run.enrichment.whiteboards, 1);
  assert.equal(run.enrichment.sheets, 1);
  assert.equal(run.enrichment.linkedDocs, 1);
  assert.ok(run.enrichment.unread >= 1);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /抓取：表格/);
});

test('link attachments are downloaded and extracted into the supplement', async (t) => {
  const xml = [
    '<source name="配置.xlsx" mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" size="10" token="file_x"/>',
    '<source name="说明.pdf" mime="application/pdf" size="10" token="file_p"/>',
    '<source name="详细.docx" mime="application/vnd.openxmlformats-officedocument.wordprocessingml.document" size="10" token="file_d"/>',
  ].join('');
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: {
      async fetchDocument({ format = 'markdown' }) {
        if (format === 'xml') return { documentId: 'docx_1', revisionId: 7, content: xml };
        return { documentId: 'docx_1', revisionId: 7, content: '# 需求\n\n正文' };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  const doc = readFileSync(join(h.dir, 'state', 'm1', run.runId, 'source', 'document.md'), 'utf8');
  assert.match(doc, /附件：配置\.xlsx/);
  assert.match(doc, /金币/);
  assert.match(doc, /PDF 正文/);
  assert.match(doc, /附件正文/);
  const assetCalls = h.bridgeCalls.filter((call) => call.op === 'asset');
  assert.equal(assetCalls.length, 2);
  assert.equal(assetCalls[0].script.endsWith(join('scripts', 'm1-asset-extract.py')), true);
});

test('an attachment download failure is listed as unread, not fatal', async (t) => {
  const xml = '<source name="配置.xlsx" mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" size="10" token="file_x"/>';
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: {
      async fetchDocument({ format = 'markdown' }) {
        if (format === 'xml') return { documentId: 'docx_1', revisionId: 7, content: xml };
        return { documentId: 'docx_1', revisionId: 7, content: '# 需求\n\n正文' };
      },
      async downloadDriveFile() {
        throw new Error('no scope');
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  const doc = readFileSync(join(h.dir, 'state', 'm1', run.runId, 'source', 'document.md'), 'utf8');
  assert.match(doc, /附件 配置\.xlsx：下载失败/);
});

test('videos are downloaded, framed and described into the supplement', async (t) => {
  const xml = '<figure><source name="演示.mp4" mime="video/mp4" size="10" token="file_v"/></figure>';
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    videoFrames: async ({ input, outputDir }) => {
      return { ok: true, frames: [join(outputDir, 'frame-1.png')] };
    },
    larkOverrides: {
      async fetchDocument({ format = 'markdown' }) {
        if (format === 'xml') return { documentId: 'docx_1', revisionId: 7, content: xml };
        return { documentId: 'docx_1', revisionId: 7, content: '# 需求\n\n正文' };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  const doc = readFileSync(join(h.dir, 'state', 'm1', run.runId, 'source', 'document.md'), 'utf8');
  assert.match(doc, /视频：演示\.mp4/);
  assert.match(doc, /视频演示升级/);
  assert.match(doc, /点击升级/);
  assert.equal(h.bridgeCalls.some((call) => call.op === 'describeMedia'), true);
  assert.equal(h.larkCalls.some((call) => call.op === 'downloadDrive' && call.token === 'file_v'), true);
});

test('a frame extraction failure leaves the video in the unread list', async (t) => {
  const xml = '<figure><source name="演示.mp4" mime="video/mp4" size="10" token="file_v"/></figure>';
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    videoFrames: async () => ({ ok: false, code: 'M1_VIDEO_FRAME_FAILED' }),
    larkOverrides: {
      async fetchDocument({ format = 'markdown' }) {
        if (format === 'xml') return { documentId: 'docx_1', revisionId: 7, content: xml };
        return { documentId: 'docx_1', revisionId: 7, content: '# 需求\n\n正文' };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  const doc = readFileSync(join(h.dir, 'state', 'm1', run.runId, 'source', 'document.md'), 'utf8');
  assert.match(doc, /视频 演示\.mp4：抽帧失败/);
  assert.equal(h.bridgeCalls.some((call) => call.op === 'describeMedia'), false);
});

const SHEET_LINK = 'https://hellowd.feishu.cn/sheets/PKLnsHeRShnUlNtgEGwcyw2Mn6d';

test('a spreadsheet link is read into markdown tables and analyzed', async (t) => {
  const h = makeHarness(t, { m1Overrides: LINK_M1 });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `蔡龙 看下 ${SHEET_LINK}`)), true);
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  assert.equal(run.source.key, 'sheets:PKLnsHeRShnUlNtgEGwcyw2Mn6d:173');
  const analyze = h.bridgeCalls.find((call) => call.op === 'analyze');
  const doc = readFileSync(analyze.input, 'utf8');
  assert.match(doc, /伐木狗策划工作分配/);
  assert.match(doc, /## Sheet1/);
  assert.match(doc, /金币/);
});

test('an art/UI spreadsheet from an auto planner is skipped without a run', async (t) => {
  const h = makeHarness(t, {
    m1Overrides: { ...LINK_M1, auto: { enabled: true, senders: ['南柯'] } },
    larkOverrides: {
      async getSenderName() { return '南柯'; },
      async getWorkbookInfo() {
        return { title: '美术资源排期', revision: 1, sheets: [{ sheetId: 's1', sheetName: 'S', hidden: false }] };
      },
    },
  });

  assert.equal(await h.requests.handleMessage(textMessage('om_1', `美术资源 ${SHEET_LINK}`, 'ou_planner')), true);
  await h.requests.whenIdle();

  assert.equal(h.store.list().length, 0);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /美术|跳过/);
});

test('the same spreadsheet revision is reused and a new revision reruns', async (t) => {
  let revision = 173;
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    larkOverrides: {
      async getWorkbookInfo() {
        return { title: 'T', revision, sheets: [{ sheetId: 'ea3469', sheetName: 'S', hidden: false }] };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${SHEET_LINK}`));
  await h.requests.whenIdle();
  await h.requests.handleMessage(textMessage('om_2', `蔡龙 ${SHEET_LINK}`));
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 1);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /已分析过/);

  revision = 174;
  await h.requests.handleMessage(textMessage('om_3', `蔡龙 ${SHEET_LINK}`));
  await h.requests.whenIdle();
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 2);
});

test('a schedule sheet is used as an index of requirement documents', async (t) => {
  let sequence = 0;
  const h = makeHarness(t, {
    m1Overrides: LINK_M1,
    analyzeAnalysis: () => ({ ...structuredClone(ANALYSIS), analysis_id: `analysis-idx-${++sequence}` }),
    larkOverrides: {
      async getWorkbookInfo() {
        return {
          title: '伐木狗策划工作分配',
          revision: 173,
          sheets: [{ sheetId: 'ea3469', sheetName: 'Sheet1', hidden: false }],
        };
      },
      async readSheetCells() {
        return [
          [{ value: '模块' }, { value: '完成状态' }],
          [{ value: '系统' }, {
            value: '武器系统',
            rich_text: [{ type: 'mention', mention_type: 22, mention_token: 'DOCWEAPON0001', text: '武器系统' }],
          }],
          [{ value: '系统' }, {
            value: '转生',
            rich_text: [{ type: 'mention', mention_type: 22, mention_token: 'DOCREBIRTH0001', text: '转生' }],
          }],
        ];
      },
      async fetchDocument({ doc, format = 'markdown' }) {
        if (format === 'xml') return { documentId: doc, revisionId: 1, content: '' };
        return { documentId: doc, revisionId: 1, content: '# 需求\n\n正文' };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${SHEET_LINK}`));
  await h.requests.whenIdle();

  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 2);
  assert.equal(h.store.list().length, 2);
  assert.match(ops(h.larkCalls, 'reply')[0].text, /识别到 2 个需求文档/);
  assert.equal(h.store.list().every((run) => run.status === 'drafted'), true);
});

test('an old run backfills the real document title before showing the case source', async (t) => {
  const h = makeHarness(t);
  const analysis = {
    ...ANALYSIS,
    cases: [{
      ...ANALYSIS.cases[0],
      source_anchors: [{ section_id: 'section-1', locator: 'line:3' }],
    }],
  };
  const run = draftedRun(h, { analysis });
  h.store.update(run.runId, (record) => {
    record.source = { kind: 'link', key: 'DOCX1:1', docToken: 'DOCX1', host: 'hellowd.feishu.cn' };
    record.file = { fileName: '**1. 版本控制**', bytes: 1 };
  });
  const current = h.store.get(run.runId);

  h.requests.enqueue(cardEvent(current, 'detail', { caseId: 'case-1' }));
  await h.requests.whenIdle();

  const text = JSON.stringify(lastCard(h.larkCalls));
  assert.match(text, /转生需求文档3行/);
  assert.equal(text.includes('版本控制'), false);
  assert.equal(h.store.get(run.runId).source.title, '转生需求');
});

test('opening the result prompt replaces a pending review comment prompt', async (t) => {
  const analysis = structuredClone(ANALYSIS);
  analysis.provenance = { output_digest: 'a'.repeat(64) };
  const h = makeHarness(t);
  const run = draftedRun(h, { analysis });

  assert.equal(h.requests.enqueue(cardEvent(run, 'changes_requested', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();
  assert.equal(h.requests.enqueue(cardEvent(run, 'result', { caseId: 'case-1' })), true);
  await h.requests.whenIdle();

  assert.equal(await h.requests.handleMessage(replyMessage('BLOCKED 环境未就绪', run.cardMessageId)), true);
  await h.requests.whenIdle();

  assert.equal(h.bridgeCalls.some((call) => call.op === 'record'), true);
  assert.equal(h.bridgeCalls.some((call) => call.op === 'review'), false);
});

test('confirming TAPD cases again never recreates finished cases', async (t) => {
  const tapd = fakeTapd();
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(2), projectId: 'weapon' });

  h.requests.enqueue(cardEvent(run, 'tapd_cases_commit'));
  await h.requests.whenIdle();
  assert.equal(tapd.calls.create.length, 2);

  const current = h.store.get(run.runId);
  h.requests.enqueue(cardEvent(current, 'tapd_cases_commit'));
  await h.requests.whenIdle();

  assert.equal(tapd.calls.create.length, 2);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /M1_TAPD_NOTHING_TO_CREATE/);
  const saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].tapdId, 'tc_1');
  assert.equal(saved.tapdCases['case-2'].tapdId, 'tc_2');
});

test('a TAPD re-submit is refused while any case is unknown', async (t) => {
  const tapd = fakeTapd({
    onCreate: (index, payload) => {
      if (payload.name.includes('case-2')) {
        const error = new Error('unknown');
        error.code = 'TAPD_UNKNOWN';
        throw error;
      }
      return { caseId: 'tc_1' };
    },
  });
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(2), projectId: 'weapon' });

  h.requests.enqueue(cardEvent(run, 'tapd_cases_commit'));
  await h.requests.whenIdle();
  const attempted = tapd.calls.create.length;
  assert.equal(attempted, 2);
  let saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'done');
  assert.equal(saved.tapdCases['case-2'].status, 'unknown');

  h.requests.enqueue(cardEvent(saved, 'tapd_cases_commit'));
  await h.requests.whenIdle();

  assert.equal(tapd.calls.create.length, attempted);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /TAPD_UNKNOWN_PENDING/);
  saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].tapdId, 'tc_1');
});

test('a crash during TAPD creation parks sending cases as unknown on flush', async (t) => {
  const tapd = fakeTapd();
  const h = makeHarness(t, { withTapd: true, tapdCases: tapd.client });
  const run = draftedRun(h, { analysis: approvedAnalysis(1), projectId: 'weapon' });
  h.store.update(run.runId, (record) => {
    record.tapdCases = { 'case-1': { status: 'sending' } };
  });

  await h.requests.flush();

  const saved = h.store.get(run.runId);
  assert.equal(saved.tapdCases['case-1'].status, 'unknown');
  assert.equal(saved.tapdCases['case-1'].error, 'M1_INTERRUPTED');
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /未确认 1/);
});

test('an export aborts instead of claiming PASS when the gap report fails', async (t) => {
  const h = makeHarness(t, {
    bridgeOverrides: {
      async reportGaps() {
        return { ok: false, code: 'M1_TIMEOUT' };
      },
    },
  });
  const run = draftedRun(h);

  h.requests.enqueue(cardEvent(run, 'export'));
  await h.requests.whenIdle();

  assert.equal(ops(h.larkCalls, 'sendFile').length, 0);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /M1_GAP_UNAVAILABLE/);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /生成失败/);
});

test('an unknown document is recovered by title at the next milestone', async (t) => {
  const doc = fakeDocClient({
    async findDoc(title) {
      return { token: 'docx_found', url: 'https://x.feishu.cn/docx/found', title };
    },
  });
  const h = makeHarness(t, { docClient: doc.client });
  const run = draftedRun(h);
  h.store.update(run.runId, (record) => {
    record.doc = { status: 'unknown', title: 'M1 需求分析｜需求.docx｜2026-11-13 10:42' };
  });
  const current = h.store.get(run.runId);

  h.requests.enqueue(cardEvent(current, 'approve', { caseId: 'case-1' }));
  await h.requests.whenIdle();

  const saved = h.store.get(run.runId);
  assert.equal(saved.doc.status, 'ready');
  assert.equal(saved.doc.token, 'docx_found');
  assert.equal(saved.doc.recovered, true);
  assert.equal(doc.calls.update[0].token, 'docx_found');
  assert.equal(doc.calls.create.length, 0, 'no second document is created');
});

test('an approved case is terminal and is not reviewed twice', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h, { analysis: approvedAnalysis(1) });

  h.requests.enqueue(cardEvent(run, 'approve', { caseId: 'case-1' }));
  await h.requests.whenIdle();

  assert.equal(h.bridgeCalls.some((call) => call.op === 'review'), false);
  assert.match(JSON.stringify(lastCard(h.larkCalls)), /M1_CASE_TERMINAL/);
});

test('TAPD callbacks are refused when TAPD is disabled', async (t) => {
  const h = makeHarness(t);
  const run = draftedRun(h);

  h.requests.enqueue(cardEvent(run, 'tapd_cases_commit'));
  await h.requests.whenIdle();

  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /M1_TAPD_NOT_CONFIGURED/);
});

test('a document file addressed to the bot is analyzed without a command', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });
  const message = fileMessage('om_1', '需求.docx');
  message.mentions = [{ name: '蔡龙', key: '@_user_1' }];

  assert.equal(await h.requests.handleMessage(message), true);
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'drafted');
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 1);
});

test('an addressed document file from a stranger is refused', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });
  const message = fileMessage('om_1', '需求.docx', { sender: 'ou_stranger' });
  message.mentions = [{ name: '蔡龙', key: '@_user_1' }];

  assert.equal(await h.requests.handleMessage(message), true);

  assert.equal(h.store.list().length, 0);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /权限/);
});

test('without model access a video is listed as unread and never described', async (t) => {
  const xml = '<figure><source name="演示.mp4" mime="video/mp4" size="10" token="file_v"/></figure>';
  const h = makeHarness(t, {
    m1Overrides: { documentHosts: ['hellowd.feishu.cn'] },
    larkOverrides: {
      async fetchDocument({ format = 'markdown' }) {
        if (format === 'xml') return { documentId: 'docx_1', revisionId: 7, content: xml };
        return { documentId: 'docx_1', revisionId: 7, content: '# 需求\n\n正文' };
      },
    },
  });

  await h.requests.handleMessage(textMessage('om_1', `蔡龙 ${LINK}`));
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.status, 'extracted');
  const doc = readFileSync(join(h.dir, 'state', 'm1', run.runId, 'source', 'document.md'), 'utf8');
  assert.match(doc, /未授权模型分析/);
  assert.equal(h.bridgeCalls.some((call) => call.op === 'describeMedia'), false);
  assert.equal(h.larkCalls.some((call) => call.op === 'downloadDrive'), false);
});

test('an extraction-only run does not block a later M1 analysis of the same file', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });

  await h.requests.handleMessage(textMessage('om_1', 'M1提取'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();
  assert.equal(h.store.list()[0].status, 'extracted');

  await h.requests.handleMessage(textMessage('om_3', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_4', '需求.docx'));
  await h.requests.whenIdle();

  const runs = h.store.list();
  const analyzed = runs.find((run) => run.messageId === 'om_4');
  assert.equal(analyzed.status, 'drafted');
  assert.equal(h.bridgeCalls.filter((call) => call.op === 'analyze').length, 1);
});

test('the same analysis id is reused instead of failing the run', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });
  const existing = draftedRun(h);

  await h.requests.handleMessage(textMessage('om_1', 'M1分析'));
  await h.requests.handleMessage(fileMessage('om_2', '需求.docx'));
  await h.requests.whenIdle();

  const duplicate = h.store.list().find((run) => run.messageId === 'om_2');
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.duplicateOf, existing.runId);
  assert.match(ops(h.larkCalls, 'reply').at(-1).text, /已分析过/);
});

test('M1 uses the message chat for its run and its cards', async (t) => {
  const h = makeHarness(t, { m1Overrides: { model: { allow: true } } });
  const command = textMessage('om_1', 'M1分析');
  command.chat_id = 'oc_evt';
  await h.requests.handleMessage(command);
  const file = fileMessage('om_2', '需求.docx');
  file.chat_id = 'oc_evt';
  await h.requests.handleMessage(file);
  await h.requests.whenIdle();

  const [run] = h.store.list();
  assert.equal(run.chatId, 'oc_evt');
  const cardCall = h.larkCalls.find((call) => call.op === 'sendCard');
  assert.equal(cardCall.chatId, 'oc_evt');
});
