// Feishu document retention. One document per analysis plus one index document
// per project. Only analysis products are rendered: the source text, manifests
// and model output never reach Feishu, and a document failure never blocks the
// M1 workflow.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const REVIEW_LABELS = {
  DRAFT: '待审核',
  APPROVED: '已通过',
  CHANGES_REQUESTED: '需修改',
  REJECTED: '已拒绝',
};

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function cell(value) {
  return clip(value, 300).replace(/\|/g, '\|').replace(/\r?\n/g, ' ');
}

export function analysisDocTitle({ fileName, analysisId } = {}) {
  const name = clip(fileName, 60) || '未命名文件';
  const short = String(analysisId ?? '').slice(-16) || 'unknown';
  return `M1 需求分析｜${name}｜${short}`;
}

export function renderAnalysisDoc({ run, analysis, gap, handoff } = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const requirements = Array.isArray(analysis?.requirements) ? analysis.requirements : [];
  const risks = Array.isArray(analysis?.risks) ? analysis.risks : [];
  const testpoints = Array.isArray(analysis?.testpoints) ? analysis.testpoints : [];
  const results = Array.isArray(analysis?.result_history) ? analysis.result_history : [];
  const history = Array.isArray(analysis?.review?.history) ? analysis.review.history : [];
  const reasons = Array.isArray(gap?.blocked_reason) ? gap.blocked_reason : [];
  const unresolved = Array.isArray(handoff?.unresolved_bindings) ? handoff.unresolved_bindings : [];

  const lines = [
    '# M1 需求分析',
    '',
    '> 由蔡龙 M1 自动维护，勿直接编辑正文；批注请用评论。',
    '',
    `M1:${analysis?.analysis_id ?? 'unknown'}`,
    '',
    `- 分析编号：${analysis?.analysis_id ?? '未知'}`,
    `- 来源文件：${run?.file?.fileName ?? '未知'}`,
    `- 当前状态：${run?.status ?? '未知'}`,
    `- 分析器：${analysis?.provenance?.analyzer_id ?? '未知'}（${analysis?.provenance?.mode ?? '未知'}）`,
    '',
    '## 需求',
    '',
    '| 编号 | 标题 | 规则 |',
    '| --- | --- | --- |',
  ];
  for (const item of requirements) {
    lines.push(`| ${cell(item.requirement_id)} | ${cell(item.title)} | ${cell(item.rule)} |`);
  }
  lines.push('', '## 风险', '', '| 编号 | 描述 | 严重度 |', '| --- | --- | --- |');
  for (const item of risks) {
    lines.push(`| ${cell(item.risk_id)} | ${cell(item.description)} | ${cell(item.severity)} |`);
  }
  lines.push('', '## 测试点', '', '| 编号 | 标题 | 类别 |', '| --- | --- | --- |');
  for (const item of testpoints) {
    lines.push(`| ${cell(item.testpoint_id)} | ${cell(item.title)} | ${cell(item.category)} |`);
  }
  lines.push('', '## 用例', '', '| 编号 | 标题 | 审核状态 | 置信度 |', '| --- | --- | --- | --- |');
  for (const item of cases) {
    lines.push(`| ${cell(item.case_id)} | ${cell(item.title)} | ${REVIEW_LABELS[item.review_status] ?? cell(item.review_status)} | ${cell(item.confidence?.level ?? '')} |`);
  }
  lines.push('', '### 用例明细', '');
  for (const item of cases) {
    lines.push(`#### ${cell(item.title)}（${cell(item.case_id)}）`, '');
    lines.push(`- 状态：${REVIEW_LABELS[item.review_status] ?? cell(item.review_status)}`);
    if (Array.isArray(item.preconditions) && item.preconditions.length) {
      lines.push(`- 前置：${clip(item.preconditions.join('；'), 500)}`);
    }
    if (Array.isArray(item.steps) && item.steps.length) {
      lines.push(`- 步骤：${clip(item.steps.join('；'), 800)}`);
    }
    const assertions = Array.isArray(item.expectation?.assertions) ? item.expectation.assertions : [];
    for (const assertion of assertions) {
      lines.push(`- 断言 ${cell(assertion.assertion_id)}：${cell(assertion.description)}（预期：${cell(assertion.expected)}）`);
    }
    lines.push('');
  }
  lines.push('## 审核历史', '');
  if (history.length === 0) lines.push('- 暂无审核记录');
  for (const entry of history) {
    lines.push(`- ${cell(entry.created_at)} · ${cell(entry.reviewer)} · ${cell(entry.decision)} · ${cell(entry.comment)} · 用例 ${(entry.affected_case_ids ?? []).map((id) => cell(id)).join('、')}`);
  }
  lines.push('', '## 结果登记', '');
  if (results.length === 0) lines.push('- 暂无结果记录');
  for (const result of results) {
    const evidence = Array.isArray(result.evidence_ids) ? result.evidence_ids.map((id) => cell(id)).join('、') : '';
    lines.push(`- ${cell(result.created_at)} · 用例 ${cell(result.case_id)} · ${cell(result.decision)} · ${cell(result.comment)}${evidence ? ` · 证据 ${evidence}` : ''}`);
  }
  lines.push(
    '',
    '## 缺口报告',
    '',
    `- 状态：${reasons.length ? 'BLOCKED' : 'PASS'}`,
    ...(reasons.length ? [`- 阻塞原因：${reasons.map((reason) => cell(reason)).join('、')}`] : []),
    '',
    '## TAPD',
    '',
    ...(Object.keys(run?.tapdCases ?? {}).length
      ? [
        '| 用例 | 状态 | TAPD ID |',
        '| --- | --- | --- |',
        ...Object.entries(run.tapdCases).map(
          ([caseId, value]) => `| ${cell(caseId)} | ${cell(value?.status)} | ${cell(value?.tapdId ?? value?.error ?? '')} |`,
        ),
      ]
      : ['- 尚未创建测试用例。']),
    '',
    '## M0 交接',
    '',
    `- 状态：${cell(handoff?.status ?? '未生成')}`,
    ...(unresolved.length ? [`- 待补齐绑定：${unresolved.map((item) => cell(item)).join('、')}`] : []),
    '',
    '---',
    '',
    `生成时间：${new Date().toISOString()} · 蔡龙 M1 自动维护`,
    '',
  );
  return lines.join('\n');
}

export function renderLedgerDoc({ projectName, entries } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const lines = [
    `# M1 分析台账｜${clip(projectName, 60) || '未分组'}`,
    '',
    '> 由蔡龙 M1 自动维护；每行一次分析，详情见文档链接。',
    '',
    '| 分析 | 状态 | 用例 | 已通过 | 文档 | 更新时间 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of list) {
    const doc = typeof entry.docUrl === 'string' && entry.docUrl !== ''
      ? `[打开](${entry.docUrl})`
      : '—';
    lines.push(`| ${cell(entry.runId)} | ${cell(entry.status)} | ${Number(entry.cases) || 0} | ${Number(entry.approved) || 0} | ${doc} | ${cell(entry.updatedAt ?? '')} |`);
  }
  lines.push('', `生成时间：${new Date().toISOString()} · 蔡龙 M1 自动维护`, '');
  return lines.join('\n');
}

export function createM1Doc({ settings, dir, lark, clock = () => Date.now(), log = null } = {}) {
  const enabled = settings?.enabled === true
    && typeof lark?.createDocument === 'function'
    && typeof lark?.updateDocument === 'function'
    && typeof lark?.searchDocuments === 'function';
  const folderToken = typeof settings?.folderToken === 'string' ? settings.folderToken : '';
  const ledgerName = typeof settings?.ledgerTitle === 'string' && settings.ledgerTitle !== ''
    ? settings.ledgerTitle
    : 'M1 分析台账';
  const ledgerFile = join(dir, 'ledger-docs.json');

  function logLine(level, message) {
    const write = log?.[level] ?? log?.warn ?? log?.info;
    if (typeof write !== 'function') return;
    try {
      write.call(log, message);
    } catch {
      // A broken logger must not cost a document step.
    }
  }

  async function findDoc(title) {
    try {
      const results = await lark.searchDocuments({ query: title, pageSize: 10 });
      return results.find((item) => item.title === title);
    } catch (error) {
      logLine('warn', `m1 doc search failed: ${error?.message ?? 'M1_DOC_SEARCH'}`);
      return undefined;
    }
  }

  async function createDoc({ title, content }) {
    if (!enabled) return { status: 'disabled', title };
    try {
      const created = await lark.createDocument({ title, content, folderToken });
      if (created?.documentId && created?.url) {
        return { status: 'ready', token: created.documentId, url: created.url, title };
      }
    } catch (error) {
      logLine('warn', `m1 doc create unknown: ${error?.message ?? 'M1_DOC_CREATE'}`);
    }
    const found = await findDoc(title);
    if (found !== undefined) {
      return { status: 'ready', token: found.token, url: found.url, title, recovered: true };
    }
    return { status: 'unknown', title };
  }

  async function updateDoc({ token, content }) {
    if (!enabled) return { status: 'disabled' };
    if (typeof token !== 'string' || token === '') return { status: 'unknown' };
    try {
      await lark.updateDocument({ doc: token, content });
      return { status: 'ready' };
    } catch (error) {
      logLine('warn', `m1 doc update failed: ${error?.message ?? 'M1_DOC_UPDATE'}`);
      return { status: 'stale' };
    }
  }

  function loadLedger() {
    let raw;
    try {
      raw = readFileSync(ledgerFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, projects: {} };
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      return parsed && parsed.version === 1 && parsed.projects && typeof parsed.projects === 'object'
        ? parsed
        : { version: 1, projects: {} };
    } catch {
      return { version: 1, projects: {} };
    }
  }

  function saveLedger(ledger) {
    mkdirSync(dirname(ledgerFile), { recursive: true });
    const tmp = `${ledgerFile}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(ledger, null, 2));
      renameSync(tmp, ledgerFile);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // best effort
      }
      throw error;
    }
  }

  async function upsertLedger({ projectId, projectName, entry } = {}) {
    if (!enabled) return undefined;
    const key = typeof projectId === 'string' && projectId !== '' ? projectId : 'default';
    const ledger = loadLedger();
    const record = ledger.projects[key] ?? {
      title: `${ledgerName}｜${projectName || '未分组'}`,
      token: '',
      url: '',
      status: '',
      entries: [],
    };
    const entries = (Array.isArray(record.entries) ? record.entries : [])
      .filter((item) => item.runId !== entry?.runId);
    entries.push({ ...entry, updatedAt: new Date(clock()).toISOString() });
    record.entries = entries.slice(-200);
    const content = renderLedgerDoc({ projectName: projectName || '未分组', entries: record.entries });

    if (record.status === 'unknown') {
      // Unknown means a document may exist; creating again would duplicate it.
    } else if (record.token === '') {
      const created = await createDoc({ title: record.title, content });
      record.status = created.status;
      record.token = created.token ?? '';
      record.url = created.url ?? '';
    } else {
      const updated = await updateDoc({ token: record.token, content });
      record.status = updated.status;
    }

    ledger.projects[key] = record;
    saveLedger(ledger);
    return record;
  }

  return { createDoc, updateDoc, upsertLedger };
}
