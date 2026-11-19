import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CARD_MAX_BYTES, buildAnalysisCard, buildCaseDetailCard, buildCaseListCard,
  buildCommentPromptCard, buildExtractCard, buildGapCard, buildHandoffCard, buildResultPromptCard,
  buildTapdCasesCard, buildTapdConfirmCard,
} from '../src/m1-cards.js';

const SUMMARY = {
  sha256: 'aeffd16bc6d6aa724cec61c7f48f46ca36a6bd43f129e2a90385c4243e5ad369',
  extractorVersion: 'm1-documents-v1',
  sections: 1,
  blocks: 4,
  sourceId: 'source-c6cea9f3ed755d9e2dfe',
  modelAccess: false,
};

test('the extracting card says the document stays local', () => {
  const card = buildExtractCard({
    status: 'extracting',
    file: { fileName: '需求说明.docx', bytes: 2048 },
    runId: 'run-1',
  });
  const text = JSON.stringify(card);

  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.match(text, /M1 文档抽取/);
  assert.match(text, /抽取中/);
  assert.match(text, /需求说明\.docx/);
  assert.match(text, /不调用模型/);
  assert.equal(text.includes('"button"'), false);
});

test('the extracted card reports sections, blocks, hash and source id', () => {
  const card = buildExtractCard({
    status: 'extracted',
    file: { fileName: '需求说明.docx', bytes: 2048 },
    summary: SUMMARY,
    runId: 'run-1',
  });
  const text = JSON.stringify(card);

  assert.match(text, /抽取完成/);
  assert.match(text, /章节：1/);
  assert.match(text, /文本块：4/);
  assert.match(text, /aeffd16bc6d6/);
  assert.match(text, /source-c6cea9f3ed755d9e2dfe/);
  assert.match(text, /m1-documents-v1/);
  assert.match(text, /模型访问：否/);
});

test('the failed card carries only the fixed error code', () => {
  const card = buildExtractCard({
    status: 'extract_failed',
    file: { fileName: '需求说明.docx', bytes: 2048 },
    errorCode: 'M1_TIMEOUT',
    runId: 'run-1',
  });
  const text = JSON.stringify(card);

  assert.match(text, /抽取失败/);
  assert.match(text, /M1_TIMEOUT/);
  assert.equal(text.includes('secret'), false);
});

test('a hostile or oversized name cannot break the card budget', () => {
  const card = buildExtractCard({
    status: 'extracted',
    file: { fileName: `${'很长的名字'.repeat(200)}.docx`, bytes: 1 },
    summary: { ...SUMMARY, sourceId: 's'.repeat(500) },
    runId: 'run-1',
  });

  assert.ok(Buffer.byteLength(JSON.stringify(card)) <= CARD_MAX_BYTES);
});

const ANALYSIS = {
  analysis_id: 'analysis-1',
  cases: [
    {
      case_id: 'case-1',
      title: '打开商店',
      review_status: 'DRAFT',
      steps: ['点击商店'],
      preconditions: ['已登录'],
      expectation: { assertions: [{ assertion_id: 'assert-1', description: '商店打开' }] },
    },
  ],
};

test('the drafted analysis card reports counts and a case-list button', () => {
  const card = buildAnalysisCard({
    status: 'drafted',
    file: { fileName: '需求.docx', bytes: 2048 },
    summary: { counts: { requirements: 2, risks: 3, testpoints: 5, cases: 4 } },
    runId: 'run-1',
    revision: 2,
  });
  const text = JSON.stringify(card);

  assert.equal(card.schema, '2.0');
  assert.match(text, /草稿完成/);
  assert.match(text, /需求 2/);
  assert.match(text, /风险 3/);
  assert.match(text, /测试点 5/);
  assert.match(text, /用例 4/);
  assert.equal(text.includes('"action":"list"'), true);
  assert.equal(text.includes('"runId":"run-1"'), true);
  assert.equal(text.includes('"revision":2'), true);
});

test('the analyzing card has no buttons', () => {
  const card = buildAnalysisCard({
    status: 'analyzing',
    file: { fileName: '需求.docx', bytes: 2048 },
    runId: 'run-1',
    revision: 1,
  });
  const text = JSON.stringify(card);

  assert.match(text, /分析中/);
  assert.equal(text.includes('"button"'), false);
});

test('the analysis failure card carries only the fixed code', () => {
  const card = buildAnalysisCard({
    status: 'analysis_failed',
    file: { fileName: '需求.docx', bytes: 2048 },
    errorCode: 'MODEL_ACCESS_NOT_AUTHORIZED',
    runId: 'run-1',
    revision: 1,
  });
  const text = JSON.stringify(card);

  assert.match(text, /分析失败/);
  assert.match(text, /MODEL_ACCESS_NOT_AUTHORIZED/);
  assert.match(text, /请检查模型配置/);
});

test('an interrupted analysis is not blamed on model configuration', () => {
  const card = buildAnalysisCard({
    status: 'analysis_failed',
    file: { fileName: '需求.docx', bytes: 2048 },
    errorCode: 'M1_INTERRUPTED',
    runId: 'run-1',
  });
  const text = JSON.stringify(card);

  assert.match(text, /M1_INTERRUPTED/);
  assert.match(text, /服务重启|崩溃|中断/);
  assert.doesNotMatch(text, /请检查模型配置/);
});

const REVIEW_ANALYSIS = {
  analysis_id: 'analysis-1',
  cases: [
    {
      case_id: 'case-1',
      title: '打开商店',
      review_status: 'DRAFT',
      confidence: { level: 'high', score: 0.9 },
      preconditions: ['已登录'],
      steps: ['点击商店', '等待加载'],
      expectation: {
        assertions: [
          { assertion_id: 'assert-1', description: '商店打开', expected: '显示商品列表', evidence_requirements: ['截图'] },
          { assertion_id: 'assert-2', description: '金币显示', expected: '右上角显示金币' },
        ],
      },
      source_anchors: [{ section_id: 'section-1', locator: 'line:3' }],
    },
    { case_id: 'case-2', title: '购买道具', review_status: 'APPROVED' },
    { case_id: 'case-3', title: '金币不足', review_status: 'REJECTED' },
  ],
};

test('the case list paginates and offers a detail button per case', () => {
  const card = buildCaseListCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 4, page: 0, pageSize: 2 });
  const text = JSON.stringify(card);

  assert.match(text, /用例 3/);
  assert.match(text, /打开商店/);
  assert.match(text, /购买道具/);
  assert.equal(text.includes('金币不足'), false, 'page 2 stays on the second page');
  assert.equal(text.includes('"action":"detail"'), true);
  assert.equal(text.includes('"caseId":"case-1"'), true);
  assert.equal(text.includes('"action":"list"'), true);
  assert.equal(text.includes('"page":1'), true);

  const second = buildCaseListCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 4, page: 1, pageSize: 2 });
  assert.match(JSON.stringify(second), /金币不足/);
});

test('the case list stays inside the card budget with many cases', () => {
  const cases = Array.from({ length: 300 }, (_, index) => ({
    case_id: `case-${index}`,
    title: `用例标题${index} ${'长'.repeat(200)}`,
    review_status: 'DRAFT',
  }));
  const card = buildCaseListCard({ analysis: { cases }, runId: 'run-1', revision: 1, page: 0, pageSize: 5 });

  assert.ok(Buffer.byteLength(JSON.stringify(card)) <= CARD_MAX_BYTES);
});

test('the case detail shows steps, assertions and review buttons', () => {
  const card = buildCaseDetailCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 4, caseId: 'case-1', documentName: '转生' });
  const text = JSON.stringify(card);

  assert.match(text, /打开商店/);
  assert.match(text, /待审核/);
  assert.match(text, /已登录/);
  assert.match(text, /点击商店/);
  assert.match(text, /商店打开/);
  assert.match(text, /显示商品列表/);
  assert.match(text, /转生文档3行/);
  assert.equal(text.includes('section-1'), false);
  assert.equal(text.includes('assert-1'), false);
  assert.match(text, /编号：1/);
  assert.match(text, /第 1 条/);
  for (const action of ['approve', 'changes_requested', 'reject', 'result', 'list']) {
    assert.equal(text.includes(`"action":"${action}"`), true, action);
  }
});

test('a rejected case cannot be approved again', () => {
  const card = buildCaseDetailCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 4, caseId: 'case-3' });
  const text = JSON.stringify(card);

  assert.match(text, /已拒绝/);
  assert.match(text, /"disabled":true/);
});

test('an unknown case renders no detail card', () => {
  assert.equal(buildCaseDetailCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 1, caseId: 'missing' }), null);
});

test('the comment prompt asks for a thread reply', () => {
  const card = buildCommentPromptCard({
    analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 5, caseId: 'case-1', decision: 'rejected',
  });
  const text = JSON.stringify(card);

  assert.match(text, /回复/);
  assert.match(text, /原因/);
  assert.match(text, /5 分钟/);
  assert.equal(text.includes('"action":"detail"'), true);
});

test('the result prompt lists assertion ids and the reply format', () => {
  const card = buildResultPromptCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 5, caseId: 'case-1' });
  const text = JSON.stringify(card);

  assert.match(text, /商店打开/);
  assert.match(text, /金币显示/);
  assert.equal(text.includes('assert-1'), false);
  assert.equal(text.includes('assert-2'), false);
  assert.match(text, /PASS/);
  assert.match(text, /FAIL/);
  assert.match(text, /证据/);
});

test('the gap card lists blocking reasons with management buttons', () => {
  const card = buildGapCard({
    analysis: REVIEW_ANALYSIS,
    gap: {
      planned_cases: 3,
      blocked_reason: ['unreviewed_cases', 'unexecuted_cases'],
      coverage_by_category: {},
      manual_result_summary: { recorded: 0, pass: 0, fail: 0, blocked: 0 },
    },
    runId: 'run-1',
    revision: 6,
  });
  const text = JSON.stringify(card);

  assert.match(text, /缺口报告/);
  assert.match(text, /未审核用例/);
  assert.match(text, /未登记结果/);
  for (const action of ['summary', 'gaps', 'export', 'list']) {
    assert.equal(text.includes(`"action":"${action}"`), true, action);
  }
});

test('the handoff card shows unresolved bindings and never claims M0 ran', () => {
  const card = buildHandoffCard({
    handoff: {
      status: 'BLOCKED',
      analysis_id: 'analysis-1',
      unresolved_bindings: ['build_id', 'device_alias'],
    },
    runId: 'run-1',
    revision: 6,
  });
  const text = JSON.stringify(card);

  assert.match(text, /待补齐绑定/);
  assert.match(text, /build_id/);
  assert.match(text, /device_alias/);
  assert.match(text, /不执行 M0/);
  assert.equal(text.includes('"action":"export"'), true);
});

test('the case list offers a way back to the analysis summary', () => {
  const card = buildCaseListCard({ analysis: REVIEW_ANALYSIS, runId: 'run-1', revision: 2, page: 0 });
  assert.equal(JSON.stringify(card).includes('"action":"summary"'), true);
});

test('the analysis card links to the retained document when available', () => {
  const card = buildAnalysisCard({
    status: 'drafted',
    file: { fileName: '需求.docx', bytes: 2048 },
    summary: { counts: { cases: 1 } },
    runId: 'run-1',
    revision: 3,
    docUrl: 'https://x.feishu.cn/docx/docx_1',
  });
  const text = JSON.stringify(card);

  assert.equal(text.includes('"type":"open_url"'), true);
  assert.equal(text.includes('https://x.feishu.cn/docx/docx_1'), true);
  assert.match(text, /打开文档/);
});

test('the TAPD confirmation card shows the target, ready and skipped counts', () => {
  const card = buildTapdConfirmCard({
    plan: { ready: [{ caseId: 'case-1' }, { caseId: 'case-2' }], skipped: [{ caseId: 'case-3', reason: 'NOT_APPROVED' }] },
    projectName: '武器店',
    workspaceId: '59180547',
    runId: 'run-1',
    revision: 7,
  });
  const text = JSON.stringify(card);

  assert.match(text, /武器店/);
  assert.match(text, /59180547/);
  assert.match(text, /待创建 2/);
  assert.match(text, /跳过 1/);
  assert.equal(text.includes('"action":"tapd_cases_commit"'), true);
  assert.equal(text.includes('"action":"summary"'), true);
  assert.match(text, /不会自动重试/);
});

test('the TAPD result card reports done, failed and unknown cases', () => {
  const card = buildTapdCasesCard({
    states: {
      'case-1': { status: 'done', tapdId: '1159180547001009999' },
      'case-2': { status: 'failed', error: 'TAPD_REJECTED' },
      'case-3': { status: 'unknown', error: 'TAPD_UNKNOWN' },
    },
    titles: { 'case-1': '升级一次', 'case-2': '购买', 'case-3': '金币不足' },
    runId: 'run-1',
    revision: 8,
  });
  const text = JSON.stringify(card);

  assert.match(text, /成功 1/);
  assert.match(text, /失败 1/);
  assert.match(text, /未确认 1/);
  assert.match(text, /1159180547001009999/);
  assert.equal(text.includes('"action":"tapd_cases_check"'), true);
  assert.equal(text.includes('"action":"summary"'), true);
});

test('the analysis card offers TAPD case creation only when configured', () => {
  const base = {
    status: 'drafted',
    file: { fileName: '需求.docx', bytes: 1 },
    summary: { counts: { cases: 1 } },
    runId: 'run-1',
    revision: 2,
  };
  assert.equal(JSON.stringify(buildAnalysisCard(base)).includes('"action":"tapd_cases"'), false);
  assert.equal(JSON.stringify(buildAnalysisCard({ ...base, tapdReady: true })).includes('"action":"tapd_cases"'), true);
});

test('the duplicate card explains that the existing analysis is reused', () => {
  const card = JSON.stringify(buildExtractCard({
    status: 'duplicate',
    file: { fileName: '需求.docx', bytes: 10 },
    runId: 'run-2',
  }));

  assert.match(card, /重复文档/);
  assert.match(card, /已复用旧结果/);
  assert.equal(card.includes('"button"'), false);
});

test('a drafted card calls out coverage gaps', () => {
  const text = JSON.stringify(buildAnalysisCard({
    status: 'drafted',
    file: { fileName: '需求.docx', bytes: 1 },
    summary: { counts: { cases: 3, gaps: 2 } },
    runId: 'run-1',
    revision: 1,
  }));
  assert.match(text, /覆盖缺口 2 个/);
});

test('a failed gap generation never renders as PASS', () => {
  const card = buildGapCard({ runId: 'run-1', revision: 1, errorCode: 'M1_TIMEOUT' });
  const text = JSON.stringify(card);

  assert.match(text, /生成失败/);
  assert.match(text, /M1_TIMEOUT/);
  assert.equal(text.includes('状态：PASS'), false);
  assert.equal(card.header.template, 'red');
});

test('the TAPD confirmation card shows the mapped fields and batch limit', () => {
  const card = buildTapdConfirmCard({
    plan: { ready: [{ caseId: 'case-1' }], skipped: [] },
    projectName: '武器店',
    workspaceId: '59180547',
    categoryId: -1,
    type: '功能测试',
    limit: 50,
    runId: 'run-1',
    revision: 7,
  });
  const text = JSON.stringify(card);

  assert.match(text, /功能测试/);
  assert.match(text, /目录 -1/);
  assert.match(text, /批次上限 50/);
});

test('a large TAPD batch shows unknown rows first and stays inside the card budget', () => {
  const states = {};
  const titles = {};
  for (let index = 1; index <= 40; index += 1) {
    states[`case-${index}`] = index === 40
      ? { status: 'unknown', error: 'TAPD_UNKNOWN' }
      : { status: 'done', tapdId: `tc_${index}` };
    titles[`case-${index}`] = `用例${index}`;
  }
  const card = buildTapdCasesCard({ states, titles, runId: 'run-1', revision: 1 });
  const text = JSON.stringify(card);

  assert.match(text, /仅显示前 30 条/);
  assert.ok(Buffer.byteLength(text) <= CARD_MAX_BYTES);
  assert.ok(text.indexOf('用例40') < text.indexOf('用例1'));
});

test('the analysis card says when the document is not synced', () => {
  const card = buildAnalysisCard({
    status: 'drafted',
    file: { fileName: '需求.docx', bytes: 1 },
    summary: { counts: { cases: 1 } },
    runId: 'run-1',
    revision: 1,
    docStatus: 'unknown',
  });

  assert.match(JSON.stringify(card), /文档未同步/);
});

test('the analysis card reports what enrichment fetched and what it missed', () => {
  const card = buildAnalysisCard({
    status: 'drafted',
    file: { fileName: '需求.docx', bytes: 1 },
    summary: { counts: { cases: 1 } },
    runId: 'run-1',
    revision: 1,
    enrichment: {
      tables: 2, images: 3, whiteboards: 1, sheets: 2, attachments: 1, videos: 0, linkedDocs: 2, unread: 4,
    },
  });
  const text = JSON.stringify(card);

  assert.match(text, /抓取：表格 2/);
  assert.match(text, /图片 3/);
  assert.match(text, /未读取 4/);
});
