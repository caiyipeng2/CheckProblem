import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestQoderAnalysis, officeHoursOpen, bridgeAllowed } from '../src/qoder-bridge.js';

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qoder-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function answerWhenRequested(dir, result, delayMs = 10) {
  const requestDir = join(dir, 'state', 'qoder-requests');
  const resultDir = join(dir, 'state', 'qoder-results');
  return setInterval(() => {
    let files;
    try {
      files = readdirSync(requestDir);
    } catch {
      return;
    }
    if (files.length === 0) return;
    const id = files[0].replace(/\.json$/, '');
    try {
      writeFileSync(join(resultDir, `${id}.json`), JSON.stringify(result), 'utf8');
    } catch {
      // The bridge may already have cleaned the request/result pair.
    }
  }, delayMs);
}

test('qoder bridge returns the completed result and removes the handoff files', async (t) => {
  const dir = root(t);
  const timer = answerWhenRequested(dir, { status: 'completed', text: '【结论】配置缺失：x' });
  t.after(() => clearInterval(timer));

  const result = await requestQoderAnalysis({
    root: dir,
    prompt: '排查问题',
    images: [{ path: 'C:/tmp/a.png' }, { path: '' }],
    workspaceId: 'workspace-1',
    timeoutSec: 2,
    pollMs: 10,
  });

  assert.equal(result.text, '【结论】配置缺失：x');
  assert.equal(result.engine, 'qoder-desktop');
  assert.deepEqual(readdirSync(join(dir, 'state', 'qoder-requests')), []);
  assert.deepEqual(readdirSync(join(dir, 'state', 'qoder-results')), []);
});

test('qoder bridge forwards the image paths in the request', async (t) => {
  const dir = root(t);
  let request;
  const timer = setInterval(() => {
    let files;
    try {
      files = readdirSync(join(dir, 'state', 'qoder-requests'));
    } catch {
      return;
    }
    if (files.length === 0) return;
    request = JSON.parse(readFileSync(join(dir, 'state', 'qoder-requests', files[0]), 'utf8'));
    writeFileSync(join(dir, 'state', 'qoder-results', files[0]), JSON.stringify({
      status: 'completed',
      text: 'ok',
    }), 'utf8');
  }, 10);
  t.after(() => clearInterval(timer));

  await requestQoderAnalysis({
    root: dir,
    prompt: '排查问题',
    images: [{ path: 'C:/tmp/a.png' }, { path: '' }],
    workspaceId: 'workspace-1',
    timeoutSec: 2,
    pollMs: 10,
  });

  assert.deepEqual(request.images, ['C:/tmp/a.png']);
  assert.equal(request.status, 'pending');
  assert.equal(request.workspaceId, 'workspace-1');
});

test('qoder bridge rejects a failed result', async (t) => {
  const dir = root(t);
  const timer = answerWhenRequested(dir, { status: 'failed', error: 'Qoder 会话超时' });
  t.after(() => clearInterval(timer));

  await assert.rejects(
    () => requestQoderAnalysis({ root: dir, prompt: 'p', workspaceId: 'w', timeoutSec: 2, pollMs: 10 }),
    /Qoder 会话超时/,
  );
  assert.deepEqual(readdirSync(join(dir, 'state', 'qoder-requests')), []);
});

test('qoder bridge times out and removes the request', async (t) => {
  const dir = root(t);
  await assert.rejects(
    () => requestQoderAnalysis({ root: dir, prompt: 'p', workspaceId: 'w', timeoutSec: 0.05, pollMs: 10 }),
    /超时/,
  );
  assert.deepEqual(readdirSync(join(dir, 'state', 'qoder-requests')), []);
});

test('office hours cover 10:00 through 20:59 in Shanghai', () => {
  const at = (iso) => officeHoursOpen({ now: new Date(iso) });
  assert.equal(at('2026-11-30T09:59:00+08:00'), false);
  assert.equal(at('2026-11-30T10:00:00+08:00'), true);
  assert.equal(at('2026-11-30T20:59:00+08:00'), true);
  assert.equal(at('2026-11-30T21:00:00+08:00'), false);
  assert.equal(at('2026-11-30T02:00:00Z'), true, 'UTC 02:00 is 10:00 in Shanghai');
});

test('weekends are outside office hours unless configured otherwise', () => {
  const at = (iso, extra = {}) => officeHoursOpen({ now: new Date(iso), ...extra });
  assert.equal(at('2026-11-28T12:00:00+08:00'), false, 'Saturday');
  assert.equal(at('2026-11-29T12:00:00+08:00'), false, 'Sunday');
  assert.equal(at('2026-11-30T12:00:00+08:00'), true, 'Monday');
  assert.equal(at('2026-11-28T12:00:00+08:00', { weekdays: [1, 2, 3, 4, 5, 6] }), true,
    'a six-day week opens Saturday');
});

test('office hours honour a configured window', () => {
  const now = new Date('2026-11-30T08:30:00+08:00');
  assert.equal(officeHoursOpen({ now }), false);
  assert.equal(officeHoursOpen({ now, startHour: 8, endHour: 12 }), true);
});

test('the force file overrides the office-hours window', (t) => {
  const dir = root(t);
  const now = new Date('2026-11-29T12:00:00+08:00');
  assert.equal(bridgeAllowed({ root: dir, now }), false);
  mkdirSync(join(dir, 'state'), { recursive: true });
  writeFileSync(join(dir, 'state', 'qoder-bridge.force'), '', 'utf8');
  assert.equal(bridgeAllowed({ root: dir, now }), true);
});
