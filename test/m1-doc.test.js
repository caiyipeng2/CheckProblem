import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analysisDocTitle, createM1Doc, renderAnalysisDoc, renderLedgerDoc,
} from '../src/m1-doc.js';

const ANALYSIS = {
  analysis_id: 'analysis-secret-1',
  source: { sections: [{ section_id: 'section-secret-1', text: '原文机密内容' }] },
  provenance: { analyzer_id: 'rule-secret-v1', mode: 'rule_based', model_id: null },
  requirements: [{ requirement_id: 'req-secret-1', title: '升级规则', rule: '花金币升级' }],
  risks: [{ risk_id: 'risk-secret-1', description: '重复扣费', severity: 'high' }],
  testpoints: [{ testpoint_id: 'tp-secret-1', title: '验证升级', category: 'normal' }],
  questions: [],
  gaps: [],
  cases: [{
    case_id: 'case-secret-1',
    title: '升级一次',
    review_status: 'APPROVED',
    approved: true,
    preconditions: ['金币充足'],
    steps: ['点击升级'],
    expectation: { assertions: [{ assertion_id: 'assert-secret-1', description: '金币扣一次', expected: '余额减少一次' }] },
    source_anchors: [{ section_id: 'section-secret-1', locator: 'line:9', section_sha256: 'sha-secret-1' }],
  }],
  result_history: [{
    case_id: 'case-secret-1',
    decision: 'PASS',
    comment: 'ok',
    evidence_ids: ['om-secret-1'],
    observations: [{ assertion_id: 'assert-secret-1', status: 'PASS', actual: '正常', evidence_ids: ['om-secret-1'] }],
  }],
};
const GAP = { blocked_reason: ['unexecuted_cases'], manual_result_summary: { pass: 1, fail: 0, blocked: 0 } };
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

test('the document title is human readable and carries no analysis id', () => {
  assert.equal(
    analysisDocTitle({ fileName: '**1. 版本控制**', at: new Date(2026, 10, 13, 10, 42).getTime() }),
    'M1 需求分析｜1. 版本控制｜2026-11-13 10:42',
  );
});

test('the analysis document uses natural numbering and hides internal ids', () => {
  const doc = renderAnalysisDoc({
    run: RUN, analysis: ANALYSIS, gap: GAP, now: new Date(2026, 10, 13, 10, 42).getTime(),
  });

  assert.match(doc, /# 需求分析｜需求\.docx/);
  assert.match(doc, /- 来源文件：需求\.docx/);
  assert.match(doc, /- 当前状态：审核中/);
  assert.match(doc, /- 用例：1 条（已通过 1 条）/);
  assert.match(doc, /### 1\. 升级规则\n\n花金币升级/);
  assert.match(doc, /### 1\. 高风险\n\n重复扣费/);
  assert.match(doc, /\| 1 \| 验证升级 \| 正向 \|/);
  assert.match(doc, /### 1\. 升级一次/);
  assert.match(doc, /- 操作步骤：\n {2}1\. 点击升级/);
  assert.match(doc, /- 预期结果：\n {2}1\. 金币扣一次：余额减少一次/);
  assert.match(doc, /- 用例 1 · 通过 · ok/);
  assert.match(doc, /还有用例未执行/);
  assert.match(doc, /生成时间：2026-11-13 10:42/);

  for (const secret of [
    'analysis-secret-1', 'req-secret-1', 'risk-secret-1', 'tp-secret-1', 'case-secret-1',
    'assert-secret-1', 'section-secret-1', 'sha-secret-1', 'rule-secret-v1', 'om-secret-1',
    'unexecuted_cases', 'build_id', 'M0 交接', 'M1:',
  ]) {
    assert.equal(doc.includes(secret), false, secret);
  }
  assert.equal(doc.includes('原文机密内容'), false);
});

test('long requirement and risk prose becomes numbered lines', () => {
  const analysis = {
    ...ANALYSIS,
    requirements: [{
      requirement_id: 'req-secret-1',
      title: '入口状态',
      rule: '系统无开启条件，入口常驻主界面；入口位置存在文档内冲突：2.3 表写「主界面左下竖排按钮」，4.2 与 6.1 写「右侧」。入口以三颗宝石表达生效项：全灰→点亮一颗→全亮（包含「A；B」括号内分号）。',
    }],
    risks: [{
      risk_id: 'risk-secret-1',
      description: '入口位置在文档内不一致；红点消失/保留时机错误会让玩家误判。',
      severity: 'high',
    }],
  };
  const doc = renderAnalysisDoc({ run: RUN, analysis });

  assert.match(doc, /### 1\. 入口状态\n\n1\. 系统无开启条件，入口常驻主界面\n2\. 入口位置存在文档内冲突：2\.3 表写「主界面左下竖排按钮」，4\.2 与 6\.1 写「右侧」\n3\. 入口以三颗宝石表达生效项：全灰→点亮一颗→全亮（包含「A；B」括号内分号）/);
  assert.match(doc, /### 1\. 高风险\n\n1\. 入口位置在文档内不一致\n2\. 红点消失\/保留时机错误会让玩家误判/);
  assert.equal(doc.includes('1. 系统无开启条件，入口常驻主界面；'), false);
});

test('the source name prefers the real document title over the first heading', () => {
  const doc = renderAnalysisDoc({
    run: { ...RUN, source: { title: '三合一属性Buff' }, file: { fileName: '**1. 版本控制**' } },
    analysis: ANALYSIS,
  });
  assert.match(doc, /- 来源文件：三合一属性Buff/);

  const fallback = renderAnalysisDoc({
    run: { ...RUN, file: { fileName: '**1. 版本控制**' } },
    analysis: ANALYSIS,
  });
  assert.match(fallback, /- 来源文件：1\. 版本控制/);
});

test('the ledger document lists each run once with natural numbering', () => {
  const doc = renderLedgerDoc({
    projectName: '武器店',
    entries: [
      {
        runId: 'run-secret-1', name: '三合一属性Buff', status: 'reviewing', cases: 3, approved: 1, docUrl: 'https://x/docx/1',
      },
      {
        runId: 'run-secret-2', name: '', status: 'drafted', cases: 2, approved: 0,
      },
    ],
  });

  assert.match(doc, /M1 分析台账｜武器店/);
  assert.match(doc, /\| 1 \| 三合一属性Buff \| 审核中 \| 3 \| 1 \| \[打开\]\(https:\/\/x\/docx\/1\) \|/);
  assert.match(doc, /\| 2 \| 未命名文档 \| 待审核 \| 2 \| 0 \| — \|/);
  assert.equal(doc.includes('run-secret'), false);
  assert.equal(doc.includes('reviewing'), false);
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
