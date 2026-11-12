// M1 cards. Rendering is pure: the coordinator decides who may press what, and
// this module only turns a run snapshot into a card. Step 2 has no buttons yet;
// review and TAPD actions are added by later steps.

export const CARD_MAX_BYTES = 30 * 1024;

const LABELS = {
  extracting: '抽取中',
  extracted: '抽取完成',
  extract_failed: '抽取失败',
};

const TEMPLATES = {
  extracting: 'blue',
  extracted: 'green',
  extract_failed: 'red',
};

const plain = (content) => ({ tag: 'plain_text', content });
const div = (content) => ({ tag: 'div', text: plain(content) });
const column = (elements, weight = 1) => ({ tag: 'column', width: 'weighted', weight, elements });
const row = (columns) => ({ tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns });

let buttonSeq = 0;

function actionButton(label, value, { type = 'default', disabled = false } = {}) {
  buttonSeq += 1;
  return {
    tag: 'button',
    name: `m1_${value.action}_${buttonSeq}`,
    text: plain(label),
    type,
    width: 'fill',
    disabled,
    behaviors: [{ type: 'callback', value }],
  };
}

function buttonRow(buttons) {
  return row(buttons.map((item) => column([item])));
}

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '大小未知';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildExtractCard({ status, file = {}, summary = null, errorCode = '', runId = '' } = {}) {
  const label = LABELS[status];
  if (label === undefined) throw new Error('UNKNOWN_M1_STATUS');

  const fileName = clip(file.fileName, 120) || '未命名文件';
  const elements = [div(`文件：${fileName}（${formatBytes(file.bytes)}）`)];

  if (status === 'extracted' && summary !== null && typeof summary === 'object') {
    elements.push(div(`章节：${Number(summary.sections) || 0} · 文本块：${Number(summary.blocks) || 0}`));
    if (summary.extractorVersion) elements.push(div(`提取器：${clip(summary.extractorVersion, 60)}`));
    if (summary.sha256) elements.push(div(`SHA-256：${clip(summary.sha256, 12)}…`));
    if (summary.sourceId) elements.push(div(`来源：${clip(summary.sourceId, 80)}`));
    elements.push(div(`模型访问：${summary.modelAccess === true ? '是' : '否'}（本步不调用模型）`));
    elements.push(div('抽取完成。下一步将接入模型分析与用例审核。'));
  } else if (status === 'extract_failed') {
    elements.push(div(`错误码：${clip(errorCode, 60) || 'M1_EXTRACT_FAILED'}`));
    elements.push(div('请重新发送文件；如再次失败请联系管理员。'));
  } else {
    elements.push(div('正在本机抽取文档，不调用模型、不上传原文。'));
  }

  if (runId) elements.push(div(`分析编号：${clip(runId, 80)}`));

  const card = {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      width_mode: 'default',
      summary: { content: `M1 文档抽取 · ${label}` },
    },
    header: {
      title: plain('M1 文档抽取'),
      template: TEMPLATES[status],
      subtitle: plain(label),
      icon: { tag: 'standard_icon', token: 'file-form_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '8px',
      elements,
    },
  };

  if (Buffer.byteLength(JSON.stringify(card)) > CARD_MAX_BYTES) {
    throw new Error('CARD_TOO_LARGE');
  }
  return card;
}

const ANALYSIS_LABELS = {
  analyzing: '分析中',
  drafted: '草稿完成',
  analysis_failed: '分析失败',
};

const ANALYSIS_TEMPLATES = {
  analyzing: 'blue',
  drafted: 'green',
  analysis_failed: 'red',
};

export function buildAnalysisCard({
  status, file = {}, summary = {}, errorCode = '', runId = '', revision = 0,
} = {}) {
  const label = ANALYSIS_LABELS[status];
  if (label === undefined) throw new Error('UNKNOWN_M1_STATUS');

  const fileName = clip(file.fileName, 120) || '未命名文件';
  const elements = [
    div(`文件：${fileName}（${formatBytes(file.bytes)}）`),
    div(`状态：${label}`),
  ];

  if (status === 'drafted') {
    const counts = summary.counts ?? {};
    elements.push(div(
      `需求 ${Number(counts.requirements) || 0} · 风险 ${Number(counts.risks) || 0}`
      + ` · 测试点 ${Number(counts.testpoints) || 0} · 用例 ${Number(counts.cases) || 0}`,
    ));
    elements.push(div('用例必须逐条人工审核；未通过的用例不会写入 TAPD。'));
  } else if (status === 'analysis_failed') {
    elements.push(div(`错误码：${clip(errorCode, 60) || 'M1_ANALYSIS_FAILED'}`));
    elements.push(div('请检查模型配置后重新发送文件。'));
  } else {
    elements.push(div('正在调用模型分析文档，可能需要几分钟。'));
  }

  if (runId) elements.push(div(`分析编号：${clip(runId, 80)}`));

  buttonSeq = 0;
  if (status === 'drafted') {
    elements.push(buttonRow([
      actionButton('用例列表', { workflow: 'm1', action: 'list', runId, page: 0, revision }, { type: 'primary' }),
    ]));
  }

  const card = {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      width_mode: 'default',
      summary: { content: `M1 需求分析 · ${label}` },
    },
    header: {
      title: plain('M1 需求分析'),
      template: ANALYSIS_TEMPLATES[status],
      subtitle: plain(label),
      icon: { tag: 'standard_icon', token: 'file-form_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '8px',
      elements,
    },
  };

  if (Buffer.byteLength(JSON.stringify(card)) > CARD_MAX_BYTES) {
    throw new Error('CARD_TOO_LARGE');
  }
  return card;
}

const CASE_LABELS = {
  DRAFT: '待审核',
  APPROVED: '已通过',
  CHANGES_REQUESTED: '需修改',
  REJECTED: '已拒绝',
};

const CASE_TEMPLATES = {
  DRAFT: 'blue',
  APPROVED: 'green',
  CHANGES_REQUESTED: 'orange',
  REJECTED: 'red',
};

function caseLabel(item) {
  return CASE_LABELS[item?.review_status] ?? String(item?.review_status ?? '未知');
}

function caseTitle(item) {
  return clip(item?.title, 80) || clip(item?.case_id, 40) || '未命名用例';
}

function actionValue(action, { runId, revision, page = 0, caseId } = {}) {
  return {
    workflow: 'm1',
    action,
    runId,
    revision,
    page,
    ...(caseId === undefined ? {} : { caseId }),
  };
}

function cardShell({ title, subtitle, template, elements, summary }) {
  const card = {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      width_mode: 'default',
      summary: { content: summary },
    },
    header: {
      title: plain(title),
      template,
      subtitle: plain(subtitle),
      icon: { tag: 'standard_icon', token: 'file-form_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '8px',
      elements,
    },
  };
  if (Buffer.byteLength(JSON.stringify(card)) > CARD_MAX_BYTES) throw new Error('CARD_TOO_LARGE');
  return card;
}

export function buildCaseListCard({ analysis, runId, revision = 0, page = 0, pageSize = 5 } = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const size = Math.min(Math.max(Number(pageSize) || 5, 1), 10);
  const pages = Math.max(Math.ceil(cases.length / size), 1);
  const current = Math.min(Math.max(Number(page) || 0, 0), pages - 1);
  const reviewed = cases.filter((item) => item.review_status !== 'DRAFT').length;
  const approved = cases.filter((item) => item.review_status === 'APPROVED').length;

  buttonSeq = 0;
  const elements = [];
  const slice = cases.slice(current * size, current * size + size);
  if (slice.length === 0) elements.push(div('没有可审核的用例。'));
  for (const item of slice) {
    elements.push(row([
      column([div(`${caseTitle(item)} — ${caseLabel(item)}`)], 4),
      column([actionButton('详情', actionValue('detail', {
        runId, revision, page: current, caseId: item.case_id,
      }))], 1),
    ]));
  }
  if (pages > 1) {
    elements.push(buttonRow([
      actionButton('上一页', actionValue('list', { runId, revision, page: current - 1 }), {
        disabled: current === 0,
      }),
      actionButton('下一页', actionValue('list', { runId, revision, page: current + 1 }), {
        disabled: current >= pages - 1,
      }),
    ]));
  }

  return cardShell({
    title: 'M1 用例审核',
    subtitle: `用例 ${cases.length} · 已审 ${reviewed} · 通过 ${approved}`,
    template: 'blue',
    summary: `M1 用例审核 · ${current + 1}/${pages}`,
    elements,
  });
}

export function buildCaseDetailCard({
  analysis, runId, revision = 0, caseId, page = 0, errorCode = '',
} = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const item = cases.find((candidate) => candidate.case_id === caseId);
  if (item === undefined) return null;

  const status = item.review_status;
  const terminal = status === 'REJECTED';
  const elements = [
    div(`状态：${caseLabel(item)}`),
    div(`编号：${clip(item.case_id, 60)}`),
  ];
  if (item.confidence && typeof item.confidence === 'object') {
    elements.push(div(`置信度：${clip(item.confidence.level, 20) || '未知'}`));
  }
  const preconditions = Array.isArray(item.preconditions) ? item.preconditions : [];
  elements.push(div(`前置：${preconditions.length ? clip(preconditions.join('；'), 300) : '无'}`));
  const steps = Array.isArray(item.steps) ? item.steps : [];
  elements.push(div('步骤：'));
  steps.forEach((step, index) => elements.push(div(`${index + 1}. ${clip(step, 200)}`)));
  const assertions = Array.isArray(item.expectation?.assertions) ? item.expectation.assertions : [];
  elements.push(div('断言：'));
  assertions.forEach((assertion, index) => {
    elements.push(div(
      `${index + 1}. ${clip(assertion.assertion_id, 40)}：${clip(assertion.description, 160)}`
      + `（预期：${clip(assertion.expected, 160)}）`,
    ));
  });
  const anchors = Array.isArray(item.source_anchors) ? item.source_anchors : [];
  if (anchors.length) {
    elements.push(div(`来源：${anchors.map((anchor) => `${clip(anchor.section_id, 40)}@${clip(anchor.locator, 40)}`).join('；')}`));
  }
  if (errorCode) elements.push(div(`上次操作失败：${clip(errorCode, 60)}`));

  buttonSeq = 0;
  elements.push(buttonRow([
    actionButton('通过', actionValue('approve', { runId, revision, page, caseId }), {
      type: 'primary', disabled: terminal || status === 'APPROVED',
    }),
    actionButton('打回', actionValue('changes_requested', { runId, revision, page, caseId }), {
      disabled: terminal,
    }),
    actionButton('拒绝', actionValue('reject', { runId, revision, page, caseId }), {
      type: 'danger', disabled: terminal,
    }),
  ]));
  elements.push(buttonRow([
    actionButton('登记结果', actionValue('result', { runId, revision, page, caseId })),
    actionButton('返回列表', actionValue('list', { runId, revision, page })),
  ]));

  return cardShell({
    title: 'M1 用例审核',
    subtitle: `${caseLabel(item)} · ${clip(item.case_id, 40)}`,
    template: CASE_TEMPLATES[status] ?? 'blue',
    summary: `M1 用例审核 · ${caseTitle(item)}`,
    elements,
  });
}

export function buildCommentPromptCard({
  analysis, runId, revision = 0, caseId, decision, page = 0,
} = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const item = cases.find((candidate) => candidate.case_id === caseId);
  if (item === undefined) return null;
  const label = decision === 'rejected' ? '拒绝' : '打回';

  buttonSeq = 0;
  const elements = [
    div(`请回复本条消息，填写对《${caseTitle(item)}》的「${label}」原因。`),
    div('5 分钟内有效；直接回复本卡片即可，不需要 @ 机器人。'),
    buttonRow([actionButton('返回详情', actionValue('detail', { runId, revision, page, caseId }))]),
  ];

  return cardShell({
    title: 'M1 审核意见',
    subtitle: label,
    template: 'orange',
    summary: `M1 审核意见 · ${label}`,
    elements,
  });
}

export function buildResultPromptCard({ analysis, runId, revision = 0, caseId, page = 0 } = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const item = cases.find((candidate) => candidate.case_id === caseId);
  if (item === undefined) return null;
  const assertions = Array.isArray(item.expectation?.assertions) ? item.expectation.assertions : [];

  buttonSeq = 0;
  const elements = [
    div(`《${caseTitle(item)}》结果登记（${assertions.length} 条断言）。`),
    div('请回复本条消息，按行填写：'),
    div('1 PASS 实际表现'),
    div('2 FAIL 实际表现'),
    div('或首行写：BLOCKED 阻塞原因'),
    div('证据：om_xxx, om_yyy（PASS/FAIL 必填）'),
    div('断言清单：'),
  ];
  assertions.forEach((assertion, index) => {
    elements.push(div(`${index + 1}. ${clip(assertion.assertion_id, 40)}：${clip(assertion.description, 120)}`));
  });
  elements.push(buttonRow([
    actionButton('返回详情', actionValue('detail', { runId, revision, page, caseId })),
  ]));

  return cardShell({
    title: 'M1 结果登记',
    subtitle: `待登记 · ${assertions.length} 条断言`,
    template: 'blue',
    summary: `M1 结果登记 · ${caseTitle(item)}`,
    elements,
  });
}
