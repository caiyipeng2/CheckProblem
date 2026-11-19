import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '../src/index.js';
import { initialState } from '../src/state.js';
import { CONFIRM_PROMPT, TIMEOUT_NOTICE, CANCELLED_NOTICE, BUSY_NOTICE, WORK_BUSY_NOTICE } from '../src/reply.js';

// A state that never arrives has to fail the test instead of hanging the suite.
async function waitFor(predicate, what) {
  for (let attempt = 0; attempt < 10000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Feishu create_time is a 13-digit millisecond timestamp string.
const NOW = 1793162767785;
const ANALYSIS = '【结论】配置缺失，掉落表没有 reward_1001';

// Real items carry the JSON payload at body.content, but the parser also takes
// the top-level content used by the fixtures here. `sender` may be a plain id
// or a full sender object (id / open_id / name).
function msg(id, t, text, sender = 'ou_ops') {
  return {
    message_id: id,
    create_time: String(t),
    msg_type: 'text',
    sender: typeof sender === 'string' ? { id: sender } : sender,
    content: JSON.stringify({ text }),
  };
}

function awaitingJob(overrides = {}) {
  return {
    status: 'awaiting',
    triggerMessageId: 'om_1',
    question: '奖励没到账',
    context: [],
    promptMessageId: 'om_p',
    expiresAt: NOW + 600_000,
    confirmer: null,
    ...overrides,
  };
}

// Stand-in for the 需求拆分 coordinator: the engine only owns the order in which
// it is consulted, the consumption flag decides the rest.
function requirementsStub({ handled = [], flushOrder = [] } = {}) {
  const handledIds = new Set(handled);
  const calls = { messages: [], events: [], flush: 0, idle: 0, order: [] };
  return {
    calls,
    async handleMessage(message) {
      calls.messages.push(message.message_id);
      calls.order.push(`message:${message.message_id}`);
      return handledIds.has(message.message_id);
    },
    enqueue(event) {
      calls.events.push(event);
      return true;
    },
    async flush() {
      calls.flush += 1;
      calls.order.push('flush');
      flushOrder.push('flush');
    },
    async whenIdle() {
      calls.idle += 1;
    },
  };
}

// Stand-in for the M1 coordinator: the engine only owns the order in which it
// is consulted and the workflow namespace routing.
function m1Stub({ handled = [] } = {}) {
  const handledIds = new Set(handled);
  const calls = { messages: [], events: [], flush: 0, idle: 0 };
  return {
    calls,
    async handleMessage(message) {
      calls.messages.push(message.message_id);
      return handledIds.has(message.message_id);
    },
    enqueue(event) {
      calls.events.push(event);
      return true;
    },
    async flush() {
      calls.flush += 1;
    },
    async whenIdle() {
      calls.idle += 1;
    },
  };
}

function harness(overrides = {}) {
  const { configOverrides = {}, ...engineOverrides } = overrides;
  const replies = [];
  const recalled = [];
  const saves = [];
  const logs = { info: [], warn: [], error: [] };
  const calls = { list: [], prompts: [], sync: 0 };
  const state = initialState(0);
  let now = NOW;
  let batch = [];

  const config = {
    chatId: 'oc_x',
    selfOpenId: 'ou_self',
    triggerKeyword: '蔡龙',
    fault: { keywords: ['报错', '报错日志', '崩溃', '闪退', '卡死', '卡住', '黑屏', '白屏', '进不去', '打不开', '没反应', '未到账', '没到账', '丢失', '异常', 'bug', '故障', '复现', '掉线', '支付失败', '充值失败'] },
    confirmTimeoutSec: 600,
    contextMessages: 2,
    maxReplyChars: 4000,
    // never touched: every fixture analysis fits under maxReplyChars.
    paths: {
      jobsDir: join(tmpdir(), 'checkproblem-jobs-unused'),
      imagesDir: join(tmpdir(), 'checkproblem-images-unused'),
    },
  };
  Object.assign(config, configOverrides);

  const lark = {
    listMessages: async (chatId, opts) => {
      calls.list.push({ chatId, opts });
      return batch;
    },
    reply: async (id, text) => {
      replies.push({ id, text });
      return { messageId: `om_r${replies.length}` };
    },
    recall: async (messageId) => {
      recalled.push(messageId);
    },
    getSenderName: async () => '运营A',
  };

  const engine = createEngine({
    config,
    lark,
    state,
    clock: () => now,
    log: {
      info: (line) => logs.info.push(line),
      warn: (line) => logs.warn.push(line),
      error: (line) => logs.error.push(line),
    },
    saveState: (s) => saves.push(JSON.parse(JSON.stringify(s))),
    syncRepo: async () => {
      calls.sync += 1;
      return { commit: 'abc1234', provenance: 'master@abc1234' };
    },
    runAnalysis: async (prompt) => {
      calls.prompts.push(prompt);
      return { text: ANALYSIS };
    },
    retrieve: engineOverrides.retrieve,
    ...engineOverrides,
  });

  return {
    engine,
    state,
    replies,
    recalled,
    saves,
    logs,
    calls,
    config,
    lark,
    setBatch: (messages) => {
      batch = messages;
    },
    setNow: (value) => {
      now = value;
    },
  };
}

test('legacy analysis prompt uses synchronized provenance rather than a configured branch', async () => {
  const h = harness({
    syncRepo: async () => ({ branch: 'feature/启动', commit: 'abc9876', dirty: 2, provenance: 'feature/启动@abc9876+2' }),
  });
  h.config.repo = { branch: 'master' };
  h.state.job = awaitingJob();
  h.setBatch([msg('om_2', NOW + 100, '确认')]);
  await h.engine.tick();
  await h.engine.whenIdle();
  assert.equal(h.calls.prompts.length, 1);
  assert.match(h.calls.prompts[0], /feature\/启动@abc9876\+2/);
  assert.doesNotMatch(h.calls.prompts[0], /master@|最新远端/);
  assert.match(h.replies.at(-1).text, /feature\/启动@abc9876\+2/);
});

test('adaptive engine history is passed in and persisted after the analysis', async () => {
  let seen;
  const h = harness({
    runAnalysis: async (prompt, repo, options) => {
      seen = options;
      return { text: ANALYSIS, history: { champion: 'deepseek', lastMs: { deepseek: 8_000 } } };
    },
  });
  h.state.engineStats = { champion: 'codex-fast', lastMs: { 'codex-fast': 20_000 } };
  h.state.job = awaitingJob();
  h.setBatch([msg('om_2', NOW + 100, '确认')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.deepEqual(seen.history, { champion: 'codex-fast', lastMs: { 'codex-fast': 20_000 } });
  assert.deepEqual(h.state.engineStats, { champion: 'deepseek', lastMs: { deepseek: 8_000 } });
  assert.ok(h.saves.some((saved) => saved.engineStats?.champion === 'deepseek'));
});

test('a trigger spawns the confirmation prompt and an awaiting job', async () => {
  const h = harness();
  h.setBatch([msg('om_1', 100, '  蔡龙 奖励没到账  ')]);

  await h.engine.tick();

  assert.deepEqual(h.replies, [{ id: 'om_1', text: CONFIRM_PROMPT }]);
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.triggerMessageId, 'om_1');
  assert.equal(h.state.job.question, '蔡龙 奖励没到账');
  assert.equal(h.state.job.promptMessageId, 'om_r1');
  assert.deepEqual(h.state.job.context, []);
  assert.equal(h.state.job.expiresAt, NOW + 600 * 1000);
  assert.equal(h.state.job.confirmer, null);
  assert.deepEqual(h.state.lastSeen, { createTimeMs: 100, messageId: 'om_1' });
  assert.deepEqual(h.calls.list, [{ chatId: 'oc_x', opts: { pageSize: 50 } }]);
  assert.equal(h.saves.at(-1).job.triggerMessageId, 'om_1');
});

test('messages from the bot itself never trigger', async () => {
  const h = harness();
  h.setBatch([msg('om_1', 100, '蔡龙 奖励没到账', 'ou_self')]);

  await h.engine.tick();

  assert.equal(h.replies.length, 0);
  assert.equal(h.state.job, null);
  // The chatter is still consumed, so it is not re-read on every poll.
  assert.deepEqual(h.state.lastSeen, { createTimeMs: 100, messageId: 'om_1' });
});

test('a bare @mention triggers through mentions[] even when the body only has a placeholder', async () => {
  const h = harness();
  const mention = msg('om_1', 100, '@_user_1 奖励没到账');
  mention.mentions = [{ id: 'ou_cl', name: '蔡龙' }];
  h.setBatch([mention]);

  await h.engine.tick();

  assert.equal(h.replies.length, 1);
  assert.equal(h.replies[0].text, CONFIRM_PROMPT);
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.question, '@_user_1 奖励没到账');
});

test('a confirm runs the analysis and replies to the trigger with the footer', async () => {
  const h = harness();
  const lookup = [];
  h.lark.getSenderName = async (openId) => {
    lookup.push(openId);
    return '运营A';
  };
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.state.job, null);
  assert.deepEqual(lookup, ['ou_ops']);
  assert.equal(h.calls.sync, 1);
  assert.equal(h.calls.prompts.length, 1);

  const result = h.replies.at(-1);
  assert.equal(result.id, 'om_1');
  assert.match(result.text, /【结论】配置缺失/);
  assert.match(result.text, /^【结论】配置缺失/);
  assert.match(result.text, /—— 蔡龙自动分析 · master@abc1234 · 由 运营A 确认$/);

  // `running` is persisted before the long-running work, so a crash on the next
  // start is recognisable.
  assert.ok(h.saves.some((s) => s.job?.status === 'running'));
  assert.equal(h.saves.at(-1).job, null);
  assert.deepEqual(h.state.lastSeen, { createTimeMs: NOW + 100, messageId: 'om_2' });
});

test('a clipped reply keeps the footer and the archive holds the full text', async () => {
  const jobsDir = mkdtempSync(join(tmpdir(), 'checkproblem-jobs-'));
  const h = harness();
  h.config.maxReplyChars = 50;
  h.config.paths = { jobsDir, imagesDir: join(jobsDir, 'images-unused') };
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  const footer = '—— 蔡龙自动分析 · master@abc1234 · 由 运营A 确认';
  const reply = h.replies.at(-1);
  assert.equal(reply.id, 'om_1');
  assert.equal(reply.text, `【结论】配置缺失，掉落\n\n${footer}`);
  assert.ok(reply.text.endsWith(footer), 'the clipped reply keeps the footer');
  assert.ok(reply.text.length <= 50, 'the clipped reply respects maxReplyChars');

  const archived = readFileSync(join(jobsDir, 'om_1.md'), 'utf8');
  assert.equal(archived, `${ANALYSIS}\n\n${footer}`);
});

test('a cancel replies with the notice and clears the job', async () => {
  const h = harness();
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '取消', 'ou_ops')]);

  await h.engine.tick();

  assert.equal(h.state.job, null);
  assert.deepEqual(h.replies, [{ id: 'om_1', text: CANCELLED_NOTICE }]);
  assert.equal(h.calls.sync, 0);
  assert.equal(h.calls.prompts.length, 0);
  assert.deepEqual(h.state.lastSeen, { createTimeMs: NOW + 100, messageId: 'om_2' });
});

test('an expired job times out before any messages are read', async () => {
  const h = harness();
  h.state.job = awaitingJob({ expiresAt: NOW - 1 });
  let readsWhenNoticed = -1;
  h.lark.reply = async (id, text) => {
    if (text === TIMEOUT_NOTICE) readsWhenNoticed = h.calls.list.length;
    h.replies.push({ id, text });
    return { messageId: 'om_t' };
  };
  h.setBatch([]);

  await h.engine.tick();

  assert.equal(readsWhenNoticed, 0, 'timeout notice must not wait for the poll');
  assert.deepEqual(h.replies, [{ id: 'om_1', text: TIMEOUT_NOTICE }]);
  assert.equal(h.state.job, null);
  assert.equal(h.saves.at(-1).job, null);
});

test('a failed timeout notice does not wedge the loop and a new trigger still works', async () => {
  const h = harness();
  h.state.job = awaitingJob({ expiresAt: NOW - 1 });
  let failing = true;
  h.lark.reply = async (id, text) => {
    if (failing) throw new Error('reply api down');
    h.replies.push({ id, text });
    return { messageId: 'om_r1' };
  };
  h.setBatch([]);

  await h.engine.tick();

  assert.equal(h.state.job, null, 'the job is cleared even when the notice fails');
  assert.equal(h.calls.list.length, 1, 'the tick still reaches the poll');
  assert.ok(h.logs.error.some((line) => /cannot deliver notice/.test(line)));

  failing = false;
  h.setNow(NOW + 100);
  h.setBatch([msg('om_9', NOW + 100, '蔡龙 再查一次 报错')]);
  await h.engine.tick();

  assert.equal(h.calls.list.length, 2, 'the next tick polls normally');
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.triggerMessageId, 'om_9');
  assert.deepEqual(h.replies, [{ id: 'om_9', text: CONFIRM_PROMPT }]);
});

test('an analysis failure replies with the reason and clears the job', async () => {
  const h = harness({
    runAnalysis: async () => {
      throw new Error('codex exec failed (exit 1): boom');
    },
  });
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.state.job, null);
  assert.equal(h.calls.sync, 1);
  const last = h.replies.at(-1);
  assert.equal(last.id, 'om_1');
  assert.match(last.text, /^分析失败：codex exec failed \(exit 1\): boom$/);
  assert.deepEqual(h.recalled, ['om_r1'], 'the failure notice is withdrawn after sending');
  assert.ok(h.logs.error.some((line) => /analysis failed/.test(line)));
  assert.deepEqual(h.state.lastSeen, { createTimeMs: NOW + 100, messageId: 'om_2' });
});

test('chatter while awaiting is ignored but a later confirm in the same batch runs', async () => {
  const h = harness();
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([
    msg('om_2', NOW + 100, '这个我也遇到了'),
    msg('om_3', NOW + 200, '蔡龙 快点看 崩溃'),
    msg('om_4', NOW + 300, '确认', 'ou_ops'),
  ]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.replies.length, 2, 'the dropped question gets one notice, the confirm gets the result');
  assert.deepEqual(h.replies[0], { id: 'om_3', text: BUSY_NOTICE }, 'plain chatter draws nothing');
  assert.equal(h.replies[1].id, 'om_1');
  assert.match(h.replies[1].text, /master@abc1234/);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.state.job, null);
});

test('a second trigger while awaiting gets the busy notice and does not replace the job', async () => {
  const h = harness();
  h.state.job = awaitingJob({ promptMessageId: 'om_p1' });
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([
    msg('om_2', NOW + 100, '蔡龙 另一个问题 报错'),
    msg('om_3', NOW + 200, '随便聊聊'),
  ]);

  await h.engine.tick();

  assert.equal(h.replies.length, 1, 'one notice for the dropped question, nothing for chatter');
  assert.equal(h.replies[0].id, 'om_2');
  assert.equal(h.replies[0].text, BUSY_NOTICE);
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.triggerMessageId, 'om_1');
  assert.equal(h.state.job.promptMessageId, 'om_p1');
  assert.deepEqual(h.state.lastSeen, { createTimeMs: NOW + 200, messageId: 'om_3' });
});

test('context lines from preceding messages reach the prompt', async () => {
  const h = harness();
  h.state.lastSeen = { createTimeMs: 0, messageId: '' };
  const batch = [
    msg('om_0', 100, '今天的活动出问题了', 'ou_early'),
    msg('om_1', 110, '活动奖励有点奇怪', { id: 'ou_1', name: '小明' }),
    msg('om_2', 120, '已经收到三例', 'ou_2'),
    msg('om_3', 130, '蔡龙 帮看一下 报错', 'ou_3'),
  ];
  h.setBatch(batch);

  await h.engine.tick();
  assert.deepEqual(h.state.job.context, ['小明: 活动奖励有点奇怪', 'ou_2: 已经收到三例']);

  h.setNow(NOW + 1000);
  h.setBatch([...batch, msg('om_4', NOW + 1000, '确认', 'ou_ops')]);
  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.calls.prompts.length, 1);
  const prompt = h.calls.prompts[0];
  assert.match(prompt, /- 小明: 活动奖励有点奇怪/);
  assert.match(prompt, /- ou_2: 已经收到三例/);
  assert.doesNotMatch(prompt, /今天的活动出问题了/, 'context is capped at contextMessages');
  assert.match(prompt, /蔡龙 帮看一下/);
});

test('an interrupted running job is reported and cleared on the first tick only', async () => {
  const h = harness();
  h.state.job = {
    status: 'running',
    triggerMessageId: 'om_1',
    question: '奖励没到账',
    context: [],
    promptMessageId: 'om_p',
    expiresAt: NOW,
    confirmer: null,
  };
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '蔡龙 再查一次 报错')]);

  await h.engine.tick();

  assert.deepEqual(h.replies[0], { id: 'om_1', text: '上次分析中断，请重新发起' });
  // The tick continues after recovery: the fresh trigger is picked up at once.
  assert.deepEqual(h.replies[1], { id: 'om_2', text: CONFIRM_PROMPT });
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.triggerMessageId, 'om_2');

  // Re-seed a `running` job: after the first tick state.job is `awaiting`, so
  // without this the assertion below would pass even if the firstTick guard
  // were deleted.
  h.state.job = { ...awaitingJob(), status: 'running', triggerMessageId: 'om_9' };
  await h.engine.tick();
  assert.equal(h.replies.length, 2, 'recovery must not repeat on later ticks');
});

test('a failed interrupted notice still clears the running job and keeps polling', async () => {
  const h = harness();
  h.state.job = { ...awaitingJob(), status: 'running', triggerMessageId: 'om_1' };
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.lark.reply = async () => {
    throw new Error('message recalled');
  };
  h.setBatch([]);

  await h.engine.tick();

  assert.equal(h.state.job, null);
  assert.equal(h.calls.list.length, 1);
  assert.ok(h.logs.error.some((line) => /cannot deliver notice/.test(line)));
  assert.equal(h.replies.length, 0);
});

test('a tick already in flight makes the next tick return immediately', async () => {
  const h = harness();
  let release = () => {};
  let listCalls = 0;
  h.lark.listMessages = () => {
    listCalls += 1;
    if (listCalls === 1) {
      return new Promise((resolve) => {
        release = () => resolve([]);
      });
    }
    return Promise.resolve([]);
  };

  const first = h.engine.tick();
  const second = h.engine.tick();

  try {
    await second;
    assert.equal(listCalls, 1, 'the overlapping tick must not poll');
  } finally {
    release();
  }
  await first;

  // The guard clears, so the next poll works normally (second call: the
  // overlapping tick never reached listMessages).
  await h.engine.tick();
  assert.equal(listCalls, 2);
});

test('a stalled poll warns once per overlap and the flag clears when it finishes', async () => {
  const h = harness();
  let release = () => {};
  h.lark.listMessages = () =>
    new Promise((resolve) => {
      release = () => resolve([]);
    });
  const stalled = () => h.logs.warn.filter((line) => /poll still running after/.test(line));

  const first = h.engine.tick();
  h.setNow(NOW + 15_000);
  await h.engine.tick();
  h.setNow(NOW + 30_000);
  await h.engine.tick();

  assert.equal(stalled().length, 1, 'one line per overlap, not one per skipped tick');
  assert.match(stalled()[0], /15000ms/, 'the line reports how long the tick has been stuck');

  release();
  await first;

  // A later stall is a new overlap and must be reported again.
  let releaseAgain = () => {};
  h.lark.listMessages = () =>
    new Promise((resolve) => {
      releaseAgain = () => resolve([]);
    });
  const next = h.engine.tick();
  h.setNow(NOW + 45_000);
  await h.engine.tick();
  assert.equal(stalled().length, 2, 'the already-warned flag is cleared when the tick finishes');
  releaseAgain();
  await next;
});

test('a skipped tick stays silent while an analysis is legitimately running', async () => {
  const h = harness();
  // Consume the crash-recovery pass so the seeded `running` job survives.
  await h.engine.tick();
  h.state.job = { ...awaitingJob(), status: 'running' };

  let release = () => {};
  h.lark.listMessages = () =>
    new Promise((resolve) => {
      release = () => resolve([]);
    });

  const first = h.engine.tick();
  h.setNow(NOW + 15_000);
  await h.engine.tick();
  await h.engine.tick();

  assert.equal(h.logs.warn.filter((line) => /poll still running after/.test(line)).length, 0);
  release();
  await first;
});

test('the footer falls back to the open_id when the lookup returns no name', async () => {
  const h = harness();
  const looked = [];
  h.lark.getSenderName = async (openId) => {
    looked.push(openId);
    return '';
  };
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.deepEqual(looked, ['ou_ops']);
  assert.match(h.replies.at(-1).text, /由 ou_ops 确认$/);
});

test('a throwing name lookup never blocks the analysis', async () => {
  const h = harness();
  h.lark.getSenderName = async () => {
    throw new Error('contact api down');
  };
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.state.job, null);
  assert.equal(h.calls.prompts.length, 1);
  assert.match(h.replies.at(-1).text, /由 ou_ops 确认$/);
  assert.ok(h.logs.warn.some((line) => /confirmer lookup failed/.test(line)));
});

test('unrelated chatter only advances the cursor', async () => {
  const h = harness();
  h.setBatch([msg('om_1', 100, '早上好'), msg('om_2', 200, '收到')]);

  await h.engine.tick();

  assert.equal(h.replies.length, 0);
  assert.equal(h.state.job, null);
  assert.deepEqual(h.state.lastSeen, { createTimeMs: 200, messageId: 'om_2' });
});

test('the local search digest reaches the prompt sent to the model', async () => {
  const h = harness({
    retrieve: async (question) => ({
      terms: ['奖励'],
      files: [{ path: 'Assets/Config/Reward.cs', lines: [{ line: 12, text: 'reward_1001' }] }],
      digest: 'Assets/Config/Reward.cs\n  12: reward_1001',
      note: '',
    }),
  });
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.calls.prompts.length, 1);
  assert.match(h.calls.prompts[0], /【本地检索线索】/);
  assert.match(h.calls.prompts[0], /reward_1001/);
  assert.ok(h.logs.info.some((line) => /search: 1 terms, 1 files/.test(line)));
});

test('a failing search does not cost the analysis', async () => {
  const h = harness({
    retrieve: async () => {
      throw new Error('git exploded');
    },
  });
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, '确认', 'ou_ops')]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(h.calls.prompts.length, 1, 'the analysis still runs');
  assert.match(h.calls.prompts[0], /本地检索线索】（无/);
  assert.ok(h.logs.warn.some((line) => /search failed: git exploded/.test(line)));
  assert.equal(h.state.job, null);
});

test('a screenshot posted before 确认 reaches the legacy analysis and is cleaned up', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cp-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let seen;
  const h = harness({
    runAnalysis: async (prompt, repo, options) => {
      seen = { prompt, options };
      return { text: ANALYSIS };
    },
  });
  h.config.paths.imagesDir = join(root, 'images');
  h.lark.downloadImage = async ({ outputPath }) => {
    const path = `${outputPath}.png`;
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return { path };
  };

  const trigger = msg('om_1', NOW, 'uid：16115645 奖励没到账');
  const image = {
    message_id: 'om_img',
    create_time: String(NOW + 100),
    msg_type: 'image',
    sender: { id: 'ou_ops' },
    content: JSON.stringify({ image_key: 'img_v3_a' }),
  };
  h.setBatch([trigger]);
  await h.engine.tick();
  h.setBatch([trigger, image]);
  await h.engine.tick();

  assert.deepEqual(h.state.job.images, [{ messageId: 'om_img', fileKey: 'img_v3_a' }]);

  h.setBatch([trigger, image, msg('om_2', NOW + 200, '确认')]);
  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(seen.options.images.length, 1);
  assert.match(seen.prompt, /【群内截图】/);
  assert.match(h.replies.at(-1).text, /配置缺失/);
  assert.equal(existsSync(join(root, 'images', 'om_1')), false);
});

test('a planning command consumed by the coordinator never opens a bug card', async () => {
  const requirements = requirementsStub({ handled: ['om_plan'] });
  const h = harness({ requirements });
  h.setBatch([msg('om_plan', 100, '蔡龙 拆分需求 https://x.feishu.cn/docx/abc')]);

  await h.engine.tick();

  assert.deepEqual(h.replies, []);
  assert.equal(h.state.job, null);
  assert.deepEqual(h.state.lastSeen, { createTimeMs: 100, messageId: 'om_plan' });
  assert.deepEqual(requirements.calls.messages, ['om_plan']);
});

test('a planning command the coordinator did not consume still never falls into the trigger path', async () => {
  const requirements = requirementsStub({ handled: [] });
  const h = harness({ requirements });
  h.setBatch([
    msg('om_plan', 100, '蔡龙 拆分需求 https://x.feishu.cn/docx/abc'),
    msg('om_2', 200, '蔡龙 奖励没到账'),
  ]);

  await h.engine.tick();

  assert.ok(!h.replies.some(({ id }) => id === 'om_plan'), 'the planning command draws no prompt');
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.triggerMessageId, 'om_2', 'the later plain question still works');
});

test('a planning command behind punctuation or a polite word still never enters the bug flow', async () => {
  const requirements = requirementsStub({ handled: [] });
  const h = harness({ requirements });
  h.setBatch([
    msg('om_colon', 100, '蔡龙：拆分需求 https://x.feishu.cn/docx/abc'),
    msg('om_qing', 200, '蔡龙 请拆分需求 https://x.feishu.cn/docx/abc'),
    msg('om_bang', 300, '蔡龙 帮我修改拆分 https://x.feishu.cn/docx/abc'),
    msg('om_plain', 400, '蔡龙 奖励没到账'),
  ]);

  await h.engine.tick();

  const planningIds = new Set(['om_colon', 'om_qing', 'om_bang']);
  assert.ok(!h.replies.some(({ id }) => planningIds.has(id)), 'no planning variant draws a bug prompt');
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.state.job.triggerMessageId, 'om_plain', 'the trailing plain question still works');
});

test('asking about 拆分需求 is a question, not a planning command', async () => {
  const requirements = requirementsStub({ handled: [] });
  const h = harness({ requirements });
  h.setBatch([msg('om_ask', 100, '蔡龙 请问拆分需求是什么')]);

  await h.engine.tick();

  assert.equal(h.state.job, null, 'no job starts without a fault signal');
  assert.equal(h.replies.length, 1);
  assert.match(h.replies[0].text, /请说明要做什么/);
});

test('the coordinator recovery flush runs once before the first message is routed', async () => {
  const requirements = requirementsStub();
  const h = harness({ requirements });
  h.setBatch([msg('om_1', 100, '蔡龙 奖励没到账')]);

  await h.engine.tick();
  await h.engine.tick();

  assert.equal(requirements.calls.flush, 1, 'the one-shot recovery flush runs exactly once');
  assert.deepEqual(requirements.calls.order.slice(0, 2), ['flush', 'message:om_1']);
});

test('a running analysis is never replaced by a new question', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const analyses = [];
  const h = harness({ runAnalysis: async (prompt) => {
    analyses.push(prompt);
    await gate;
    return { text: ANALYSIS };
  } });
  h.state.lastSeen = { createTimeMs: 0, messageId: '' };
  h.setBatch([msg('om_1', 100, '蔡龙 奖励没到账')]);
  await h.engine.tick();
  h.setBatch([msg('om_1', 100, '蔡龙 奖励没到账'), msg('om_2', 200, '确认', 'ou_ops')]);
  await h.engine.tick();
  await waitFor(() => h.state.job?.status === 'running', 'the analysis to reach running');

  h.setBatch([
    msg('om_1', 100, '蔡龙 奖励没到账'),
    msg('om_2', 200, '确认', 'ou_ops'),
    msg('om_3', 300, '蔡龙 另一个问题 报错'),
  ]);
  await h.engine.tick();

  assert.equal(h.state.job.status, 'running');
  assert.equal(h.state.job.triggerMessageId, 'om_1', 'the running job is not replaced');
  assert.deepEqual(h.replies.at(-1), { id: 'om_3', text: WORK_BUSY_NOTICE });
  assert.equal(analyses.length, 1, 'the second question never reaches the model');

  release();
  await h.engine.whenIdle();
  assert.equal(h.state.job, null);
  assert.equal(analyses.length, 1, 'the running analysis is the only one, and it finishes');
  assert.deepEqual(h.state.lastSeen, { createTimeMs: 300, messageId: 'om_3' });
});

test('a live poll reports a heartbeat at most every ten minutes', async () => {
  // A dead or hung poller used to be invisible: the log simply stopped. The
  // heartbeat proves the poll itself is running, without one line per 15s tick.
  const h = harness();
  h.setBatch([]);
  await h.engine.tick();
  const heartbeats = () => h.logs.info.filter((line) => line.includes('poll ok')).length;
  assert.equal(heartbeats(), 1);

  h.setNow(NOW + 5 * 60_000);
  await h.engine.tick();
  assert.equal(heartbeats(), 1, 'five minutes is inside the interval');

  h.setNow(NOW + 11 * 60_000);
  await h.engine.tick();
  assert.equal(heartbeats(), 2);
  assert.match(h.logs.info.find((line) => line.includes('poll ok')), /cursor=\d+ job=none/);
});

test('the M1 coordinator is offered every message before the bug flow', async () => {
  const m1 = m1Stub({ handled: ['om_1'] });
  const h = harness({ m1 });
  h.setBatch([msg('om_1', 100, 'M1提取')]);

  await h.engine.tick();

  assert.deepEqual(m1.calls.messages, ['om_1']);
  assert.equal(h.replies.length, 0, 'the bug flow never asks for confirmation');
  assert.equal(h.state.job, null);
});

test('a message consumed by requirements never reaches M1', async () => {
  const requirements = requirementsStub({ handled: ['om_1'] });
  const m1 = m1Stub({ handled: ['om_1'] });
  const h = harness({ requirements, m1 });
  h.setBatch([msg('om_1', 100, '拆分需求 https://x.feishu.cn/docx/abc')]);

  await h.engine.tick();

  assert.deepEqual(requirements.calls.messages, ['om_1']);
  assert.deepEqual(m1.calls.messages, []);
});

test('an M1 command arriving while a question is pending is consumed, not treated as chat', async () => {
  const m1 = m1Stub({ handled: ['om_2'] });
  const h = harness({ m1 });
  h.state.job = awaitingJob();
  h.state.lastSeen = { createTimeMs: NOW, messageId: 'om_1' };
  h.setBatch([msg('om_2', NOW + 100, 'M1提取')]);

  await h.engine.tick();

  assert.deepEqual(m1.calls.messages, ['om_2']);
  assert.equal(h.state.job.status, 'awaiting');
  assert.equal(h.replies.length, 0);
});

test('the M1 coordinator flushes once and is waited on by whenIdle', async () => {
  const m1 = m1Stub();
  const h = harness({ m1 });
  h.setBatch([]);

  await h.engine.tick();
  await h.engine.whenIdle();

  assert.equal(m1.calls.flush, 1);
  assert.ok(m1.calls.idle >= 1);
});

test('only the M1 namespace is routed to the M1 coordinator', () => {
  const m1 = m1Stub();
  const withM1 = harness({ m1 });
  const event = { action_value: JSON.stringify({ workflow: 'm1', action: 'review_approve' }) };

  assert.equal(withM1.engine.enqueueCardAction(event), true);
  assert.deepEqual(m1.calls.events, [event]);
  assert.equal(
    withM1.engine.enqueueCardAction({ action_value: JSON.stringify({ workflow: 'other', action: 'x' }) }),
    false,
  );

  const withoutM1 = harness();
  assert.equal(withoutM1.engine.enqueueCardAction(event), false);
});

test('an addressed message without signals asks instead of starting a job', async () => {
  const h = harness();
  h.setBatch([msg('om_1', 100, '蔡龙 这个怎么弄')]);

  await h.engine.tick();

  assert.equal(h.state.job, null);
  assert.equal(h.replies.length, 1);
  assert.match(h.replies[0].text, /请说明要做什么/);
});

test('a document link never starts troubleshooting', async () => {
  const h = harness({ configOverrides: { m1: { documentHosts: ['hellowd.feishu.cn'] } } });
  h.setBatch([msg('om_1', 100, 'https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w')]);

  await h.engine.tick();

  assert.equal(h.state.job, null);
  assert.equal(h.replies.length, 0);
});

test('an explicit fault request with a document link still starts troubleshooting', async () => {
  const h = harness({ configOverrides: { m1: { documentHosts: ['hellowd.feishu.cn'] } } });
  h.setBatch([msg('om_1', 100, '蔡龙 故障排查 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w')]);

  await h.engine.tick();

  assert.equal(h.state.job.status, 'awaiting');
  assert.deepEqual(h.replies, [{ id: 'om_1', text: CONFIRM_PROMPT }]);
});

test('an explicit fault request with a document link is not offered to M1', async () => {
  const m1 = m1Stub({ handled: ['om_1'] });
  const h = harness({ m1, configOverrides: { m1: { documentHosts: ['hellowd.feishu.cn'] } } });
  h.setBatch([msg('om_1', 100, '蔡龙 故障排查 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w')]);

  await h.engine.tick();

  assert.deepEqual(m1.calls.messages, []);
  assert.equal(h.state.job.status, 'awaiting');
});

test('a document link still reaches troubleshooting when M1 is off', async () => {
  const h = harness({ configOverrides: { m1: { documentHosts: ['hellowd.feishu.cn'] } } });
  h.setBatch([msg('om_1', 100, '蔡龙 报错 https://hellowd.feishu.cn/docx/OCgddiDEfo9jojxG5v1cMsh5n1w')]);

  await h.engine.tick();

  assert.equal(h.state.job.status, 'awaiting');
});

test('an event follow-up reuses the preceding document link when the link event was lost', async () => {
  const consumed = [];
  const m1 = {
    async handleMessage(message) {
      let text = '';
      try {
        text = JSON.parse(message.body?.content ?? message.content ?? '{}').text ?? '';
      } catch {
        text = '';
      }
      consumed.push(text);
      return text.includes('hellowd.feishu.cn/docx/');
    },
  };
  const h = harness({
    m1,
    configOverrides: {
      intake: { eventChats: ['oc_evt'] },
      m1: { documentHosts: ['hellowd.feishu.cn'] },
    },
  });
  h.setBatch([]);
  await h.engine.tick();

  const link = {
    ...msg('om_link', NOW, 'https://hellowd.feishu.cn/docx/M8QOd2M4HoX2KxxHpmXc6krcnzc', 'ou_planner'),
    chat_id: 'oc_evt',
  };
  const follow = {
    ...msg('om_follow', NOW + 100, '蔡龙 帮我分析这份文档', 'ou_planner'),
    chat_id: 'oc_evt',
  };

  const result = await h.engine.handleEventMessage(follow, { batch: [link, follow] });

  assert.equal(result, true);
  assert.equal(consumed.length, 2);
  assert.match(consumed[1], /M8QOd2M4HoX2KxxHpmXc6krcnzc/);
  assert.match(consumed[1], /帮我分析这份文档/);
  assert.equal(
    h.replies.some((reply) => /请说明要做什么/.test(reply.text)),
    false,
    'the follow-up must not fall back to the fault intent card',
  );
});
