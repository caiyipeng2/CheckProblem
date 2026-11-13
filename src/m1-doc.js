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
const RUN_STATUS_LABELS = {
  created: '排队中',
  extracted: '已抽取',
  drafted: '待审核',
  reviewing: '审核中',
  result_recorded: '结果已登记',
  extract_failed: '抽取失败',
  analysis_failed: '分析失败',
  duplicate: '重复文档',
};
const SEVERITY_LABELS = { high: '高', medium: '中', low: '低' };
const CATEGORY_LABELS = { normal: '正向', boundary: '边界', exception: '异常' };
const RESULT_LABELS = { PASS: '通过', FAIL: '失败', BLOCKED: '阻塞' };
const GAP_REASON_LABELS = {
  no_planned_cases: '尚未生成用例',
  unreviewed_cases: '还有用例未审核',
  uncovered_source_sections: '部分原文段落未被测试点覆盖',
  requirements_without_testpoints: '部分需求没有对应测试点',
  risks_without_cases: '部分风险没有对应用例',
  unconfirmed_defects: '还有缺陷未确认',
  unexecuted_cases: '还有用例未执行',
  blocked_results: '存在阻塞的测试结果',
};
const TAPD_STATUS_LABELS = { sending: '创建中', done: '已创建', unknown: '待确认', failed: '创建失败' };

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function cleanName(value) {
  return clip(String(value ?? '')
    .replace(/^#+\s*/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim(), 60);
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function timeLabel(value) {
  const formatted = formatTime(value);
  return formatted !== '' ? formatted : clip(value, 20);
}

function documentName(run) {
  return cleanName(run?.source?.title) || cleanName(run?.file?.fileName) || '未命名文档';
}

function reviewLabel(value) {
  const key = String(value ?? '').toUpperCase();
  return REVIEW_LABELS[key] ?? clip(value, 20);
}

function runStatusLabel(value) {
  return RUN_STATUS_LABELS[value] ?? (clip(value, 20) || '未知');
}

function cell(value) {
  return clip(value, 300).replace(/\|/g, '\|').replace(/\r?\n/g, ' ');
}

const OPENING = new Set(['「', '『', '（', '(', '“']);
const CLOSING = new Set(['」', '』', '）', ')', '”']);

// Split prose into clauses so long paragraphs become readable numbered lines.
// Punctuation inside brackets or quotes never ends a clause.
export function splitClauses(value) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (const character of String(value ?? '')) {
    if (OPENING.has(character)) depth += 1;
    if (CLOSING.has(character)) depth = Math.max(0, depth - 1);
    if (depth === 0 && (character === '；' || character === ';' || character === '。' || character === '\n' || character === '\r')) {
      const part = current.trim();
      if (part !== '') parts.push(part);
      current = '';
      continue;
    }
    current += character;
  }
  const tail = current.trim();
  if (tail !== '') parts.push(tail);
  return parts;
}

function pushClauses(lines, value) {
  const clauses = splitClauses(value);
  if (clauses.length === 0) {
    lines.push('（暂无说明）');
  } else if (clauses.length === 1) {
    lines.push(clip(clauses[0], 300));
  } else {
    clauses.forEach((clause, index) => lines.push(`${index + 1}. ${clip(clause, 300)}`));
  }
}

export function analysisDocTitle({ fileName, at = Date.now() } = {}) {
  const name = cleanName(fileName) || '未命名文件';
  return `M1 需求分析｜${name}｜${formatTime(at)}`;
}

export function renderAnalysisDoc({ run, analysis, gap, now = Date.now() } = {}) {
  const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
  const requirements = Array.isArray(analysis?.requirements) ? analysis.requirements : [];
  const risks = Array.isArray(analysis?.risks) ? analysis.risks : [];
  const testpoints = Array.isArray(analysis?.testpoints) ? analysis.testpoints : [];
  const results = Array.isArray(analysis?.result_history) ? analysis.result_history : [];
  const history = Array.isArray(analysis?.review?.history) ? analysis.review.history : [];
  const reasons = Array.isArray(gap?.blocked_reason) ? gap.blocked_reason : [];
  const approved = cases.filter((item) => item.review_status === 'APPROVED').length;
  const caseNumber = new Map(cases.map((item, index) => [item.case_id, index + 1]));

  const lines = [
    `# 需求分析｜${documentName(run)}`,
    '',
    '> 由蔡龙 M1 自动维护，勿直接编辑正文；批注请用评论。',
    '',
    `- 来源文件：${documentName(run)}`,
    `- 当前状态：${runStatusLabel(run?.status)}`,
    `- 用例：${cases.length} 条（已通过 ${approved} 条）`,
    '',
    '## 需求',
    '',
  ];
  if (requirements.length === 0) lines.push('暂无需求条目', '');
  requirements.forEach((item, index) => {
    lines.push(`### ${index + 1}. ${cell(item.title)}`, '');
    pushClauses(lines, item.rule);
    lines.push('');
  });
  lines.push('## 风险', '');
  if (risks.length === 0) lines.push('暂无风险条目', '');
  risks.forEach((item, index) => {
    const severity = SEVERITY_LABELS[item.severity] ?? clip(item.severity, 10);
    lines.push(`### ${index + 1}. ${severity !== '' ? `${severity}风险` : '风险'}`, '');
    pushClauses(lines, item.description);
    lines.push('');
  });
  lines.push('', '## 测试点', '', '| 序号 | 测试点 | 类型 |', '| --- | --- | --- |');
  if (testpoints.length === 0) lines.push('| — | 暂无测试点 | — |');
  testpoints.forEach((item, index) => {
    lines.push(`| ${index + 1} | ${cell(item.title)} | ${cell(CATEGORY_LABELS[item.category] ?? item.category)} |`);
  });
  lines.push('', '## 用例', '', '| 序号 | 用例 | 优先级 | 审核状态 |', '| --- | --- | --- | --- |');
  if (cases.length === 0) lines.push('| — | 暂无用例 | — | — |');
  cases.forEach((item, index) => {
    lines.push(`| ${index + 1} | ${cell(item.title)} | ${cell(item.priority ?? '')} | ${reviewLabel(item.review_status)} |`);
  });
  lines.push('', '## 用例明细', '');
  cases.forEach((item, index) => {
    lines.push(`### ${index + 1}. ${cell(item.title)}`, '');
    lines.push(`- 审核状态：${reviewLabel(item.review_status)}`);
    if (typeof item.priority === 'string' && item.priority !== '') lines.push(`- 优先级：${cell(item.priority)}`);
    const preconditions = Array.isArray(item.preconditions) ? item.preconditions : [];
    if (preconditions.length === 0) {
      lines.push('- 前置条件：无');
    } else if (preconditions.length === 1) {
      lines.push(`- 前置条件：${clip(preconditions[0], 300)}`);
    } else {
      lines.push('- 前置条件：');
      preconditions.forEach((condition, conditionIndex) => lines.push(`  ${conditionIndex + 1}. ${clip(condition, 300)}`));
    }
    const steps = Array.isArray(item.steps) ? item.steps : [];
    if (steps.length === 0) {
      lines.push('- 操作步骤：无');
    } else {
      lines.push('- 操作步骤：');
      steps.forEach((step, stepIndex) => lines.push(`  ${stepIndex + 1}. ${clip(step, 300)}`));
    }
    const assertions = Array.isArray(item.expectation?.assertions) ? item.expectation.assertions : [];
    if (assertions.length === 0) {
      lines.push('- 预期结果：无');
    } else {
      lines.push('- 预期结果：');
      assertions.forEach((assertion, assertionIndex) => {
        const description = clip(assertion.description, 120);
        const expected = clip(assertion.expected, 300);
        lines.push(`  ${assertionIndex + 1}. ${description}${expected ? `：${expected}` : ''}`);
      });
    }
    lines.push('');
  });
  if (history.length > 0) {
    lines.push('## 审核历史', '');
    for (const entry of history) {
      const time = timeLabel(entry.created_at);
      const affected = (Array.isArray(entry.affected_case_ids) ? entry.affected_case_ids : [])
        .map((id) => caseNumber.get(id))
        .filter((number) => number !== undefined)
        .join('、');
      const parts = [
        time,
        reviewLabel(entry.decision),
        entry.comment ? `备注：${cell(entry.comment)}` : '',
        affected ? `涉及用例：${affected}` : '',
      ].filter((part) => part !== '');
      lines.push(`- ${parts.join(' · ')}`);
    }
    lines.push('');
  }
  if (results.length > 0) {
    lines.push('## 结果登记', '');
    for (const result of results) {
      const number = caseNumber.get(result.case_id);
      const parts = [
        timeLabel(result.created_at),
        number === undefined ? '' : `用例 ${number}`,
        RESULT_LABELS[result.decision] ?? cell(result.decision),
        result.comment ? cell(result.comment) : '',
      ].filter((part) => part !== '');
      lines.push(`- ${parts.join(' · ')}`);
    }
    lines.push('');
  }
  if (gap !== undefined && gap !== null) {
    lines.push('## 缺口报告', '');
    if (reasons.length === 0) {
      lines.push('- 状态：无缺口');
    } else {
      lines.push('- 状态：存在缺口');
      lines.push(`- 待补齐：${reasons.map((reason) => cell(GAP_REASON_LABELS[reason] ?? reason)).join('、')}`);
    }
    lines.push('');
  }
  if (Object.keys(run?.tapdCases ?? {}).length) {
    lines.push('## TAPD 用例', '', '| 序号 | 用例 | 状态 | TAPD 用例 |', '| --- | --- | --- | --- |');
    for (const [caseId, value] of Object.entries(run.tapdCases)) {
      const number = caseNumber.get(caseId);
      if (number === undefined) continue;
      const status = TAPD_STATUS_LABELS[value?.status] ?? cell(value?.status);
      lines.push(`| ${number} | ${cell(cases[number - 1]?.title)} | ${status} | ${cell(value?.tapdId ?? '') || '—'} |`);
    }
    lines.push('');
  }
  lines.push('---', '', `生成时间：${formatTime(now)} · 蔡龙 M1 自动维护`, '');
  return lines.join('\n');
}

export function renderLedgerDoc({ projectName, entries } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const lines = [
    `# M1 分析台账｜${clip(projectName, 60) || '未分组'}`,
    '',
    '> 由蔡龙 M1 自动维护；每行一次分析，详情见文档链接。',
    '',
    '| 序号 | 需求文档 | 状态 | 用例 | 已通过 | 文档 | 更新时间 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  list.forEach((entry, index) => {
    const doc = typeof entry.docUrl === 'string' && entry.docUrl !== ''
      ? `[打开](${entry.docUrl})`
      : '—';
    const name = cleanName(entry.name) || '未命名文档';
    const time = timeLabel(entry.updatedAt) || '—';
    lines.push(`| ${index + 1} | ${cell(name)} | ${runStatusLabel(entry.status)} | ${Number(entry.cases) || 0} | ${Number(entry.approved) || 0} | ${doc} | ${cell(time)} |`);
  });
  lines.push('', `生成时间：${formatTime(Date.now())} · 蔡龙 M1 自动维护`, '');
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
