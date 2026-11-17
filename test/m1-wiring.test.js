import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createM1Runtime } from '../src/m1-wiring.js';
import { createWorkSlot } from '../src/work-slot.js';

function tmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'checkproblem-m1-wiring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, { tapdEnabled = true, docEnabled = true } = {}) {
  const dir = tmpDir(t);
  const m1 = {
    enabled: true,
    allowedSenders: ['ou_sender'],
    reviewers: ['ou_sender'],
    model: { allow: false },
    python: {
      executable: 'python',
      packageRoot: 'E:/Ai-Test-Agent',
      providerConfig: 'C:/secret/provider.json',
      timeoutMs: 300_000,
      extractTimeoutMs: 120_000,
    },
    tapd: {
      enabled: tapdEnabled,
      workspaces: { weapon: { workspaceId: '59180547', categoryId: -1, type: '功能测试' } },
      defectQuery: { createdAfterDays: 30, maxPages: 3 },
    },
    doc: { enabled: docEnabled, folderToken: '', ledgerTitle: 'M1 分析台账' },
    limits: { maxDocumentBytes: 1024, maxCasesPerBatch: 50, tapdCaseTimeoutMs: 15_000, casePageSize: 5 },
    paths: { dir: join(dir, 'state', 'm1'), ledgerFile: join(dir, 'state', 'm1', 'ledger.json') },
  };
  const config = {
    chatId: 'oc_chat',
    triggerKeyword: '蔡龙',
    m1,
    tapd: { tokenFile: 'C:/secret/tapd.token', workspaces: { weapon: { workspaceId: '59180547' } } },
    paths: { imagesDir: join(dir, 'tmp') },
  };
  const calls = [];
  const lark = {
    async createDocument(args) { calls.push({ op: 'create', args }); return { documentId: 'd1', url: 'https://x/d1' }; },
    async updateDocument() { return { documentId: 'd1' }; },
    async searchDocuments() { return []; },
    async sendCard() { return { messageId: 'om_card' }; },
    async updateCard() { return { messageId: 'om_card' }; },
    async reply() { return { messageId: 'om_r' }; },
  };
  return { config, lark, calls };
}

test('the runtime assembles the store, bridge, document client, TAPD client and coordinator', (t) => {
  const { config, lark } = fixture(t);

  const runtime = createM1Runtime({ config, lark, slot: createWorkSlot(), clock: () => 0 });

  assert.equal(typeof runtime.store.create, 'function');
  assert.equal(typeof runtime.bridge.extractDocument, 'function');
  assert.equal(typeof runtime.doc.createDoc, 'function');
  assert.equal(typeof runtime.tapdCases.createCase, 'function');
  assert.equal(typeof runtime.requests.handleMessage, 'function');
  assert.equal(typeof runtime.requests.enqueue, 'function');
});

test('TAPD and document clients stay off when their switches are off', async (t) => {
  const { config, lark } = fixture(t, { tapdEnabled: false, docEnabled: false });

  const runtime = createM1Runtime({ config, lark, slot: createWorkSlot(), clock: () => 0 });

  assert.equal(runtime.tapdCases, null);
  assert.equal((await runtime.doc.createDoc({ title: 't', content: 'c' })).status, 'disabled');
});
