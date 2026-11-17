// M1 → TAPD test cases: pure mapping and planning. The HTTP exit lives in
// src/tapd.js; this module only decides what to write and what to skip.
//
// The step marker is the idempotency key: TAPD names are fuzzy, so a match only
// counts when both the exact name and this marker agree.

const NAME_LIMIT = 100;
const PRIORITY = { P0: '高', P1: '中', P2: '低' };

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

export function caseMarker(analysisId, caseId) {
  return `[M1:${analysisId}:${caseId}]`;
}

export function buildCaseName({ projectName, case: item } = {}) {
  const prefix = projectName ? `[${projectName}] ` : '';
  const suffix = `（${item.case_id}）`;
  const budget = Math.max(NAME_LIMIT - prefix.length - suffix.length, 1);
  return `${prefix}${clip(item.title, budget)}${suffix}`.slice(0, NAME_LIMIT);
}

export function buildCasePayload({ projectName, case: item, analysisId, workspace } = {}) {
  const steps = [
    caseMarker(analysisId, item.case_id),
    ...(Array.isArray(item.steps) ? item.steps : []).map((step, index) => `${index + 1}. ${step}`),
  ].join('\n');
  const preconditions = Array.isArray(item.preconditions) && item.preconditions.length
    ? item.preconditions.join('\n')
    : '无';
  const assertions = Array.isArray(item.expectation?.assertions) ? item.expectation.assertions : [];
  const expectation = assertions.length
    ? assertions.map((assertion) => `${assertion.description}：${assertion.expected}`).join('\n')
    : '无';

  const payload = {
    workspace_id: workspace.workspaceId,
    name: buildCaseName({ projectName, case: item }),
    steps,
    precondition: preconditions,
    expectation,
    status: 'normal',
  };

  if (typeof item.priority === 'string' && item.priority !== '') {
    // A project map overrides single keys; unmapped keys keep the defaults.
    payload.priority = workspace.priorityMap?.[item.priority]
      ?? PRIORITY[item.priority]
      ?? item.priority;
  }
  const mapped = workspace.typeMap?.[item.category];
  if (typeof mapped === 'string' && mapped !== '') payload.type = mapped;
  else if (typeof workspace.type === 'string' && workspace.type !== '') payload.type = workspace.type;
  else payload.type = '功能测试';

  if (Number.isInteger(workspace.categoryId)) payload.category_id = workspace.categoryId;
  if (typeof workspace.creator === 'string' && workspace.creator !== '') payload.creator = workspace.creator;
  return payload;
}

export function planCaseBatch({
  analysis, workspace, projectName, analysisId, limit = 50, skip = [],
} = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const skipSet = new Set(Array.isArray(skip) ? skip : []);
  const ready = [];
  const skipped = [];
  for (const item of cases) {
    if (item.review_status !== 'APPROVED' || item.approved !== true) {
      skipped.push({ caseId: item.case_id, reason: 'NOT_APPROVED' });
      continue;
    }
    if (skipSet.has(item.case_id)) {
      skipped.push({ caseId: item.case_id, reason: 'ALREADY_CREATED' });
      continue;
    }
    if (ready.length >= limit) {
      skipped.push({ caseId: item.case_id, reason: 'BATCH_LIMIT' });
      continue;
    }
    ready.push({
      caseId: item.case_id,
      payload: buildCasePayload({ projectName, case: item, analysisId, workspace }),
    });
  }
  return { ready, skipped };
}

export function caseExists(rows, { name, marker } = {}) {
  return (Array.isArray(rows) ? rows : []).find(
    (row) => row?.name === name && typeof row.steps === 'string' && row.steps.includes(marker),
  );
}
