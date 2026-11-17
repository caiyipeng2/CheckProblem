// Export renderers. Pure string builders: the coordinator owns paths, uploads
// and the ledger. Only analysis products are rendered; the original document,
// source.json, manifests and model output never appear here.

const REVIEW_LABELS = {
  DRAFT: '待审核',
  APPROVED: '已通过',
  CHANGES_REQUESTED: '需修改',
  REJECTED: '已拒绝',
};

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function renderCasesCsv(analysis) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const lines = ['case_id,title,review_status,approved,steps,assertions'];
  for (const item of cases) {
    const steps = Array.isArray(item.steps) ? item.steps.join(' | ') : '';
    const assertions = Array.isArray(item.expectation?.assertions)
      ? item.expectation.assertions
        .map((assertion) => `${assertion.description ?? ''}=>${assertion.expected ?? ''}`)
        .join(' | ')
      : '';
    lines.push([
      item.case_id,
      item.title,
      item.review_status,
      item.approved === true ? 'true' : 'false',
      steps,
      assertions,
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n');
}

function countsOf(analysis) {
  return {
    requirements: Array.isArray(analysis?.requirements) ? analysis.requirements.length : 0,
    risks: Array.isArray(analysis?.risks) ? analysis.risks.length : 0,
    testpoints: Array.isArray(analysis?.testpoints) ? analysis.testpoints.length : 0,
    cases: Array.isArray(analysis?.cases) ? analysis.cases.length : 0,
  };
}

export function renderReportMarkdown({ run, analysis, gap, handoff } = {}) {
  const counts = countsOf(analysis);
  const reasons = Array.isArray(gap?.blocked_reason) ? gap.blocked_reason : [];
  const manual = gap?.manual_result_summary ?? {};
  const unresolved = Array.isArray(handoff?.unresolved_bindings) ? handoff.unresolved_bindings : [];
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];

  const lines = [
    '# M1 分析报告',
    '',
    `- 分析编号：${analysis?.analysis_id ?? '未知'}`,
    `- 来源文件：${run?.file?.fileName ?? '未知'}`,
    `- 当前状态：${run?.status ?? '未知'}`,
    '',
    '## 统计',
    '',
    `需求 ${counts.requirements} · 风险 ${counts.risks} · 测试点 ${counts.testpoints} · 用例 ${counts.cases}`,
    '',
    '## 用例审核',
    '',
    '| 编号 | 标题 | 审核状态 |',
    '| --- | --- | --- |',
  ];
  for (const item of cases) {
    lines.push(`| ${item.case_id} | ${String(item.title ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')} | ${REVIEW_LABELS[item.review_status] ?? item.review_status} |`);
  }
  lines.push(
    '',
    '## 结果登记',
    '',
    `- 通过 ${Number(manual.pass) || 0} · 失败 ${Number(manual.fail) || 0} · 阻塞 ${Number(manual.blocked) || 0}`,
    '',
    '## 缺口报告',
    '',
    `- 状态：${reasons.length ? 'BLOCKED' : 'PASS'}`,
    ...(reasons.length ? [`- 阻塞原因：${reasons.join('、')}`] : []),
    '',
    '## M0 交接',
    '',
    `- 状态：${handoff?.status ?? '未生成'}`,
    ...(unresolved.length ? [`- 待补齐绑定：${unresolved.join('、')}`] : []),
    '',
    '> 由蔡龙 M1 自动生成，勿直接编辑正文。',
    '',
  );
  return lines.join('\n');
}
