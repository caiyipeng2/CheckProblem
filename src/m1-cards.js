// M1 cards. Rendering is pure: the coordinator decides who may press what, and
// this module only turns a run snapshot into a card. Step 2 has no buttons yet;
// review and TAPD actions are added by later steps.

export const CARD_MAX_BYTES = 30 * 1024;

const LABELS = {
  extracting: '抽取中',
  extracted: '抽取完成',
  extract_failed: '抽取失败',
  duplicate: '重复文档',
};

const TEMPLATES = {
  extracting: 'blue',
  extracted: 'green',
  extract_failed: 'red',
  duplicate: 'grey',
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

function linkButton(label, url) {
  buttonSeq += 1;
  return {
    tag: 'button',
    name: `m1_link_${buttonSeq}`,
    text: plain(label),
    type: 'default',
    width: 'fill',
    behaviors: [{ type: 'open_url', default_url: url }],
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
  } else if (status === 'duplicate') {
    elements.push(div('该文件与已有分析相同，已复用旧结果，没有重复调用模型。'));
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
  duplicate: '重复文档',
};

const ANALYSIS_TEMPLATES = {
  analyzing: 'blue',
  drafted: 'green',
  analysis_failed: 'red',
  duplicate: 'grey',
};

export function buildAnalysisCard({
  status, file = {}, summary = {}, errorCode = '', runId = '', revision = 0, docUrl = '', docStatus = '',
  tapdReady = false, enrichment = null,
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
    const gaps = Number(counts.gaps) || 0;
    if (gaps > 0) elements.push(div(`覆盖缺口 ${gaps} 个，审核前请先查看缺口报告。`));
    if (enrichment && typeof enrichment === 'object') {
      const n = (value) => Number(value) || 0;
      elements.push(div(
        `抓取：表格 ${n(enrichment.tables)} · 图片 ${n(enrichment.images)} · 画板 ${n(enrichment.whiteboards)}`
        + ` · 内嵌表 ${n(enrichment.sheets)} · 附件 ${n(enrichment.attachments)} · 视频 ${n(enrichment.videos)}`
        + ` · 链接 ${n(enrichment.linkedDocs)} · 未读取 ${n(enrichment.unread)}`,
      ));
    }
    elements.push(div('用例必须逐条人工审核；未通过的用例不会写入 TAPD。'));
  } else if (status === 'analysis_failed') {
    elements.push(div(`错误码：${clip(errorCode, 60) || 'M1_ANALYSIS_FAILED'}`));
    const advice = errorCode === 'M1_INTERRUPTED'
      ? '分析被服务重启或崩溃中断，请重新发送文档链接/文件。'
      : errorCode === 'M1_OUTPUT_INVALID'
        ? '模型返回的分析结构不完整，请重新发送；连续失败再检查模型配置。'
        : '请检查模型配置后重新发送文件。';
    elements.push(div(advice));
  } else if (status === 'duplicate') {
    elements.push(div('该文档与已有分析相同，已复用旧结果，没有重复调用模型。'));
  } else {
    elements.push(div('正在调用模型分析文档，可能需要几分钟。'));
  }

  if (runId) elements.push(div(`分析编号：${clip(runId, 80)}`));

  buttonSeq = 0;
  if (status === 'drafted') {
    elements.push(buttonRow([
      actionButton('用例列表', actionValue('list', { runId, revision }), { type: 'primary' }),
      actionButton('缺口报告', actionValue('gaps', { runId, revision })),
    ]));
    elements.push(buttonRow([
      actionButton('M0交接', actionValue('handoff', { runId, revision })),
      actionButton('导出报告', actionValue('export', { runId, revision })),
    ]));
    if (typeof docUrl === 'string' && docUrl.startsWith('https://')) {
      elements.push(buttonRow([linkButton('打开文档', docUrl)]));
    } else if (docStatus === 'unknown') {
      elements.push(div('文档未同步：创建结果未知，会在下次里程碑自动找回。'));
    } else if (docStatus === 'stale') {
      elements.push(div('文档未同步：上次更新失败，会在下次里程碑重试。'));
    }
    if (tapdReady === true) {
      elements.push(buttonRow([
        actionButton('创建 TAPD 用例', actionValue('tapd_cases', { runId, revision })),
      ]));
    }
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

function docLabel(name) {
  const base = String(name ?? '').replace(/\.[A-Za-z0-9]+$/, '').trim() || '需求';
  return base.endsWith('文档') ? base : `${base}文档`;
}

function sourceLabel(anchor, documentName) {
  const label = docLabel(documentName);
  const locator = String(anchor?.locator ?? '');
  const line = /^line:(\d+)/.exec(locator);
  if (line) return `${label}${line[1]}行`;
  return locator === '' ? label : `${label}（${clip(locator, 20)}）`;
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
  const start = current * size;
  const slice = cases.slice(start, start + size);
  if (slice.length === 0) elements.push(div('没有可审核的用例。'));
  for (const [offset, item] of slice.entries()) {
    elements.push(row([
      column([div(`${start + offset + 1}. ${caseTitle(item)} — ${caseLabel(item)}`)], 4),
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
  elements.push(buttonRow([
    actionButton('分析摘要', actionValue('summary', { runId, revision })),
  ]));

  return cardShell({
    title: 'M1 用例审核',
    subtitle: `用例 ${cases.length} · 已审 ${reviewed} · 通过 ${approved}`,
    template: 'blue',
    summary: `M1 用例审核 · ${current + 1}/${pages}`,
    elements,
  });
}

export function buildCaseDetailCard({
  analysis, runId, revision = 0, caseId, page = 0, errorCode = '', documentName = '',
} = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const item = cases.find((candidate) => candidate.case_id === caseId);
  if (item === undefined) return null;

  const status = item.review_status;
  const terminal = status === 'REJECTED' || status === 'APPROVED';
  const caseIndex = cases.findIndex((candidate) => candidate.case_id === caseId) + 1;
  const elements = [
    div(`状态：${caseLabel(item)}`),
    div(`编号：${caseIndex}`),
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
    const expected = clip(assertion.expected, 160);
    elements.push(div(
      `${index + 1}. ${clip(assertion.description, 120)}${expected ? `：${expected}` : ''}`,
    ));
  });
  const anchors = Array.isArray(item.source_anchors) ? item.source_anchors : [];
  if (anchors.length) {
    const labels = [...new Set(anchors.map((anchor) => sourceLabel(anchor, documentName)))];
    elements.push(div(`来源：${labels.slice(0, 6).join('；')}`));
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
    subtitle: `${caseLabel(item)} · 第 ${caseIndex} 条`,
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
    elements.push(div(`${index + 1}. ${clip(assertion.description, 120)}`));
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

const GAP_REASONS = {
  unreviewed_cases: '未审核用例',
  unexecuted_cases: '未登记结果',
  unconfirmed_defects: '未确认缺陷',
  uncovered_testpoints: '未覆盖测试点',
  requirements_without_testpoints: '需求缺少测试点',
  risks_without_cases: '风险缺少用例',
};

function gapTotals(gap) {
  const totals = { planned: 0, reviewed: 0, approved: 0, executed: 0 };
  const categories = gap?.coverage_by_category;
  if (!categories || typeof categories !== 'object') return totals;
  for (const value of Object.values(categories)) {
    if (!value || typeof value !== 'object') continue;
    for (const key of Object.keys(totals)) totals[key] += Number(value[key]) || 0;
  }
  return totals;
}

export function buildGapCard({ gap, runId, revision = 0, errorCode = '' } = {}) {
  const reasons = Array.isArray(gap?.blocked_reason) ? gap.blocked_reason : [];
  const blocked = reasons.length > 0;
  const failed = errorCode !== '' && gap === undefined;
  const statusLabel = failed ? '生成失败' : blocked ? 'BLOCKED' : 'PASS';
  const totals = gapTotals(gap);
  const manual = gap?.manual_result_summary ?? {};
  buttonSeq = 0;

  const elements = [
    div(`状态：${statusLabel}`),
    div(`计划用例 ${totals.planned || Number(gap?.planned_cases) || 0} · 已审 ${totals.reviewed}`
      + ` · 已通过 ${totals.approved} · 已执行 ${totals.executed}`),
    div(`结果：通过 ${Number(manual.pass) || 0} · 失败 ${Number(manual.fail) || 0}`
      + ` · 阻塞 ${Number(manual.blocked) || 0}`),
  ];
  if (blocked) {
    elements.push(div(`阻塞原因：${reasons.map((reason) => GAP_REASONS[reason] ?? clip(reason, 40)).join('、')}`));
  }
  if (errorCode) elements.push(div(`上次生成失败：${clip(errorCode, 60)}`));
  if (failed) elements.push(div('报告未生成，不能把当前状态当作 PASS；请点「重新生成」。'));
  elements.push(buttonRow([
    actionButton('分析摘要', actionValue('summary', { runId, revision })),
    actionButton('重新生成', actionValue('gaps', { runId, revision })),
  ]));
  elements.push(buttonRow([
    actionButton('导出报告', actionValue('export', { runId, revision }), { type: 'primary' }),
    actionButton('返回列表', actionValue('list', { runId, revision })),
  ]));

  return cardShell({
    title: 'M1 缺口报告',
    subtitle: failed ? '生成失败' : blocked ? `BLOCKED · ${reasons.length} 项原因` : 'PASS',
    template: failed ? 'red' : blocked ? 'orange' : 'green',
    summary: `M1 缺口报告 · ${statusLabel}`,
    elements,
  });
}

const HANDOFF_LABELS = {
  BLOCKED: '待补齐绑定',
  READY_FOR_M0_REVIEW: '可进 M0 评审',
};

export function buildHandoffCard({ handoff, runId, revision = 0, errorCode = '' } = {}) {
  const status = handoff?.status === 'READY_FOR_M0_REVIEW' ? 'READY_FOR_M0_REVIEW' : 'BLOCKED';
  const unresolved = Array.isArray(handoff?.unresolved_bindings) ? handoff.unresolved_bindings : [];
  buttonSeq = 0;

  const elements = [
    div(`状态：${HANDOFF_LABELS[status]}`),
    div(`分析：${clip(handoff?.analysis_id, 80) || '未知'}`),
  ];
  if (unresolved.length) {
    elements.push(div(`待补齐绑定：${unresolved.map((item) => clip(item, 40)).join('、')}`));
  }
  if (errorCode) elements.push(div(`上次生成失败：${clip(errorCode, 60)}`));
  elements.push(div('机器人只生成交接信封，不执行 M0（不装包、不点设备、不截图）。'));
  elements.push(buttonRow([
    actionButton('分析摘要', actionValue('summary', { runId, revision })),
    actionButton('重新生成', actionValue('handoff', { runId, revision })),
  ]));
  elements.push(buttonRow([
    actionButton('导出报告', actionValue('export', { runId, revision }), { type: 'primary' }),
    actionButton('返回列表', actionValue('list', { runId, revision })),
  ]));

  return cardShell({
    title: 'M1 → M0 交接',
    subtitle: HANDOFF_LABELS[status],
    template: status === 'BLOCKED' ? 'orange' : 'green',
    summary: `M1 → M0 交接 · ${HANDOFF_LABELS[status]}`,
    elements,
  });
}

const TAPD_LABELS = { done: '成功', failed: '失败', unknown: '未确认', sending: '创建中' };

export function buildTapdConfirmCard({
  plan, projectName, workspaceId, categoryId, type, limit = 50, runId, revision = 0,
} = {}) {
  const ready = Array.isArray(plan?.ready) ? plan.ready.length : 0;
  const skipped = Array.isArray(plan?.skipped) ? plan.skipped.length : 0;
  const created = (Array.isArray(plan?.skipped) ? plan.skipped : [])
    .filter((item) => item?.reason === 'ALREADY_CREATED').length;
  buttonSeq = 0;

  const elements = [
    div(`目标：${clip(projectName, 60)}（workspace ${clip(workspaceId, 20)}）`),
    div(`字段：类型 ${clip(type, 20) || '默认'} · 目录 ${Number.isInteger(categoryId) ? categoryId : '默认'} · 批次上限 ${Number(limit) || 50}`),
    div(`待创建 ${ready} 条 · 跳过 ${skipped} 条${created > 0 ? `（已创建 ${created} 条）` : ''}`),
    div('只创建已通过审核的用例；未通过或超过批次上限的用例会跳过。'),
    div('TAPD 没有删除测试用例的接口；结果未知时不会自动重试。'),
    buttonRow([
      actionButton(`确认创建 ${ready} 条`, actionValue('tapd_cases_commit', { runId, revision }), {
        type: 'primary', disabled: ready === 0,
      }),
      actionButton('取消', actionValue('summary', { runId, revision })),
    ]),
  ];

  return cardShell({
    title: 'M1 → TAPD 测试用例',
    subtitle: `待创建 ${ready} 条`,
    template: 'blue',
    summary: `M1 → TAPD 测试用例 · 待创建 ${ready}`,
    elements,
  });
}

export function buildTapdCasesCard({ states, titles, runId, revision = 0 } = {}) {
  const entries = Object.entries(states ?? {});
  const count = (status) => entries.filter(([, value]) => value?.status === status).length;
  const unknown = count('unknown');
  const sending = count('sending');
  const RANK = { unknown: 0, failed: 1, sending: 2, done: 3 };
  const sorted = [...entries].sort((left, right) => (
    (RANK[left[1]?.status] ?? 9) - (RANK[right[1]?.status] ?? 9)
  ));
  const visible = sorted.slice(0, 30);
  buttonSeq = 0;

  const elements = [
    div(`成功 ${count('done')} · 失败 ${count('failed')} · 创建中 ${sending} · 未确认 ${unknown}`),
  ];
  for (const [caseId, value] of visible) {
    const title = clip(titles?.[caseId], 40) || clip(caseId, 40);
    const suffix = value?.status === 'done' && value.tapdId ? `（ID ${clip(value.tapdId, 30)}）` : '';
    const reason = value?.status === 'failed' || value?.status === 'unknown'
      ? ` · ${clip(value.error, 40)}`
      : '';
    elements.push(div(`${title}：${TAPD_LABELS[value?.status] ?? clip(value?.status, 20)}${suffix}${reason}`));
  }
  if (entries.length > visible.length) {
    elements.push(div(`仅显示前 ${visible.length} 条（按未确认、失败优先），共 ${entries.length} 条。`));
  }
  if (unknown > 0) {
    elements.push(div('未确认的用例请点「核对」按名称与标记重新查询；不要重复创建。'));
  }
  elements.push(buttonRow([
    actionButton('核对', actionValue('tapd_cases_check', { runId, revision }), {
      disabled: unknown === 0 && sending === 0,
    }),
    actionButton('分析摘要', actionValue('summary', { runId, revision })),
  ]));

  return cardShell({
    title: 'M1 → TAPD 测试用例',
    subtitle: `成功 ${count('done')} · 未确认 ${unknown}`,
    template: unknown > 0 || sending > 0 ? 'orange' : 'green',
    summary: `M1 → TAPD 测试用例 · 成功 ${count('done')}`,
    elements,
  });
}
