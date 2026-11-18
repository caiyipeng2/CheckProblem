// Normalizes the M1 block. M1 spans a Python package, TAPD writes and Feishu
// documents, so every switch is validated here: a typo must fail at startup,
// not halfway through an analysis. A missing block keeps the whole feature off.

import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

function fail(where, reason) {
  throw new Error(`config: m1${where ? `.${where}` : ''} ${reason}`);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function bool(value, where, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(where, 'must be a boolean');
  return value;
}

function requiredString(value, where) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(where, 'must be a non-empty string');
  }
  return value.trim();
}

function optionalText(value, where) {
  if (value === undefined) return '';
  if (typeof value !== 'string') fail(where, 'must be a string');
  return value.trim();
}

function optionalString(value, where) {
  return value === undefined ? undefined : requiredString(value, where);
}

function stringList(value, where, { allowEmpty }) {
  if (value === undefined) {
    if (allowEmpty) return [];
    fail(where, 'must be a non-empty array of non-empty strings');
  }
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    fail(where, allowEmpty ? 'must be an array of non-empty strings' : 'must be a non-empty array of non-empty strings');
  }
  return value.map((item) => requiredString(item, where));
}

function positiveInt(value, where, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) fail(where, 'must be a positive integer');
  return value;
}

function secondsToMs(value, where, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) fail(where, 'must be a positive number of seconds');
  return Math.round(value * 1000);
}

function absolutePath(value, where) {
  const path = requiredString(value, where);
  if (!isAbsolute(path)) fail(where, 'must be an absolute path');
  return path;
}

function normalizePython(raw, { enabled, exists }) {
  if (!isPlainObject(raw)) fail('python', 'must be an object');
  const executable = raw.executable === undefined ? 'python' : requiredString(raw.executable, 'python.executable');
  const packageRoot = raw.packageRoot === undefined ? '' : absolutePath(raw.packageRoot, 'python.packageRoot');
  const providerConfig = raw.providerConfig === undefined
    ? ''
    : absolutePath(raw.providerConfig, 'python.providerConfig');
  const mediaProviderConfig = raw.mediaProviderConfig === undefined
    ? ''
    : absolutePath(raw.mediaProviderConfig, 'python.mediaProviderConfig');
  const apiKeyFile = raw.apiKeyFile === undefined ? '' : absolutePath(raw.apiKeyFile, 'python.apiKeyFile');
  if (enabled) {
    if (packageRoot === '') fail('python.packageRoot', 'is required when m1 is enabled');
    if (!exists(packageRoot)) fail('python.packageRoot', 'does not exist');
    if (providerConfig === '') fail('python.providerConfig', 'is required when m1 is enabled');
  }
  return {
    executable,
    packageRoot,
    providerConfig,
    mediaProviderConfig,
    apiKeyFile,
    timeoutMs: secondsToMs(raw.timeoutSec, 'python.timeoutSec', 300_000),
    extractTimeoutMs: secondsToMs(raw.extractTimeoutSec, 'python.extractTimeoutSec', 120_000),
  };
}

function stringMap(raw, where) {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) fail(where, 'must be an object');
  const map = {};
  for (const [key, value] of Object.entries(raw)) {
    map[requiredString(key, where)] = requiredString(value, `${where}.${key}`);
  }
  return map;
}

function normalizeWorkspaceEntry(projectId, entry, workspaceId) {
  const where = `tapd.workspaces.${projectId}`;
  if (!isPlainObject(entry)) fail(where, 'must be an object');
  if (workspaceId === undefined) {
    fail(where, 'has no TAPD workspace id in the top-level tapd block');
  }
  const categoryId = entry.categoryId;
  if (categoryId !== undefined && (!Number.isInteger(categoryId) || categoryId < -1)) {
    fail(`${where}.categoryId`, 'must be an integer');
  }
  const type = optionalString(entry.type, `${where}.type`);
  const creator = optionalString(entry.creator, `${where}.creator`);
  const priorityMap = stringMap(entry.priorityMap, `${where}.priorityMap`);
  const typeMap = stringMap(entry.typeMap, `${where}.typeMap`);
  return {
    workspaceId,
    ...(categoryId === undefined ? {} : { categoryId }),
    ...(type === undefined ? {} : { type }),
    ...(creator === undefined ? {} : { creator }),
    ...(priorityMap === undefined ? {} : { priorityMap }),
    ...(typeMap === undefined ? {} : { typeMap }),
  };
}

function normalizeTapd(raw, { projects, tapd }) {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) fail('tapd', 'must be an object');

  const enabled = bool(raw.enabled, 'tapd.enabled', false);
  if (raw.workspaces === undefined) {
    if (enabled) fail('tapd.workspaces', 'must be a non-empty object');
    return {
      enabled,
      workspaces: {},
      defectQuery: normalizeDefectQuery(raw.defectQuery),
    };
  }
  if (!isPlainObject(raw.workspaces) || (enabled && Object.keys(raw.workspaces).length === 0)) {
    fail('tapd.workspaces', 'must be a non-empty object');
  }

  const known = new Set(
    (Array.isArray(projects) ? projects : [])
      .map((project) => project?.id)
      .filter((id) => typeof id === 'string'),
  );
  const workspaces = {};
  for (const [projectId, entry] of Object.entries(raw.workspaces)) {
    if (!known.has(projectId)) fail(`tapd.workspaces.${projectId}`, 'has no matching project');
    // Object.hasOwn, not `in`: a project named constructor must not inherit a mapping.
    const mapped = tapd && isPlainObject(tapd.workspaces) && Object.hasOwn(tapd.workspaces, projectId)
      ? tapd.workspaces[projectId]?.workspaceId
      : undefined;
    workspaces[projectId] = normalizeWorkspaceEntry(
      projectId,
      entry,
      typeof mapped === 'string' && mapped !== '' ? mapped : undefined,
    );
  }

  if (enabled) {
    if (!tapd || typeof tapd.tokenFile !== 'string' || tapd.tokenFile === '') {
      fail('tapd.enabled', 'requires a top-level tapd.tokenFile');
    }
  }

  return {
    enabled,
    workspaces,
    defectQuery: normalizeDefectQuery(raw.defectQuery),
  };
}

function normalizeDefectQuery(raw) {
  if (raw === undefined) return { createdAfterDays: 30, maxPages: 3 };
  if (!isPlainObject(raw)) fail('tapd.defectQuery', 'must be an object');
  return {
    createdAfterDays: positiveInt(raw.createdAfterDays, 'tapd.defectQuery.createdAfterDays', 30),
    maxPages: positiveInt(raw.maxPages, 'tapd.defectQuery.maxPages', 3),
  };
}

const DOC_SHARE_TIERS = new Set(['tenant_readable', 'tenant_editable', 'anyone_readable', 'anyone_editable', 'closed']);

function normalizeDoc(raw) {
  if (raw === undefined) raw = {};
  if (!isPlainObject(raw)) fail('doc', 'must be an object');
  const linkShareEntity = raw.linkShareEntity === undefined ? 'tenant_editable' : raw.linkShareEntity;
  if (!DOC_SHARE_TIERS.has(linkShareEntity)) fail('doc.linkShareEntity', 'must be a valid drive link share tier');
  return {
    enabled: bool(raw.enabled, 'doc.enabled', true),
    folderToken: optionalText(raw.folderToken, 'doc.folderToken'),
    ledgerTitle: raw.ledgerTitle === undefined ? 'M1 分析台账' : requiredString(raw.ledgerTitle, 'doc.ledgerTitle'),
    linkShareEntity,
    externalAccess: bool(raw.externalAccess, 'doc.externalAccess', false),
  };
}

function normalizeLimits(raw) {
  if (raw === undefined) raw = {};
  if (!isPlainObject(raw)) fail('limits', 'must be an object');
  return {
    maxDocumentBytes: positiveInt(raw.maxDocumentBytes, 'limits.maxDocumentBytes', 20 * 1024 * 1024),
    maxCasesPerBatch: positiveInt(raw.maxCasesPerBatch, 'limits.maxCasesPerBatch', 50),
    tapdCaseTimeoutMs: secondsToMs(raw.tapdCaseTimeoutSec, 'limits.tapdCaseTimeoutSec', 15_000),
    casePageSize: positiveInt(raw.casePageSize, 'limits.casePageSize', 5),
  };
}

const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normalizeDocumentHosts(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail('documentHosts', 'must be an array of bare hostnames');
  const hosts = raw.map((value) => {
    const host = requiredString(value, 'documentHosts').toLowerCase();
    if (host.length > 253 || !HOSTNAME.test(host)) {
      fail('documentHosts', 'must be an array of bare hostnames');
    }
    return host;
  });
  return [...new Set(hosts)];
}

function normalizeAuto(raw, { modelAllowed }) {
  if (raw === undefined) return { enabled: false, senders: [] };
  if (!isPlainObject(raw)) fail('auto', 'must be an object');
  const enabled = bool(raw.enabled, 'auto.enabled', false);
  const senders = [...new Set(stringList(raw.senders, 'auto.senders', { allowEmpty: !enabled }))];
  if (enabled && senders.length === 0) {
    fail('auto.senders', 'must be a non-empty array of names or open_ids');
  }
  if (enabled && modelAllowed !== true) {
    fail('model.allow', 'must be true when m1.auto.enabled is true');
  }
  return { enabled, senders };
}

function normalizeIngest(raw) {
  if (raw === undefined) raw = {};
  if (!isPlainObject(raw)) fail('ingest', 'must be an object');
  return {
    maxLinkedDocs: positiveInt(raw.maxLinkedDocs, 'ingest.maxLinkedDocs', 3),
    maxIndexDocs: positiveInt(raw.maxIndexDocs, 'ingest.maxIndexDocs', 5),
    maxLinkedChars: positiveInt(raw.maxLinkedChars, 'ingest.maxLinkedChars', 20_000),
    maxSheetRows: positiveInt(raw.maxSheetRows, 'ingest.maxSheetRows', 200),
    maxSheetCols: positiveInt(raw.maxSheetCols, 'ingest.maxSheetCols', 30),
    maxAttachments: positiveInt(raw.maxAttachments, 'ingest.maxAttachments', 5),
    maxAttachmentBytes: positiveInt(raw.maxAttachmentBytes, 'ingest.maxAttachmentBytes', 50 * 1024 * 1024),
    maxVideos: positiveInt(raw.maxVideos, 'ingest.maxVideos', 2),
    maxVideoBytes: positiveInt(raw.maxVideoBytes, 'ingest.maxVideoBytes', 100 * 1024 * 1024),
    framesPerVideo: positiveInt(raw.framesPerVideo, 'ingest.framesPerVideo', 6),
    ffmpeg: raw.ffmpeg === undefined ? 'ffmpeg' : requiredString(raw.ffmpeg, 'ingest.ffmpeg'),
  };
}

export function normalizeM1(raw, { projects, tapd, root, exists = existsSync } = {}) {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('config: m1 must be an object');

  const enabled = bool(raw.enabled, 'enabled', false);
  const allowedSenders = stringList(raw.allowedSenders, 'allowedSenders', { allowEmpty: !enabled });
  const reviewers = [...new Set(stringList(raw.reviewers, 'reviewers', { allowEmpty: !enabled }))];
  if (enabled && allowedSenders.length === 0) {
    fail('allowedSenders', 'must be a non-empty array of non-empty strings');
  }
  if (enabled && reviewers.length === 0) {
    fail('reviewers', 'must be a non-empty array of non-empty strings');
  }

  const python = normalizePython(raw.python === undefined ? {} : raw.python, { enabled, exists });
  const model = (() => {
    const value = raw.model === undefined ? {} : raw.model;
    if (!isPlainObject(value)) fail('model', 'must be an object');
    return { allow: bool(value.allow, 'model.allow', false) };
  })();

  const automatic = normalizeAuto(raw.auto, { modelAllowed: model.allow });

  const storeDirRaw = raw.storeDir === undefined ? 'state/m1' : requiredString(raw.storeDir, 'storeDir');
  const dir = isAbsolute(storeDirRaw) ? storeDirRaw : join(root ?? '', storeDirRaw);

  return {
    enabled,
    allowedSenders,
    reviewers,
    python,
    model,
    documentHosts: normalizeDocumentHosts(raw.documentHosts),
    auto: automatic,
    ingest: normalizeIngest(raw.ingest),
    tapd: normalizeTapd(raw.tapd, { projects, tapd }),
    doc: normalizeDoc(raw.doc),
    limits: normalizeLimits(raw.limits),
    paths: { dir, ledgerFile: join(dir, 'ledger.json') },
  };
}
