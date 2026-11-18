import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeM1 } from '../src/m1-config.js';
import { loadConfig } from '../src/config.js';

const projects = [{ id: 'weapon', name: '武器店' }, { id: 'gear', name: '齿轮' }];
const tapd = {
  tokenFile: 'C:/secret/tapd.token',
  workspaces: { weapon: { workspaceId: '59180547' } },
};
const ROOT = join('tmp', 'service-root');
const PACKAGE_ROOT = 'E:/Ai-Test-Agent';

const base = () => ({
  enabled: true,
  allowedSenders: ['ou_sender'],
  reviewers: ['ou_reviewer'],
  python: {
    executable: 'python',
    packageRoot: PACKAGE_ROOT,
    providerConfig: 'C:/secret/m1-provider.json',
  },
  tapd: {
    enabled: true,
    workspaces: { weapon: { categoryId: -1, type: '功能测试', creator: '蔡逸鹏' } },
  },
});

const options = (extra = {}) => ({
  projects,
  tapd,
  root: ROOT,
  exists: (path) => path === PACKAGE_ROOT,
  ...extra,
});

function messageOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.message;
  }
  assert.fail('expected configuration to be rejected');
}

function assertFieldError(fn, field) {
  const message = messageOf(fn);
  assert.match(message, /^config: m1\./);
  assert.ok(message.includes(field), message);
  return message;
}

test('an absent m1 block leaves the feature off', () => {
  assert.equal(normalizeM1(undefined, options()), undefined);
});

test('a non-object m1 block is rejected', () => {
  const message = messageOf(() => normalizeM1([], options()));
  assert.match(message, /^config: m1 must be an object/);
});

test('a disabled block normalizes to defaults without requiring identities', () => {
  const m1 = normalizeM1({ enabled: false }, options());

  assert.equal(m1.enabled, false);
  assert.deepEqual(m1.allowedSenders, []);
  assert.deepEqual(m1.reviewers, []);
  assert.equal(m1.model.allow, false);
  assert.equal(m1.python.executable, 'python');
  assert.equal(m1.python.apiKeyFile, '');
  assert.equal(m1.python.timeoutMs, 300_000);
  assert.equal(m1.python.extractTimeoutMs, 120_000);
  assert.equal(m1.tapd, undefined);
  assert.deepEqual(m1.doc, {
    enabled: true, folderToken: '', ledgerTitle: 'M1 分析台账',
    linkShareEntity: 'tenant_editable', externalAccess: false,
  });
  assert.deepEqual(m1.limits, {
    maxDocumentBytes: 20 * 1024 * 1024,
    maxCasesPerBatch: 50,
    tapdCaseTimeoutMs: 15_000,
    casePageSize: 5,
  });
  assert.equal(m1.paths.dir, join(ROOT, 'state', 'm1'));
  assert.equal(m1.paths.ledgerFile, join(ROOT, 'state', 'm1', 'ledger.json'));
});

test('a non-boolean enabled value is rejected', () => {
  assertFieldError(() => normalizeM1({ enabled: 'yes' }, options()), 'enabled');
});

test('enabled requires at least one allowed sender', () => {
  const raw = base();
  delete raw.allowedSenders;
  assertFieldError(() => normalizeM1(raw, options()), 'allowedSenders');
});

test('enabled requires at least one reviewer', () => {
  const raw = base();
  delete raw.reviewers;
  assertFieldError(() => normalizeM1(raw, options()), 'reviewers');
});

test('an enabled block requires an absolute existing packageRoot', () => {
  const relative = base();
  relative.python.packageRoot = 'Ai-Test-Agent';
  assertFieldError(() => normalizeM1(relative, options()), 'packageRoot');

  const missing = base();
  missing.python.packageRoot = 'E:/Nowhere';
  assertFieldError(() => normalizeM1(missing, options()), 'packageRoot');
});

test('python.apiKeyFile is normalized to an absolute path', () => {
  const raw = base();
  raw.python.apiKeyFile = 'C:/secret/deepseek.key';
  assert.equal(normalizeM1(raw, options()).python.apiKeyFile, 'C:/secret/deepseek.key');
});

test('a relative python.apiKeyFile is rejected', () => {
  const raw = base();
  raw.python.apiKeyFile = 'secrets/deepseek.key';
  assertFieldError(() => normalizeM1(raw, options()), 'apiKeyFile');
});

test('a valid block normalizes seconds to milliseconds and resolves paths', () => {
  const raw = base();
  raw.python.timeoutSec = 600;
  raw.python.extractTimeoutSec = 90;
  raw.model = { allow: true };
  raw.storeDir = 'state/custom-m1';
  raw.limits = { casePageSize: 3, maxCasesPerBatch: 10 };
  raw.tapd.defectQuery = { createdAfterDays: 7, maxPages: 2 };

  const m1 = normalizeM1(raw, options());

  assert.equal(m1.python.timeoutMs, 600_000);
  assert.equal(m1.python.extractTimeoutMs, 90_000);
  assert.equal(m1.model.allow, true);
  assert.equal(m1.paths.dir, join(ROOT, 'state', 'custom-m1'));
  assert.equal(m1.limits.casePageSize, 3);
  assert.equal(m1.limits.maxCasesPerBatch, 10);
  assert.equal(m1.limits.tapdCaseTimeoutMs, 15_000);
  assert.deepEqual(m1.tapd.defectQuery, { createdAfterDays: 7, maxPages: 2 });
  assert.deepEqual(m1.tapd.workspaces.weapon, {
    workspaceId: '59180547',
    categoryId: -1,
    type: '功能测试',
    creator: '蔡逸鹏',
  });
});

test('tapd entries must reference configured projects and workspaces', () => {
  const unknown = base();
  unknown.tapd.workspaces.unknown = {};
  assertFieldError(() => normalizeM1(unknown, options()), 'unknown');

  const noWorkspace = base();
  noWorkspace.tapd.workspaces.gear = {};
  assertFieldError(() => normalizeM1(noWorkspace, options()), 'gear');
});

test('enabled tapd requires a token file and at least one workspace', () => {
  const noToken = base();
  noToken.tapd.workspaces = { weapon: {} };
  const message = messageOf(() => normalizeM1(noToken, {
    ...options(),
    tapd: { workspaces: { weapon: { workspaceId: '59180547' } } },
  }));
  assert.match(message, /tokenFile/);

  const empty = base();
  empty.tapd.workspaces = {};
  assertFieldError(() => normalizeM1(empty, options()), 'workspaces');
});

test('limits reject non-positive values', () => {
  const raw = base();
  raw.limits = { maxCasesPerBatch: 0 };
  assertFieldError(() => normalizeM1(raw, options()), 'maxCasesPerBatch');
});

test('loadConfig attaches a normalized m1 block and leaves it absent otherwise', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-m1-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');

  writeFileSync(file, JSON.stringify({ chatId: 'oc_chat', selfOpenId: 'ou_self' }));
  assert.equal(loadConfig(file).m1, undefined);

  writeFileSync(file, JSON.stringify({
    chatId: 'oc_chat',
    selfOpenId: 'ou_self',
    m1: {
      enabled: false,
      storeDir: 'state/m1',
    },
  }));
  const config = loadConfig(file);
  assert.equal(config.m1.enabled, false);
  assert.equal(config.m1.paths.dir, join(dir, 'state', 'm1'));
});

test('document hosts, auto senders and ingest limits are normalized', () => {
  const raw = base();
  raw.model = { allow: true };
  raw.documentHosts = ['Hellowd.Feishu.CN', 'hellowd.feishu.cn'];
  raw.auto = { enabled: true, senders: ['南柯', 'ou_dingke'] };
  raw.ingest = { maxVideos: 1, framesPerVideo: 4 };

  const m1 = normalizeM1(raw, options());

  assert.deepEqual(m1.documentHosts, ['hellowd.feishu.cn']);
  assert.deepEqual(m1.auto, { enabled: true, senders: ['南柯', 'ou_dingke'] });
  assert.equal(m1.ingest.maxVideos, 1);
  assert.equal(m1.ingest.framesPerVideo, 4);
  assert.equal(m1.ingest.maxLinkedDocs, 3);
  assert.equal(m1.ingest.ffmpeg, 'ffmpeg');
});

test('auto triggering requires model permission and a sender list', () => {
  const noPermission = base();
  noPermission.auto = { enabled: true, senders: ['南柯'] };
  assertFieldError(() => normalizeM1(noPermission, options()), 'model.allow');

  const noSenders = base();
  noSenders.model = { allow: true };
  noSenders.auto = { enabled: true, senders: [] };
  assertFieldError(() => normalizeM1(noSenders, options()), 'senders');
});

test('document hosts must be bare hostnames', () => {
  const raw = base();
  raw.documentHosts = ['https://hellowd.feishu.cn'];
  assertFieldError(() => normalizeM1(raw, options()), 'documentHosts');
});

test('loadConfig attaches default fault keywords and lets them be overridden', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-fault-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');

  writeFileSync(file, JSON.stringify({ chatId: 'oc_chat', selfOpenId: 'ou_self' }));
  const defaults = loadConfig(file).fault;
  assert.ok(defaults.keywords.includes('崩溃'));
  assert.ok(defaults.keywords.includes('未到账'));

  writeFileSync(file, JSON.stringify({
    chatId: 'oc_chat',
    selfOpenId: 'ou_self',
    fault: { keywords: ['卡死'] },
  }));
  assert.deepEqual(loadConfig(file).fault.keywords, ['卡死']);
});

test('an empty document folder token means my_library', () => {
  const raw = base();
  raw.doc = { enabled: true, folderToken: '' };
  assert.equal(normalizeM1(raw, options()).doc.folderToken, '');
});
