import test from 'node:test';
import assert from 'node:assert/strict';
import { delimiter, join } from 'node:path';
import { createM1Bridge } from '../src/m1-bridge.js';

const PYTHON = {
  executable: 'python',
  packageRoot: 'E:/Ai-Test-Agent',
  providerConfig: 'C:/secret/m1-provider.json',
  timeoutMs: 300_000,
  extractTimeoutMs: 120_000,
};

function harness({ result = { code: 0, stdout: '', stderr: '' }, files = {} } = {}) {
  const calls = [];
  const logs = [];
  const bridge = createM1Bridge({
    python: PYTHON,
    log: { info: (message) => logs.push(message) },
    runImpl: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return result;
    },
    readFile: (path) => {
      if (Object.hasOwn(files, path)) return files[path];
      const error = new Error(`missing ${path}`);
      error.code = 'ENOENT';
      throw error;
    },
  });
  return { bridge, calls, logs };
}

function argsOf(call) {
  return call.args;
}

const outputFile = (name) => join('tmp', `${name}.json`);

test('extractDocument runs python -m from the package root with src on PYTHONPATH', async () => {
  const { bridge, calls } = harness();

  const result = await bridge.extractDocument({ input: 'doc.docx', outputDir: 'out' });

  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'python');
  assert.deepEqual(argsOf(calls[0]), ['-m', 'ai_test_agent', 'extract-document-m1', 'doc.docx', '--output-dir', 'out']);
  assert.equal(calls[0].options.cwd, PYTHON.packageRoot);
  assert.equal(calls[0].options.env.PYTHONPATH.split(delimiter)[0], join(PYTHON.packageRoot, 'src'));
  assert.equal(calls[0].options.timeoutMs, PYTHON.extractTimeoutMs);
});

test('a configured apiKeyFile is handed to python as M1_MODEL_API_KEY', async () => {
  const calls = [];
  const bridge = createM1Bridge({
    python: { ...PYTHON, apiKeyFile: 'C:/secret/deepseek.key' },
    runImpl: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return { code: 0, stdout: '', stderr: '' };
    },
    readFile: (path) => {
      if (path === 'C:/secret/deepseek.key') return 'key：sk-test\n';
      throw new Error(`missing ${path}`);
    },
  });

  await bridge.extractDocument({ input: 'doc.docx', outputDir: 'out' });

  assert.equal(calls[0].options.env.M1_MODEL_API_KEY, 'sk-test');
  assert.equal(calls[0].options.env.PYTHONPATH.split(delimiter)[0], join(PYTHON.packageRoot, 'src'));
});

test('analyzeDocument requires an explicit allow-model flag', async () => {
  const { bridge, calls } = harness();

  await bridge.analyzeDocument({ input: 'doc.docx', outputDir: 'out' });
  await bridge.analyzeDocument({ input: 'doc.docx', outputDir: 'out', allowModel: true });

  assert.equal(argsOf(calls[0]).includes('--allow-model'), false);
  assert.deepEqual(argsOf(calls[0]), [
    '-m', 'ai_test_agent', 'analyze-document-m1', 'doc.docx', '--output-dir', 'out',
    '--provider-config', PYTHON.providerConfig,
  ]);
  assert.equal(argsOf(calls[1]).includes('--allow-model'), true);
  assert.equal(calls[0].options.timeoutMs, PYTHON.timeoutMs);
});

test('file-output commands map their positionals and return parsed JSON', async () => {
  const out = outputFile('review');
  const { bridge, calls } = harness({
    files: { [outputFile('analysis')]: '{"analysis_id":"a1"}', [out]: '{"status":"PASS"}' },
  });

  const analysis = await bridge.analyzeRules({ input: 'in.json', output: outputFile('analysis') });
  const imported = await bridge.importM1({ input: 'import.json', output: out });
  const reviewed = await bridge.reviewM1({
    input: 'analysis.json',
    output: out,
    reviewer: 'ou_reviewer',
    decision: 'approved',
    comment: 'looks good',
  });
  const recorded = await bridge.recordResult({ analysis: 'analysis.json', result: 'result.json', output: out });
  const promoted = await bridge.promoteM1({ input: 'analysis.json', output: out });

  assert.deepEqual(analysis.json, { analysis_id: 'a1' });
  assert.deepEqual(imported.json, { status: 'PASS' });
  assert.deepEqual(reviewed.json, { status: 'PASS' });
  assert.equal(recorded.ok, true);
  assert.equal(promoted.ok, true);
  assert.deepEqual(argsOf(calls[0]), ['-m', 'ai_test_agent', 'analyze-m1', 'in.json', '--output', outputFile('analysis')]);
  assert.deepEqual(argsOf(calls[1]).slice(2), ['import-m1', 'import.json', '--output', out]);
  assert.deepEqual(argsOf(calls[2]).slice(2), [
    'review-m1', 'analysis.json', '--output', out,
    '--reviewer', 'ou_reviewer', '--decision', 'approved', '--comment', 'looks good',
  ]);
  assert.deepEqual(argsOf(calls[3]).slice(2), ['record-m1-result', 'analysis.json', 'result.json', '--output', out]);
  assert.deepEqual(argsOf(calls[4]).slice(2), ['promote-m1', 'analysis.json', '--output', out]);
});

test('reportGaps passes historical defects only when provided', async () => {
  const out = outputFile('gaps');
  const { bridge, calls } = harness({ files: { [out]: '{"blocked_reason":""}' } });

  await bridge.reportGaps({ input: 'analysis.json', output: out });
  await bridge.reportGaps({ input: 'analysis.json', defects: 'defects.json', output: out });

  assert.deepEqual(argsOf(calls[0]).slice(2), ['report-m1-gaps', 'analysis.json', '--output', out]);
  assert.deepEqual(argsOf(calls[1]).slice(2), [
    'report-m1-gaps', 'analysis.json', '--defects', 'defects.json', '--output', out,
  ]);
});

test('unknown review decisions are refused before any process starts', async () => {
  const { bridge, calls } = harness();

  await assert.rejects(
    () => bridge.reviewM1({ input: 'a.json', output: 'o.json', reviewer: 'ou_r', decision: 'lgtm', comment: 'x' }),
    /M1_DECISION_INVALID/,
  );
  assert.equal(calls.length, 0);
});

test('timeout, spawn failure and nonzero exit map to fixed codes', async () => {
  for (const [code, expected] of [[124, 'M1_TIMEOUT'], [127, 'M1_SPAWN_FAILED'], [2, 'M1_EXIT']]) {
    const { bridge } = harness({ result: { code, stdout: 'secret-output', stderr: 'secret-error' } });

    const result = await bridge.extractDocument({ input: 'doc.docx', outputDir: 'out' });

    assert.deepEqual(result, { ok: false, code: expected, exitCode: code });
  }
});

test('an unreadable or invalid output file is reported without leaking contents', async () => {
  const missing = harness();
  assert.deepEqual(
    await missing.bridge.analyzeRules({ input: 'in.json', output: 'missing.json' }),
    { ok: false, code: 'M1_OUTPUT_UNREADABLE' },
  );

  const invalid = harness({ files: { 'bad.json': '{' } });
  assert.deepEqual(
    await invalid.bridge.analyzeRules({ input: 'in.json', output: 'bad.json' }),
    { ok: false, code: 'M1_OUTPUT_INVALID' },
  );
});

test('logs carry the command and exit code but never child output', async () => {
  const { bridge, logs } = harness({ result: { code: 3, stdout: 'secret-output', stderr: 'secret-error' } });

  await bridge.extractDocument({ input: 'doc.docx', outputDir: 'out' });

  assert.deepEqual(logs, ['m1-bridge: extract-document-m1 exit 3']);
  assert.equal(logs.join('\n').includes('secret'), false);
});

test('reviewM1 can target explicit case ids', async () => {
  const out = outputFile('review');
  const { bridge, calls } = harness({ files: { [out]: '{"status":"PASS"}' } });

  await bridge.reviewM1({
    input: 'a.json',
    output: out,
    reviewer: 'ou_r',
    decision: 'approved',
    comment: 'ok',
    caseIds: ['case-1', 'case-2'],
  });

  assert.deepEqual(argsOf(calls[0]).slice(2), [
    'review-m1', 'a.json', '--output', out,
    '--reviewer', 'ou_r', '--decision', 'approved', '--comment', 'ok',
    '--case-id', 'case-1', '--case-id', 'case-2',
  ]);
});

test('an unsafe case id is rejected before any process starts', async () => {
  const { bridge, calls } = harness();

  await assert.rejects(
    () => bridge.reviewM1({
      input: 'a.json',
      output: 'o.json',
      reviewer: 'ou_r',
      decision: 'approved',
      comment: 'ok',
      caseIds: ['case-1; rm -rf /'],
    }),
    /M1_CASE_ID_INVALID/,
  );
  assert.equal(calls.length, 0);
});

test('reportGaps accepts the BLOCKED exit code and still returns the report', async () => {
  const out = outputFile('gaps');
  const report = { blocked_reason: ['unreviewed_cases'] };
  const { bridge } = harness({
    result: { code: 2, stdout: '', stderr: '' },
    files: { [out]: JSON.stringify(report) },
  });

  const generated = await bridge.reportGaps({ input: 'analysis.json', output: out });

  assert.deepEqual(generated, { ok: true, json: report, exitCode: 2 });
});

test('a nonzero exit without an output file is still a failure', async () => {
  const { bridge } = harness({ result: { code: 2, stdout: '', stderr: '' } });

  assert.deepEqual(
    await bridge.reportGaps({ input: 'analysis.json', output: 'missing.json' }),
    { ok: false, code: 'M1_OUTPUT_UNREADABLE' },
  );
});

test('extractAsset runs the asset script and returns parsed JSON', async () => {
  const out = outputFile('asset');
  const { bridge, calls } = harness({ files: { [out]: '{"ok":true,"rows":[["a"]]}' } });

  const result = await bridge.extractAsset({
    script: 'C:/repo/scripts/m1-asset-extract.py',
    file: 'C:/tmp/a.xlsx',
    kind: 'xlsx',
    output: out,
  });

  assert.deepEqual(result, { ok: true, json: { ok: true, rows: [['a']] } });
  assert.deepEqual(argsOf(calls[0]), [
    'C:/repo/scripts/m1-asset-extract.py', 'C:/tmp/a.xlsx', '--kind', 'xlsx', '--output', out,
  ]);
  assert.equal(calls[0].options.cwd, 'C:/repo/scripts');
  assert.equal(calls[0].options.timeoutMs, PYTHON.extractTimeoutMs);
});

test('extractAsset maps timeout and unreadable output to fixed codes', async () => {
  const timedOut = harness({ result: { code: 124, stdout: '', stderr: '' } });
  assert.deepEqual(
    await timedOut.bridge.extractAsset({ script: 's.py', file: 'f', kind: 'pdf', output: 'missing.json' }),
    { ok: false, code: 'M1_TIMEOUT', exitCode: 124 },
  );

  const missing = harness();
  assert.deepEqual(
    await missing.bridge.extractAsset({ script: 's.py', file: 'f', kind: 'pdf', output: 'missing.json' }),
    { ok: false, code: 'M1_OUTPUT_UNREADABLE' },
  );
});

test('describeMedia calls the M1 media command with the configured provider', async () => {
  const out = outputFile('media');
  const { bridge, calls } = harness({ files: { [out]: '{"summary":"s","scenes":[]}' } });

  const result = await bridge.describeMedia({ frames: 'C:/frames', output: out });

  assert.deepEqual(result, { ok: true, json: { summary: 's', scenes: [] } });
  assert.deepEqual(argsOf(calls[0]).slice(2), [
    'describe-media',
    '--frames', 'C:/frames',
    '--output', out,
    '--provider-config', PYTHON.providerConfig,
    '--allow-model',
  ]);
});

test('describeMedia prefers the media provider configuration when present', async () => {
  const out = outputFile('media');
  const calls = [];
  const bridge = createM1Bridge({
    python: { ...PYTHON, mediaProviderConfig: 'C:/secret/media-provider.json' },
    runImpl: async (cmd, args, options) => { calls.push({ cmd, args, options }); return { code: 0, stdout: '', stderr: '' }; },
    readFile: () => '{"summary":"s","scenes":[{"frame":1,"description":"x"}]}',
  });

  await bridge.describeMedia({ frames: 'C:/frames', output: out });

  assert.equal(argsOf(calls[0])[argsOf(calls[0]).indexOf('--provider-config') + 1], 'C:/secret/media-provider.json');
});

test('analyzeDocument accepts exit 2 so a blocked-with-gaps run can be read', async () => {
  const { bridge } = harness({ result: { code: 2, stdout: '', stderr: '' } });

  const result = await bridge.analyzeDocument({ input: 'doc.md', outputDir: 'out', allowModel: true });

  assert.deepEqual(result, { ok: true });
});
