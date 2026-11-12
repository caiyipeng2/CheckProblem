import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analysisDocTitle, createM1Doc, renderAnalysisDoc, renderLedgerDoc,
} from '../src/m1-doc.js';

const ANALYSIS = {
  analysis_id: 'analysis-1',
  source: { sections: [{ section_id: 's1', text: '原文机密内容' }] },
  provenance: { analyzer_id: 'rule-based-m1-v1', mode: 'rule_based', model_id: null },
  requirements: [{ requirement_id: 'req-1', title: '升级规则', rule: '花金币升级' }],
  risks: [{ risk_id: 'risk-1', description: '重复扣费', severity: 'high' }],
  testpoints: [{ testpoint_id: 'tp-1', title: '验证升级', category: 'normal' }],
  questions: [],
  gaps: [],
  cases: [{
    case_id: 'case-1',
    title: '升级一次',
    review_status: 'APPROVED',
    approved: true,
    preconditions: ['金币充足'],
    steps: ['点击升级'],
    expectation: { assertions: [{ assertion_id: 'assert-1', description: '金币扣一次', expected: '余额减少一次' }] },
    source_anchors: [{ section_id: 's1', locator: 'p1' }],
  }],
  result_history: [{
    case_id: 'case-1',
    decision: 'PASS',
    comment: 'ok',
    evidence_ids: ['om_e1'],
    observations: [{ assertion_id: 'assert-1', status: 'PASS', actual: '正常', evidence_ids: ['om_e1'] }],
  }],
};
const GAP = { blocked_reason: ['unexecuted_cases'], manual_result_summary: { pass: 1, fail: 0, blocked: 0 } };
const HANDOFF = { status: 'BLOCKED', unresolved_bindings: ['build_id'] };
const RUN = { runId: 'run-1', file: { fileName: '需求.docx' }, status: 'reviewing' };

function tmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-m1-doc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeLark(overrides = {}) {
  const calls = { create: [], update: [], search: [] };
  const lark = {
    async createDocument({ title, content, folderToken }) {
      calls.create.push({ title, content, folderToken });
      return { documentId: 'docx_1', url: 'https://x.feishu.cn/docx/docx_1' };
    },
    async updateDocument({ doc, content }) {
      calls.update.push({ doc, content });
      return { documentId: doc };
    },
    async searchDocuments({ query }) {
      calls.search.push({ query });
      return [];
    },
    ...overrides,
  };
  return { lark, calls };
}

const settings = (extra = {}) => ({ enabled: true, folderToken: '', ledgerTitle: 'M1 分析台账', ...extra });

test('the document title carries a short analysis id for recovery', () => {
  assert.equal(
    analysisDocTitle({ fileName: '需求.docx', analysisId: 'analysis-81ebe5524991cb8283a7' }),
    'M1 需求分析｜需求.docx｜e5524991cb8283a7',
  );
});

test('the analysis document renders products but never the source text', () => {
  const doc = renderAnalysisDoc({ run: RUN, analysis: ANALYSIS, gap: GAP, handoff: HANDOFF });

  assert.match(doc, /M1:analysis-1/);
  assert.match(doc, /升级规则/);
  assert.match(doc, /重复扣费/);
  assert.match(doc, /验证升级/);
  assert.match(doc, /case-1/);
  assert.match(doc, /已通过/);
  assert.match(doc, /om_e1/);
  assert.match(doc, /unexecuted_cases/);
  assert.match(doc, /build_id/);
  assert.equal(doc.includes('原文机密内容'), false);
});

test('the ledger document lists each run once', () => {
  const doc = renderLedgerDoc({
    projectName: '武器店',
    entries: [
      { runId: 'run-1', analysisId: 'analysis-1', status: 'reviewing', cases: 3, approved: 1, docUrl: 'https://x/docx/1' },
      { runId: 'run-2', analysisId: 'analysis-2', status: 'drafted', cases: 2, approved: 0 },
    ],
  });

  assert.match(doc, /M1 分析台账｜武器店/);
  assert.match(doc, /run-1/);
  assert.match(doc, /https:\/\/x\/docx\/1/);
  assert.equal((doc.match(/run-1/g) ?? []).length, 1);
});

test('creating a document returns ready, or recovers by title when the result is unknown', async (t) => {
  const dir = tmpDir(t);
  const { lark, calls } = fakeLark();
  const client = createM1Doc({ settings: settings(), dir, lark, clock: () => 0 });

  const ready = await client.createDoc({ title: 'T1', content: 'C1' });
  assert.deepEqual(ready, { status: 'ready', token: 'docx_1', url: 'https://x.feishu.cn/docx/docx_1', title: 'T1' });
  assert.equal(calls.create.length, 1);

  const failing = fakeLark({
    async createDocument() {
      throw new Error('timeout');
    },
    async searchDocuments() {
      return [{ token: 'docx_found', url: 'https://x/docx/found', title: 'T2', type: 'DOCX' }];
    },
  });
  const recovered = createM1Doc({ settings: settings(), dir, lark: failing.lark, clock: () => 0 });
  assert.deepEqual(await recovered.createDoc({ title: 'T2', content: 'C2' }), {
    status: 'ready', token: 'docx_found', url: 'https://x/docx/found', title: 'T2', recovered: true,
  });
});

test('an unrecoverable create is unknown and an update failure is stale', async (t) => {
  const dir = tmpDir(t);
  const failing = fakeLark({
    async createDocument() {
      throw new Error('timeout');
    },
    async updateDocument() {
      throw new Error('boom');
    },
  });
  const client = createM1Doc({ settings: settings(), dir, lark: failing.lark, clock: () => 0 });

  assert.deepEqual(await client.createDoc({ title: 'T3', content: 'C3' }), { status: 'unknown', title: 'T3' });
  assert.deepEqual(await client.updateDoc({ token: 'docx_1', title: 'T3', content: 'C3' }), { status: 'stale' });
});

test('the ledger document is created once and then updated in place', async (t) => {
  const dir = tmpDir(t);
  const { lark, calls } = fakeLark();
  const client = createM1Doc({ settings: settings(), dir, lark, clock: () => 0 });

  await client.upsertLedger({ projectId: 'weapon', projectName: '武器店', entry: { runId: 'run-1', analysisId: 'a1', status: 'drafted', cases: 1 } });
  await client.upsertLedger({ projectId: 'weapon', projectName: '武器店', entry: { runId: 'run-2', analysisId: 'a2', status: 'drafted', cases: 2 } });
  await client.upsertLedger({ projectId: 'weapon', projectName: '武器店', entry: { runId: 'run-1', analysisId: 'a1', status: 'reviewing', cases: 1 } });

  assert.equal(calls.create.length, 1);
  assert.equal(calls.update.length, 2);
  const saved = JSON.parse(readFileSync(join(dir, 'ledger-docs.json'), 'utf8'));
  assert.equal(saved.projects.weapon.entries.length, 2);
  assert.equal(saved.projects.weapon.entries.find((item) => item.runId === 'run-1').status, 'reviewing');
});

test('a disabled document client never calls lark', async (t) => {
  const dir = tmpDir(t);
  const { lark, calls } = fakeLark();
  const client = createM1Doc({ settings: settings({ enabled: false }), dir, lark, clock: () => 0 });

  assert.equal((await client.createDoc({ title: 'T', content: 'C' })).status, 'disabled');
  assert.equal(await client.upsertLedger({ projectId: 'weapon', projectName: '武器店', entry: { runId: 'r' } }), undefined);
  assert.equal(calls.create.length + calls.update.length + calls.search.length, 0);
});
