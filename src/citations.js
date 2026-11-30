// A grounded answer must name files that actually exist in the analysed
// checkout. This is intentionally narrow: it cannot prove the reasoning is
// correct, but it stops fabricated paths and line numbers from being presented
// as evidence.

import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const LOCATED = /([A-Za-z0-9_@./\\-]+):(\d+)/g;

function section(text, header) {
  const start = text.indexOf(header);
  if (start < 0) return null;
  const rest = text.slice(start + header.length);
  const next = rest.indexOf('【');
  return (next < 0 ? rest : rest.slice(0, next)).trim();
}

function inside(repoDir, target) {
  const rel = relative(resolve(repoDir), target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function verifyAnswerCitations(text, repoDir) {
  const located = section(String(text ?? ''), '【定位】');
  if (located === null) return { ok: false, reason: '缺少【定位】段' };
  if (located === '' || /^无$/.test(located)) return { ok: true };

  const matches = [...located.matchAll(LOCATED)];
  if (matches.length === 0) return { ok: false, reason: '【定位】没有可验证的 路径:行号' };

  for (const match of matches) {
    const path = resolve(repoDir, match[1]);
    if (!inside(repoDir, path)) return { ok: false, reason: `定位路径越界：${match[1]}` };
    let content;
    try {
      content = readFileSync(path, 'utf8');
    } catch {
      return { ok: false, reason: `定位文件不存在：${match[1]}` };
    }
    const line = Number(match[2]);
    const lines = content.split(/\r?\n/).length;
    if (!Number.isSafeInteger(line) || line < 1 || line > lines) {
      return { ok: false, reason: `定位行号越界：${match[1]}:${match[2]}` };
    }
  }
  return { ok: true };
}
