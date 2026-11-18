import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startMessageEvents } from '../src/message-events.js';

const MARKER = '[event] ready event_key=im.message.receive_v1';
const event = { type: 'im.message.receive_v1', message_id: 'om_1', chat_id: 'oc_x', content: '蔡龙 报错' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, options = {}) {
  const child = new EventEmitter();
  Object.assign(child, { pid: 43121, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const signals = [], unrefs = [];
  child.kill = (signal) => { signals.push(signal); return true; };
  child.unref = () => unrefs.push('consumer');
  const killer = new EventEmitter();
  killer.unref = () => unrefs.push('killer');
  const calls = [], seen = [], logs = [];
  const handle = startMessageEvents({
    onEvent: (value) => seen.push(value),
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    spawnImpl: (...args) => { calls.push(args); return calls.length === 1 ? child : killer; },
    ...options,
  });
  handle.ready.catch(() => {});
  handle.done.catch(() => {});
  t.after(() => { handle.stop(); child.emit('close', 0, null); });
  return { child, killer, handle, seen, calls, logs, signals, unrefs };
}

async function makeReady(f) {
  f.child.stderr.write(`${MARKER}\n`);
  await f.handle.ready;
}

async function finish(f) {
  f.handle.stop();
  f.child.stdout.end();
  f.child.stderr.end();
  await tick();
  f.child.emit('exit', 0, null);
  f.child.emit('close', 0, null);
  await f.handle.done;
}

test('spawns the fixed bot message consumer and opens stdin', async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.calls[0], [
    'lark-cli', ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
    { shell: process.platform === 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  ]);
  assert.equal(f.child.stdin.writableEnded, false);
  await makeReady(f);
  await finish(f);
});

test('delivers parsed message events and ignores other event types', async (t) => {
  const f = fixture(t);
  await makeReady(f);
  f.child.stdout.write(`${JSON.stringify(event)}\n`);
  f.child.stdout.write(`${JSON.stringify({ type: 'im.message.message_read_v1', message_id: 'om_x' })}\n`);
  await tick();
  assert.deepEqual(f.seen, [event]);
  await finish(f);
});

test('an unexpected stdout EOF fails the stream', async (t) => {
  const f = fixture(t);
  await makeReady(f);
  f.child.stdout.end();
  await assert.rejects(f.handle.done, /stdout unexpected EOF/);
});

test('stop before ready rejects ready', async (t) => {
  const f = fixture(t);
  f.handle.stop();
  await assert.rejects(f.handle.ready, /stopped before ready/);
});
