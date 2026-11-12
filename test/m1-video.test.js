import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractVideoFrames } from '../src/m1-video.js';

function tmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-m1-video-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('extractVideoFrames runs ffmpeg and lists the produced frames', async (t) => {
  const dir = tmpDir(t);
  const calls = [];
  const runImpl = async (cmd, args, options) => {
    calls.push({ cmd, args, options });
    writeFileSync(join(dir, 'frame-1.png'), 'x');
    writeFileSync(join(dir, 'frame-2.png'), 'x');
    return { code: 0, stdout: '', stderr: '' };
  };

  const result = await extractVideoFrames({
    ffmpeg: 'C:/ffmpeg.exe', input: 'C:/v.mp4', outputDir: dir, count: 6, runImpl,
  });

  assert.deepEqual(result, { ok: true, frames: [join(dir, 'frame-1.png'), join(dir, 'frame-2.png')] });
  assert.equal(calls[0].cmd, 'C:/ffmpeg.exe');
  assert.equal(calls[0].args.includes('thumbnail=100'), true);
  assert.equal(calls[0].args[calls[0].args.indexOf('-frames:v') + 1], '6');
});

test('a failed ffmpeg or an empty output dir is a fixed frame error', async (t) => {
  const dir = tmpDir(t);
  const failed = await extractVideoFrames({
    input: 'v.mp4', outputDir: dir, runImpl: async () => ({ code: 1, stdout: '', stderr: 'boom' }),
  });
  assert.deepEqual(failed, { ok: false, code: 'M1_VIDEO_FRAME_FAILED' });

  const empty = await extractVideoFrames({
    input: 'v.mp4', outputDir: dir, runImpl: async () => ({ code: 0, stdout: '', stderr: '' }),
  });
  assert.deepEqual(empty, { ok: false, code: 'M1_VIDEO_FRAME_FAILED' });
});
