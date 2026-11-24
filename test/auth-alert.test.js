import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthAlert, isAuthMissing } from '../src/auth-alert.js';

const config = { selfOpenId: 'ou_owner', root: 'C:/repo' };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const authError = () => new Error('need_user_authorization (user: ou_owner)');

test('isAuthMissing recognizes user identity failures only', () => {
  assert.equal(isAuthMissing(authError()), true);
  assert.equal(isAuthMissing(new Error('token_missing')), true);
  assert.equal(isAuthMissing(new Error('HTTP 502 Bad Gateway')), false);
  assert.equal(isAuthMissing(new Error('missing scopes: im:message')), false);
});

test('an auth failure sends one private reminder and starts device-code login', async () => {
  const calls = [];
  const sends = [];
  let finishPoll;
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[0] === 'auth' && args.includes('--no-wait')) {
      return { code: 0, stdout: JSON.stringify({ verification_url: 'https://verify.example/x', device_code: 'DEV-1' }), stderr: '' };
    }
    if (args[0] === 'auth' && args.includes('--device-code')) {
      return new Promise((resolve) => { finishPoll = resolve; });
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  let now = 1_000;
  const alerts = createAuthAlert({
    config, run, log: quiet, clock: () => now,
    sendText: async (openId, text) => { sends.push({ openId, text }); },
  });

  assert.equal(await alerts.ensure(authError()), true);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].openId, 'ou_owner');
  assert.match(sends[0].text, /https:\/\/verify\.example\/x/);
  assert.ok(calls.some((call) => call.args.includes('--device-code') && call.args.includes('DEV-1')));
  assert.equal(calls.every((call) => call.opts.env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER === '1'), true);

  assert.equal(await alerts.ensure(authError()), false, 'an active flow is not restarted');
  assert.equal(sends.length, 1);

  finishPoll({ code: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  alerts.recovered();
  now += 20 * 60 * 1000;
  assert.equal(await alerts.ensure(authError()), true);
  assert.equal(sends.length, 2);
});

test('a link failure still reminds the owner to run the CLI', async () => {
  const sends = [];
  let calls = 0;
  const run = async () => {
    calls += 1;
    return { code: 1, stdout: '', stderr: 'offline' };
  };
  const alerts = createAuthAlert({
    config, run, log: quiet, clock: () => 0,
    sendText: async (openId, text) => { sends.push({ openId, text }); },
  });

  assert.equal(await alerts.ensure(new Error('token_missing')), true);
  assert.equal(calls, 1, 'only the link attempt is made');
  assert.match(sends[0].text, /lark-cli auth login --recommend/);
});

test('a non-auth failure never sends a reminder', async () => {
  const sends = [];
  const alerts = createAuthAlert({
    config,
    run: async () => { throw new Error('should not run'); },
    sendText: async (openId, text) => { sends.push({ openId, text }); },
    log: quiet,
  });

  assert.equal(await alerts.ensure(new Error('HTTP 502')), false);
  assert.equal(sends.length, 0);
});
