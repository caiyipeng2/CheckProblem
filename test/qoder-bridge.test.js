import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestQoderAnalysis } from '../src/qoder-bridge.js';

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
