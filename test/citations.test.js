import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyAnswerCitations } from '../src/citations.js';

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'citations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'Assets'), { recursive: true });
  writeFileSync(join(dir, 'Assets', 'A.cs'), 'line1\nline2\nline3\n');
  return dir;
}

test('a located file and line that exist pass', (t) => {
  const dir = repo(t);
  const result = verifyAnswerCitations('【结论】代码缺陷：x\n【定位】Assets/A.cs:2', dir);
  assert.deepEqual(result, { ok: true });
});

test('a missing cited file is rejected', (t) => {
  const dir = repo(t);
  const result = verifyAnswerCitations('【结论】x\n【定位】Assets/Missing.cs:1', dir);
  assert.equal(result.ok, false);
  assert.match(result.reason, /不存在/);
});

test('a cited line beyond the file is rejected', (t) => {
  const dir = repo(t);
  const result = verifyAnswerCitations('【结论】x\n【定位】Assets/A.cs:99', dir);
  assert.equal(result.ok, false);
  assert.match(result.reason, /行号/);
});

test('a path outside the checkout is rejected', (t) => {
  const dir = repo(t);
  const result = verifyAnswerCitations('【结论】x\n【定位】../outside.cs:1', dir);
  assert.equal(result.ok, false);
  assert.match(result.reason, /越界/);
});

test('无 is allowed, but a missing 定位 section is not', (t) => {
  const dir = repo(t);
  assert.deepEqual(verifyAnswerCitations('【结论】x\n【定位】无', dir), { ok: true });
  assert.equal(verifyAnswerCitations('【结论】x', dir).ok, false);
});
