// Bridge between the Feishu service and the local Qoder Desktop agent.
//
// The service never starts a model itself in this mode: it writes a request,
// a local Qoder automation creates a Qoder Desktop conversation in the real
// project, and the final answer is written back as a result file. Polling here
// is bounded; the request/result pair is removed once it is read.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_TIMEOUT_SEC = 2700;
const DEFAULT_POLL_MS = 5000;

function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), 'utf8');
  renameSync(tmp, path);
}

function remove(path) {
  try {
    rmSync(path, { force: true });
  } catch {
    // A result that cannot be removed is harmless; the next request gets a new id.
  }
}

export async function requestQoderAnalysis({
  root, prompt, images = [], workspaceId, timeoutSec = DEFAULT_TIMEOUT_SEC, pollMs = DEFAULT_POLL_MS,
  clock = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = null,
} = {}) {
  if (typeof root !== 'string' || root === '') throw new Error('qoder bridge: root is required');
  if (typeof prompt !== 'string' || prompt.trim() === '') throw new Error('qoder bridge: prompt is required');
  if (typeof workspaceId !== 'string' || workspaceId === '') throw new Error('qoder bridge: workspaceId is required');

  const requestDir = join(root, 'state', 'qoder-requests');
  const resultDir = join(root, 'state', 'qoder-results');
  mkdirSync(requestDir, { recursive: true });
  mkdirSync(resultDir, { recursive: true });

  const id = randomUUID();
  const requestPath = join(requestDir, `${id}.json`);
  const resultPath = join(resultDir, `${id}.json`);
  const started = clock();
  const imagePaths = (Array.isArray(images) ? images : [])
    .map((image) => image?.path)
    .filter((path) => typeof path === 'string' && path !== '');

  writeJson(requestPath, {
    id,
    prompt,
    workspaceId,
    images: imagePaths,
    status: 'pending',
    createdAt: new Date(started).toISOString(),
  });
  log?.info?.(`qoder bridge: request ${id} queued`);

  const deadline = started + timeoutSec * 1000;
  try {
    while (clock() < deadline) {
      let result = null;
      try {
        result = JSON.parse(readFileSync(resultPath, 'utf8'));
      } catch {
        result = null;
      }
      if (result?.status === 'completed' && typeof result.text === 'string' && result.text.trim() !== '') {
        return { text: result.text, engine: 'qoder-desktop', elapsedMs: clock() - started };
      }
      if (result?.status === 'failed') {
        throw new Error(`qoder bridge: ${result.error ?? 'Qoder 分析失败'}`);
      }
      await sleep(pollMs);
    }
    throw new Error(`qoder bridge: 等待 Qoder 结果超时（${timeoutSec} 秒）`);
  } finally {
    // The Qoder Desktop conversation itself stays in the client; only the
    // service-side handoff files are discarded.
    remove(requestPath);
    remove(resultPath);
  }
}
