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
  'describe-media',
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
    entry: 'M1规则分析（未接入）',
    actions: [],
    test: 'test/m1-bridge.test.js',
    wired: false,
  },
  {
    id: 'import',
    command: 'import-m1',
    entry: 'M1导入（未接入）',
    actions: [],
    test: 'test/m1-bridge.test.js',
    wired: false,
  },
  {
    id: 'review',
    command: 'review-m1',
    entry: '卡片 [通过]/[打回]/[拒绝]',
    actions: ['approve', 'changes_requested', 'reject'],
    test: 'test/m1-requests.test.js',
  },
  {
    id: 'record-result',
    command: 'record-m1-result',
    entry: '卡片 [登记结果]',
    actions: ['result'],
    test: 'test/m1-requests.test.js',
  },
  {
    id: 'report-gaps',
    command: 'report-m1-gaps',
    entry: '卡片 [缺口报告]',
    actions: ['gaps', 'export'],
    test: 'test/m1-requests.test.js',
  },
  {
    id: 'promote-m0',
    command: 'promote-m1',
    entry: '卡片 [M0交接]',
    actions: ['handoff'],
    test: 'test/m1-requests.test.js',
  },
  {
    id: 'media-describe',
    command: 'describe-media',
    entry: '文档内嵌视频自动抽帧描述',
    actions: ['video'],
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
    if (row.wired === false && Array.isArray(row.actions) && row.actions.length > 0) {
      problems.push(`row ${String(row.id)} is marked unwired but lists actions`);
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
