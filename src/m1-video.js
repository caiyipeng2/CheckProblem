// Video keyframes for M1. ffmpeg picks representative frames across the clip;
// the model call itself lives in the M1 bridge (`describe-media`).

import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { run } from './runner.js';

export async function extractVideoFrames({
  ffmpeg = 'ffmpeg', input, outputDir, count = 6, timeoutMs = 120_000, runImpl = run,
} = {}) {
  try {
    mkdirSync(outputDir, { recursive: true });
    const res = await runImpl(ffmpeg, [
      '-y',
      '-i', input,
      '-vf', 'thumbnail=100',
      '-frames:v', String(count),
      join(outputDir, 'frame-%d.png'),
    ], { timeoutMs });
    if (res.code !== 0) return { ok: false, code: 'M1_VIDEO_FRAME_FAILED' };
  } catch {
    return { ok: false, code: 'M1_VIDEO_FRAME_FAILED' };
  }

  const names = readdirSync(outputDir)
    .filter((name) => /^frame-\d+\.png$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  if (names.length === 0) return { ok: false, code: 'M1_VIDEO_FRAME_FAILED' };
  return { ok: true, frames: names.map((name) => join(outputDir, name)) };
}
