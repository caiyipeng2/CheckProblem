import test from 'node:test';
import assert from 'node:assert/strict';
import {
  M1_CAPABILITIES,
  M1_CLI_COMMANDS,
  missingCapabilities,
  validateCapabilities,
} from '../src/m1-capabilities.js';

test('the command list is the exact M1 CLI surface', () => {
  assert.deepEqual(M1_CLI_COMMANDS, [
    'extract-document-m1',
    'analyze-document-m1',
    'analyze-m1',
    'import-m1',
    'review-m1',
    'record-m1-result',
    'report-m1-gaps',
    'promote-m1',
    'describe-media',
  ]);
});

test('every M1 command has a bot entry point and a test mapping', () => {
  assert.deepEqual(missingCapabilities(), []);

  for (const row of M1_CAPABILITIES) {
    assert.equal(typeof row.id, 'string');
    assert.ok(row.id.length > 0);
    assert.ok(M1_CLI_COMMANDS.includes(row.command), row.command);
    assert.ok(typeof row.entry === 'string' && row.entry.length > 0, row.command);
    assert.ok(Array.isArray(row.actions), row.command);
    assert.ok(typeof row.test === 'string' && row.test.endsWith('.test.js'), row.command);
  }
});

test('missing command coverage is reported', () => {
  assert.deepEqual(missingCapabilities(M1_CAPABILITIES.slice(0, 2)), [
    'analyze-m1',
    'import-m1',
    'review-m1',
    'record-m1-result',
    'report-m1-gaps',
    'promote-m1',
    'describe-media',
  ]);
});

test('unwired commands are marked instead of claiming a bot entry', () => {
  const planned = M1_CAPABILITIES.filter((row) => row.wired === false);

  assert.deepEqual(planned.map((row) => row.command), ['analyze-m1', 'import-m1']);
  assert.deepEqual(planned.flatMap((row) => row.actions), []);
});

test('duplicate, unknown and incomplete rows are reported', () => {
  const rows = [
    { ...M1_CAPABILITIES[0] },
    { ...M1_CAPABILITIES[1], id: M1_CAPABILITIES[0].id },
    { ...M1_CAPABILITIES[2], command: 'not-a-command' },
    { ...M1_CAPABILITIES[3], entry: '' },
  ];
  const commands = M1_CLI_COMMANDS;

  const problems = validateCapabilities(rows, commands);

  assert.ok(problems.some((problem) => problem.includes('duplicate id')), problems.join('\n'));
  assert.ok(problems.some((problem) => problem.includes('not-a-command')), problems.join('\n'));
  assert.ok(problems.some((problem) => problem.includes('entry')), problems.join('\n'));
  assert.ok(problems.some((problem) => problem.includes('analyze-m1')), problems.join('\n'));
});

test('the shipped capability table is self-consistent', () => {
  assert.deepEqual(validateCapabilities(), []);
});
