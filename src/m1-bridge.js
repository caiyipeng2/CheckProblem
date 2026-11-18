// The only Node exit to the M1 Python package. Every invocation is
// `python -m ai_test_agent` from the package root with `src` on PYTHONPATH, so
// the CLI is reached without installing it and without shell quoting.
//
// Failures are reduced to fixed codes on purpose: child stdout/stderr may carry
// model output, credentials or remote content, and must never reach a ledger
// record or a group card.

import { readFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

import { resolveApiKey } from './chat.js';
import { run } from './runner.js';

const DECISIONS = new Set(['approved', 'changes_requested', 'rejected']);
const CASE_ID = /^[A-Za-z0-9_-]{1,80}$/;

function caseArgs(caseIds) {
  if (caseIds === undefined) return [];
  if (!Array.isArray(caseIds) || caseIds.length === 0) throw new Error('M1_CASE_ID_INVALID');
  for (const caseId of caseIds) {
    if (typeof caseId !== 'string' || !CASE_ID.test(caseId)) throw new Error('M1_CASE_ID_INVALID');
  }
  return caseIds.flatMap((caseId) => ['--case-id', caseId]);
}

function pythonPath(packageRoot) {
  const own = join(packageRoot, 'src');
  return process.env.PYTHONPATH ? `${own}${delimiter}${process.env.PYTHONPATH}` : own;
}

function required(value, name) {
  if (typeof value !== 'string' || value === '') throw new Error(`m1-bridge: ${name} is required`);
  return value;
}

export function createM1Bridge({ python, log, runImpl = run, readFile = readFileSync } = {}) {
  if (!python || typeof python !== 'object') throw new Error('m1-bridge: python config is required');
  // The Python provider reads the key from its environment. When the config
  // names a key file, Node reads it here and hands it to the child only, so the
  // service no longer needs the secret exported in its own startup environment.
  const apiKey = resolveApiKey({ apiKeyEnv: '', apiKeyFile: python.apiKeyFile, readFile });
  const env = {
    PYTHONPATH: pythonPath(python.packageRoot),
    ...(apiKey ? { M1_MODEL_API_KEY: apiKey } : {}),
  };

  async function invoke(command, args, timeoutMs, okCodes = [0]) {
    const res = await runImpl(python.executable, ['-m', 'ai_test_agent', command, ...args], {
      cwd: python.packageRoot,
      env,
      timeoutMs,
    });
    log?.info?.(`m1-bridge: ${command} exit ${res.code}`);
    if (res.code === 124) return { ok: false, code: 'M1_TIMEOUT', exitCode: 124 };
    if (res.code === 127) return { ok: false, code: 'M1_SPAWN_FAILED', exitCode: 127 };
    if (!okCodes.includes(res.code)) return { ok: false, code: 'M1_EXIT', exitCode: res.code };
    return { ok: true, exitCode: res.code };
  }

  async function plain(command, args, timeoutMs, okCodes = [0]) {
    const result = await invoke(command, args, timeoutMs, okCodes);
    return result.ok ? { ok: true } : result;
  }

  async function withOutput(command, args, output, timeoutMs, okCodes = [0]) {
    const result = await invoke(command, args, timeoutMs, okCodes);
    if (!result.ok) return result;
    let raw;
    try {
      raw = readFile(output, 'utf8');
    } catch {
      return { ok: false, code: 'M1_OUTPUT_UNREADABLE' };
    }
    try {
      const json = JSON.parse(raw);
      return result.exitCode === 0 ? { ok: true, json } : { ok: true, json, exitCode: result.exitCode };
    } catch {
      return { ok: false, code: 'M1_OUTPUT_INVALID' };
    }
  }

  return {
    extractDocument({ input, outputDir }) {
      return plain('extract-document-m1', [required(input, 'input'), '--output-dir', required(outputDir, 'outputDir')],
        python.extractTimeoutMs);
    },

    analyzeDocument({ input, outputDir, allowModel = false }) {
      const args = [
        required(input, 'input'),
        '--output-dir',
        required(outputDir, 'outputDir'),
        '--provider-config',
        required(python.providerConfig, 'providerConfig'),
        ...(allowModel === true ? ['--allow-model'] : []),
      ];
      // Exit 2 also covers a complete analysis with coverage gaps; the caller
      // reads analysis.json to tell that apart from a real failure.
      return plain('analyze-document-m1', args, python.timeoutMs, [0, 2]);
    },

    analyzeRules({ input, output }) {
      return withOutput('analyze-m1', [required(input, 'input'), '--output', required(output, 'output')],
        required(output, 'output'), python.timeoutMs);
    },

    importM1({ input, output }) {
      return withOutput('import-m1', [required(input, 'input'), '--output', required(output, 'output')],
        required(output, 'output'), python.timeoutMs);
    },

    async reviewM1({ input, output, reviewer, decision, comment, caseIds }) {
      if (!DECISIONS.has(decision)) throw new Error('M1_DECISION_INVALID');
      return withOutput('review-m1', [
        required(input, 'input'),
        '--output',
        required(output, 'output'),
        '--reviewer',
        required(reviewer, 'reviewer'),
        '--decision',
        decision,
        '--comment',
        required(comment, 'comment'),
        ...caseArgs(caseIds),
      ], required(output, 'output'), python.timeoutMs);
    },

    recordResult({ analysis, result, output }) {
      const out = required(output, 'output');
      return withOutput('record-m1-result', [
        required(analysis, 'analysis'),
        required(result, 'result'),
        '--output',
        out,
      ], out, python.timeoutMs);
    },

    reportGaps({ input, defects, output }) {
      const out = required(output, 'output');
      const args = [required(input, 'input')];
      if (defects !== undefined) args.push('--defects', required(defects, 'defects'));
      args.push('--output', out);
      // The CLI exits 2 when the report is BLOCKED but still writes the JSON.
      return withOutput('report-m1-gaps', args, out, python.timeoutMs, [0, 2]);
    },

    describeMedia({ frames, output }) {
      const out = required(output, 'output');
      return withOutput('describe-media', [
        '--frames', required(frames, 'frames'),
        '--output', out,
        '--provider-config', required(python.mediaProviderConfig || python.providerConfig, 'providerConfig'),
        '--allow-model',
      ], out, python.timeoutMs);
    },

    async extractAsset({ script, file, kind, output }) {
      const command = required(script, 'script');
      const out = required(output, 'output');
      const res = await runImpl(python.executable, [
        command,
        required(file, 'file'),
        '--kind',
        required(kind, 'kind'),
        '--output',
        out,
      ], { cwd: dirname(command), env, timeoutMs: python.extractTimeoutMs });
      log?.info?.(`m1-bridge: asset ${kind} exit ${res.code}`);
      if (res.code === 124) return { ok: false, code: 'M1_TIMEOUT', exitCode: 124 };
      if (res.code === 127) return { ok: false, code: 'M1_SPAWN_FAILED', exitCode: 127 };
      if (res.code !== 0) return { ok: false, code: 'M1_EXIT', exitCode: res.code };
      let raw;
      try {
        raw = readFile(out, 'utf8');
      } catch {
        return { ok: false, code: 'M1_OUTPUT_UNREADABLE' };
      }
      try {
        return { ok: true, json: JSON.parse(raw) };
      } catch {
        return { ok: false, code: 'M1_OUTPUT_INVALID' };
      }
    },

    promoteM1({ input, output }) {
      const out = required(output, 'output');
      return withOutput('promote-m1', [required(input, 'input'), '--output', out], out, python.timeoutMs);
    },
  };
}
