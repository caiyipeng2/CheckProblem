// The M1 completeness matrix: every CLI subcommand the Python package exposes
// must have a bot entry point and a test. Step 2+ adds the actual card actions;
// this table is what the coverage test and the startup self-check read.

export const M1_CLI_COMMANDS = [
  'extract-document-m1',
  'analyze-document-m1',
  'analyze-m1',
  'import-m1',
  'review-m1',
  'record-m1-result',
  'report-m1-gaps',
  'promote-m1',
];

export const M1_CAPABILITIES = [
  {
    id: 'extract-document',
    command: 'extract-document-m1',
    entry: 'M1提取 + 文件',
    actions: ['extract'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'analyze-document',
    command: 'analyze-document-m1',
    entry: 'M1分析 + 文件',
    actions: ['analyze'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'analyze-rules',
    command: 'analyze-m1',
    entry: 'M1规则分析',
    actions: ['analyze_rules'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'import',
    command: 'import-m1',
    entry: 'M1导入',
    actions: ['import'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'review',
    command: 'review-m1',
    entry: '卡片 [通过]/[打回]/[拒绝]',
    actions: ['review_approve', 'review_changes_requested', 'review_reject'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'record-result',
    command: 'record-m1-result',
    entry: '卡片 [登记结果]',
    actions: ['record_result'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'report-gaps',
    command: 'report-m1-gaps',
    entry: '卡片 [缺口报告]',
    actions: ['report_gaps', 'sync_tapd_defects'],
    test: 'test/m1-bridge.test.js',
  },
  {
    id: 'promote-m0',
    command: 'promote-m1',
    entry: '卡片 [M0交接] / M1绑定',
    actions: ['promote', 'bind_handoff'],
    test: 'test/m1-bridge.test.js',
  },
];

export function missingCapabilities(rows = M1_CAPABILITIES, commands = M1_CLI_COMMANDS) {
  const covered = new Set(rows.map((row) => row.command));
  return commands.filter((command) => !covered.has(command));
}

export function validateCapabilities(rows = M1_CAPABILITIES, commands = M1_CLI_COMMANDS) {
  const problems = [];
  const ids = new Set();
  const seen = new Set();

  for (const row of rows) {
    if (typeof row.id !== 'string' || row.id === '') {
      problems.push(`row ${String(row.command)} has no id`);
    } else if (ids.has(row.id)) {
      problems.push(`duplicate id: ${row.id}`);
    } else {
      ids.add(row.id);
    }

    if (!commands.includes(row.command)) {
      problems.push(`unknown command: ${String(row.command)}`);
    } else if (seen.has(row.command)) {
      problems.push(`duplicate command: ${row.command}`);
    }
    seen.add(row.command);

    if (typeof row.entry !== 'string' || row.entry === '') {
      problems.push(`row ${String(row.id)} has no entry`);
    }
    if (!Array.isArray(row.actions)) {
      problems.push(`row ${String(row.id)} has no actions array`);
    }
    if (typeof row.test !== 'string' || !row.test.endsWith('.test.js')) {
      problems.push(`row ${String(row.id)} has no test mapping`);
    }
  }

  for (const command of missingCapabilities(rows, commands)) {
    problems.push(`missing capability for command: ${command}`);
  }
  return problems;
}
