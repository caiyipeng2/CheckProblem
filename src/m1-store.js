// M1 run ledger and per-run artifacts. The ledger is the only index of which
// analysis belongs to which chat, status and revision; artifacts hold the
// M1 CLI output and the append-only review/result history. All writes are
// atomic and synchronous: the workflow layer already serializes work through
// the shared work slot.

import {
  closeSync as fsCloseSync,
  fsyncSync as fsFsyncSync,
  mkdirSync as fsMkdirSync,
  openSync as fsOpenSync,
  readFileSync as fsReadFileSync,
  renameSync as fsRenameSync,
  unlinkSync as fsUnlinkSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

const LEDGER_CORRUPT = 'LEDGER_CORRUPT';
const LEDGER_UNSUPPORTED = 'LEDGER_UNSUPPORTED';
const RUN_NOT_FOUND = 'RUN_NOT_FOUND';
const RUN_EXISTS = 'RUN_EXISTS';
const INVALID_RUN = 'INVALID_RUN';
const M1_ANALYSIS_EXISTS = 'M1_ANALYSIS_EXISTS';
const ARTIFACT_NAME_INVALID = 'ARTIFACT_NAME_INVALID';
const ARTIFACT_CORRUPT = 'ARTIFACT_CORRUPT';

const RUN_ID = /^[A-Za-z0-9-]{1,80}$/;
const ARTIFACT_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function validateRun(runId, run) {
  if (!isPlainObject(run)) throw new Error(LEDGER_CORRUPT);
  if (run.runId !== runId) throw new Error(LEDGER_CORRUPT);
  if (!nonEmptyString(run.chatId)) throw new Error(LEDGER_CORRUPT);
  if (!nonEmptyString(run.status)) throw new Error(LEDGER_CORRUPT);
  if (!Number.isInteger(run.revision) || run.revision < 0) throw new Error(LEDGER_CORRUPT);
  if (run.analysisId !== null && !nonEmptyString(run.analysisId)) throw new Error(LEDGER_CORRUPT);
  if (!nonEmptyString(run.createdAt) || !nonEmptyString(run.updatedAt)) throw new Error(LEDGER_CORRUPT);
}

function validateLedger(ledger) {
  if (!isPlainObject(ledger)) throw new Error(LEDGER_CORRUPT);
  if (typeof ledger.version === 'number' && ledger.version !== 1) {
    throw new Error(LEDGER_UNSUPPORTED);
  }
  if (ledger.version !== 1) throw new Error(LEDGER_CORRUPT);
  if (!isPlainObject(ledger.runs)) throw new Error(LEDGER_CORRUPT);
  for (const [runId, run] of Object.entries(ledger.runs)) {
    validateRun(runId, run);
  }
}

export function openM1Store(file, { dir = dirname(file), io = {}, now, uuid = randomUUID } = {}) {
  const fs = {
    mkdirSync: fsMkdirSync,
    readFileSync: fsReadFileSync,
    writeFileSync: fsWriteFileSync,
    openSync: fsOpenSync,
    fsyncSync: fsFsyncSync,
    closeSync: fsCloseSync,
    renameSync: fsRenameSync,
    unlinkSync: fsUnlinkSync,
    ...io,
  };
  const stamp = now ?? (() => new Date().toISOString());

  let state = loadLedger();

  function loadLedger() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, runs: {} };
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(LEDGER_CORRUPT);
    }
    validateLedger(parsed);
    return parsed;
  }

  function writeAtomic(path, text) {
    fs.mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(tmp, 'w');
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, path);
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw error;
    }
  }

  function commit(next) {
    const normalized = JSON.parse(JSON.stringify(next));
    validateLedger(normalized);
    writeAtomic(file, JSON.stringify(normalized, null, 2));
    state = normalized;
  }

  function get(runId) {
    return Object.hasOwn(state.runs, runId) ? structuredClone(state.runs[runId]) : undefined;
  }

  function list() {
    return Object.values(state.runs).map((run) => structuredClone(run));
  }

  function findByAnalysisId(analysisId) {
    if (!nonEmptyString(analysisId)) return undefined;
    const found = Object.values(state.runs).find((run) => run.analysisId === analysisId);
    return found === undefined ? undefined : structuredClone(found);
  }

  function create({ chatId, messageId, initiator, projectId = null, analysisId = null, runId } = {}) {
    if (!nonEmptyString(chatId) || !nonEmptyString(messageId) || !nonEmptyString(initiator)) {
      throw new Error(INVALID_RUN);
    }
    const id = runId ?? uuid();
    if (!RUN_ID.test(id)) throw new Error(INVALID_RUN);
    if (Object.hasOwn(state.runs, id)) throw new Error(RUN_EXISTS);
    if (analysisId !== null && !nonEmptyString(analysisId)) throw new Error(INVALID_RUN);
    if (analysisId !== null && findByAnalysisId(analysisId) !== undefined) {
      throw new Error(M1_ANALYSIS_EXISTS);
    }

    const at = stamp();
    const run = {
      runId: id,
      analysisId,
      chatId,
      messageId,
      initiator,
      projectId,
      status: 'created',
      revision: 0,
      doc: null,
      tapd: null,
      createdAt: at,
      updatedAt: at,
    };
    const next = structuredClone(state);
    next.runs[id] = run;
    commit(next);
    return structuredClone(run);
  }

  function update(runId, mutate) {
    const current = get(runId);
    if (current === undefined) throw new Error(RUN_NOT_FOUND);
    if (typeof mutate !== 'function') throw new Error(INVALID_RUN);

    mutate(current);
    validateRun(runId, current);
    if (current.runId !== runId) throw new Error(INVALID_RUN);
    if (current.analysisId !== null) {
      const owner = Object.values(state.runs).find(
        (run) => run.runId !== runId && run.analysisId === current.analysisId,
      );
      if (owner !== undefined) throw new Error(M1_ANALYSIS_EXISTS);
    }
    current.revision += 1;
    current.updatedAt = stamp();

    const next = structuredClone(state);
    next.runs[runId] = current;
    commit(next);
    return structuredClone(current);
  }

  function artifactPath(runId, name) {
    if (!RUN_ID.test(runId)) throw new Error(INVALID_RUN);
    if (!ARTIFACT_NAME.test(name)) throw new Error(ARTIFACT_NAME_INVALID);
    return join(dir, runId, `${name}.json`);
  }

  function writeArtifact(runId, name, value) {
    if (get(runId) === undefined) throw new Error(RUN_NOT_FOUND);
    const path = artifactPath(runId, name);
    writeAtomic(path, JSON.stringify(value, null, 2));
    return path;
  }

  function readArtifact(runId, name) {
    const path = artifactPath(runId, name);
    let raw;
    try {
      raw = fs.readFileSync(path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(ARTIFACT_CORRUPT);
    }
  }

  return { get, list, findByAnalysisId, create, update, writeArtifact, readArtifact };
}
