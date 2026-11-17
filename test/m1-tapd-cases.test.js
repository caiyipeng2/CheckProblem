import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaseName, buildCasePayload, caseExists, caseMarker, planCaseBatch,
} from '../src/m1-tapd-cases.js';

const WORKSPACE = {
  workspaceId: '59180547',
  categoryId: -1,
  type: '功能测试',
  creator: '蔡逸鹏',
  priorityMap: { P0: '高', P1: '中', P2: '低' },
  typeMap: { boundary: '性能测试' },
};

const CASE = {
  case_id: 'case-1',
  title: '升级一次',
  priority: 'P1',
  category: 'boundary',
  preconditions: ['金币充足'],
  steps: ['点击升级', '确认扣费'],
  expectation: {
    assertions: [{ assertion_id: 'a1', description: '金币扣一次', expected: '余额减少一次' }],
  },
};

const APPROVED = { ...CASE, review_status: 'APPROVED', approved: true };

test('the name keeps the project, title and case id inside 100 chars', () => {
  assert.equal(
    buildCaseName({ projectName: '武器店', case: CASE }),
    '[武器店] 升级一次（case-1）',
  );
  const long = buildCaseName({ projectName: '武器店', case: { ...CASE, title: '钉'.repeat(200) } });
  assert.equal(long.length, 100);
});

test('the payload carries the marker, numbered steps and mapped enums', () => {
  const payload = buildCasePayload({
    projectName: '武器店', case: CASE, analysisId: 'analysis-1', workspace: WORKSPACE,
  });

  assert.equal(payload.workspace_id, '59180547');
  assert.equal(payload.name, '[武器店] 升级一次（case-1）');
  assert.ok(payload.steps.startsWith('[M1:analysis-1:case-1]\n1. 点击升级\n2. 确认扣费'));
  assert.equal(payload.precondition, '金币充足');
  assert.equal(payload.expectation, '金币扣一次：余额减少一次');
  assert.equal(payload.priority, '中');
  assert.equal(payload.type, '性能测试');
  assert.equal(payload.status, 'normal');
  assert.equal(payload.category_id, -1);
  assert.equal(payload.creator, '蔡逸鹏');
});

test('a plan includes only approved cases and honours the batch limit', () => {
  const analysis = {
    cases: [
      APPROVED,
      { ...CASE, case_id: 'case-2', review_status: 'DRAFT', approved: false },
      { ...CASE, case_id: 'case-3', review_status: 'APPROVED', approved: true },
    ],
  };
  const plan = planCaseBatch({
    analysis, workspace: WORKSPACE, projectName: '武器店', analysisId: 'a1', limit: 1,
  });

  assert.equal(plan.ready.length, 1);
  assert.equal(plan.ready[0].caseId, 'case-1');
  assert.deepEqual(
    plan.skipped.map((item) => [item.caseId, item.reason]),
    [['case-2', 'NOT_APPROVED'], ['case-3', 'BATCH_LIMIT']],
  );
});

test('an existing case needs both the exact name and the step marker', () => {
  const name = buildCaseName({ projectName: '武器店', case: CASE });
  const marker = caseMarker('analysis-1', 'case-1');
  const rows = [
    { id: '9', name, steps: `other\n${marker}` },
    { id: '8', name: `${name} `, steps: marker },
  ];

  assert.equal(caseExists(rows, { name, marker })?.id, '9');
  assert.equal(caseExists(rows, { name, marker: '[M1:x:y]' }), undefined);
});

test('a partial priority map keeps the documented defaults', () => {
  const workspace = { ...WORKSPACE, priorityMap: { P0: '高' }, typeMap: undefined, type: undefined };
  const low = buildCasePayload({
    projectName: '武器店', case: { ...CASE, priority: 'P2', category: 'normal' }, analysisId: 'a1', workspace,
  });
  const high = buildCasePayload({
    projectName: '武器店', case: { ...CASE, priority: 'P0', category: 'normal' }, analysisId: 'a1', workspace,
  });

  assert.equal(low.priority, '低');
  assert.equal(low.type, '功能测试');
  assert.equal(high.priority, '高');
});

test('a plan skips already created cases before spending the batch limit', () => {
  const analysis = {
    cases: [
      APPROVED,
      { ...APPROVED, case_id: 'case-2' },
      { ...APPROVED, case_id: 'case-3' },
    ],
  };
  const plan = planCaseBatch({
    analysis,
    workspace: WORKSPACE,
    projectName: '武器店',
    analysisId: 'a1',
    limit: 1,
    skip: ['case-1', 'case-2'],
  });

  assert.deepEqual(plan.ready.map((item) => item.caseId), ['case-3']);
  assert.deepEqual(
    plan.skipped.map((item) => [item.caseId, item.reason]),
    [['case-1', 'ALREADY_CREATED'], ['case-2', 'ALREADY_CREATED']],
  );
});
