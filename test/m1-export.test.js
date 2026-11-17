import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCasesCsv, renderReportMarkdown } from '../src/m1-export.js';

const ANALYSIS = {
  analysis_id: 'analysis-1',
  requirements: [{}, {}],
  risks: [{}],
  testpoints: [{}],
  questions: [{ id: 'q1' }],
  gaps: [],
  source: { sections: [{ section_id: 's1', text: '原文机密内容' }] },
  cases: [
    {
      case_id: 'case-1',
      title: '打开,商店',
      review_status: 'APPROVED',
      approved: true,
      steps: ['点击"商店"'],
      expectation: { assertions: [{ description: '显示列表', expected: '有商品' }] },
    },
    { case_id: 'case-2', title: '购买', review_status: 'DRAFT', approved: false, steps: [], expectation: {} },
  ],
};

const GAP = {
  blocked_reason: ['unreviewed_cases'],
  manual_result_summary: { pass: 1, fail: 0, blocked: 0 },
  coverage_by_category: {},
};

const HANDOFF = { status: 'BLOCKED', unresolved_bindings: ['build_id'] };

test('the CSV quotes commas, quotes and newlines', () => {
  const csv = renderCasesCsv(ANALYSIS);
  const lines = csv.split('\r\n');

  assert.equal(lines[0], 'case_id,title,review_status,approved,steps,assertions');
  assert.match(csv, /"打开,商店"/);
  assert.match(csv, /"点击""商店"""/);
  assert.match(csv, /case-2,购买,DRAFT,false/);
});

test('the report summarizes reviews, results, gaps and handoff without source text', () => {
  const report = renderReportMarkdown({
    run: { runId: 'run-1', file: { fileName: '需求.docx' }, status: 'reviewing' },
    analysis: ANALYSIS,
    gap: GAP,
    handoff: HANDOFF,
  });

  assert.match(report, /analysis-1/);
  assert.match(report, /需求 2 · 风险 1 · 测试点 1 · 用例 2/);
  assert.match(report, /打开,商店/);
  assert.match(report, /已通过/);
  assert.match(report, /unreviewed_cases/);
  assert.match(report, /build_id/);
  assert.equal(report.includes('原文机密内容'), false);
});

test('pipes and newlines in a case title stay inside the table cell', () => {
  const report = renderReportMarkdown({
    run: { file: { fileName: '需求.docx' }, status: 'reviewing' },
    analysis: {
      ...ANALYSIS,
      cases: [{ ...ANALYSIS.cases[0], title: '打开|商店\n第二行' }],
    },
    gap: GAP,
    handoff: HANDOFF,
  });

  assert.equal(report.includes('打开\\|商店 第二行'), true);
});
