import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openM1Store } from '../src/m1-store.js';

function tmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-m1-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ledgerFile(t) {
  return join(tmpDir(t), 'state', 'm1', 'ledger.json');
}

const RUN = {
  chatId: 'oc_chat',
  messageId: 'om_trigger',
  initiator: 'ou_initiator',
  projectId: 'weapon',
};

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.message;
  }
  assert.fail('expected the operation to be rejected');
}

test('a missing ledger starts empty', (t) => {
  const store = openM1Store(ledgerFile(t));

  assert.deepEqual(store.list(), []);
});

test('create assigns a run id, status and revision, and persists across reopen', (t) => {
  const file = ledgerFile(t);
  const store = openM1Store(file, { uuid: () => 'run-1', now: () => '2026-11-12T00:00:00.000Z' });

  const run = store.create({ ...RUN, analysisId: 'analysis-1' });

  assert.equal(run.runId, 'run-1');
  assert.equal(run.analysisId, 'analysis-1');
  assert.equal(run.status, 'created');
  assert.equal(run.revision, 0);
  assert.equal(run.createdAt, '2026-11-12T00:00:00.000Z');
  assert.equal(run.updatedAt, run.createdAt);

  const reopened = openM1Store(file);
  assert.deepEqual(reopened.get('run-1'), run);
});

test('update bumps revision, stamps updatedAt and persists the mutation', (t) => {
  const file = ledgerFile(t);
  const times = ['2026-11-12T00:00:00.000Z', '2026-11-12T00:05:00.000Z'];
  const store = openM1Store(file, { now: () => times.shift() });
  store.create({ ...RUN, runId: 'run-1' });

  const updated = store.update('run-1', (run) => {
    run.status = 'extracted';
    run.doc = { token: 'doccn', url: 'https://example.com/docx/doccn' };
  });

  assert.equal(updated.status, 'extracted');
  assert.equal(updated.revision, 1);
  assert.equal(updated.updatedAt, '2026-11-12T00:05:00.000Z');
  assert.equal(openM1Store(file).get('run-1').revision, 1);
});

test('updating an unknown run is rejected', (t) => {
  const store = openM1Store(ledgerFile(t));

  assert.equal(codeOf(() => store.update('missing', () => {})), 'RUN_NOT_FOUND');
});

test('one analysis id cannot be attached to two runs', (t) => {
  let counter = 0;
  const store = openM1Store(ledgerFile(t), { uuid: () => `run-${++counter}` });
  store.create({ ...RUN, analysisId: 'analysis-1' });

  assert.equal(codeOf(() => store.create({ ...RUN, analysisId: 'analysis-1' })), 'M1_ANALYSIS_EXISTS');

  store.create({ ...RUN, runId: 'run-2' });
  assert.equal(
    codeOf(() => store.update('run-2', (run) => { run.analysisId = 'analysis-1'; })),
    'M1_ANALYSIS_EXISTS',
  );
  assert.equal(store.get('run-2').analysisId, null);
});

test('runs are found by analysis id', (t) => {
  const store = openM1Store(ledgerFile(t), { uuid: () => 'run-1' });
  store.create({ ...RUN, analysisId: 'analysis-1' });

  assert.equal(store.findByAnalysisId('analysis-1').runId, 'run-1');
  assert.equal(store.findByAnalysisId('analysis-2'), undefined);
});

test('a corrupt or unsupported ledger is rejected instead of starting empty', (t) => {
  const file = ledgerFile(t);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{');
  assert.equal(codeOf(() => openM1Store(file)), 'LEDGER_CORRUPT');

  writeFileSync(file, JSON.stringify({ version: 2, runs: {} }));
  assert.equal(codeOf(() => openM1Store(file)), 'LEDGER_UNSUPPORTED');

  writeFileSync(file, JSON.stringify({ version: 1, runs: { a: { runId: 'b' } } }));
  assert.equal(codeOf(() => openM1Store(file)), 'LEDGER_CORRUPT');
});

test('artifacts round-trip as JSON under the run directory', (t) => {
  const dir = tmpDir(t);
  const store = openM1Store(join(dir, 'ledger.json'), { uuid: () => 'run-1' });
  store.create(RUN);

  const path = store.writeArtifact('run-1', 'analysis', { analysis_id: 'analysis-1', cases: [] });

  assert.equal(path, join(dir, 'run-1', 'analysis.json'));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { analysis_id: 'analysis-1', cases: [] });
  assert.deepEqual(store.readArtifact('run-1', 'analysis'), { analysis_id: 'analysis-1', cases: [] });
});

test('artifact names cannot escape the run directory', (t) => {
  const store = openM1Store(ledgerFile(t), { uuid: () => 'run-1' });
  store.create(RUN);

  for (const name of ['../escape', 'a/b', '', 'Upper', 'with space']) {
    assert.equal(codeOf(() => store.writeArtifact('run-1', name, {})), 'ARTIFACT_NAME_INVALID', name);
  }
});

test('a missing artifact is undefined while a corrupt one is rejected', (t) => {
  const dir = tmpDir(t);
  const store = openM1Store(join(dir, 'ledger.json'), { uuid: () => 'run-1' });
  store.create(RUN);

  assert.equal(store.readArtifact('run-1', 'review'), undefined);

  store.writeArtifact('run-1', 'review', {});
  writeFileSync(join(dir, 'run-1', 'review.json'), '{');
  assert.equal(codeOf(() => store.readArtifact('run-1', 'review')), 'ARTIFACT_CORRUPT');
});
