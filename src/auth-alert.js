// When the user identity disappears, tell the owner once and start the
// device-code login from the reminder itself. The poll keeps running; when the
// owner authorizes, the next lark-cli call picks up the token and recovers.

const AUTH_MISSING = /need_user_authorization|token_missing/i;
const LINK_COOLDOWN_MS = 15 * 60 * 1000;
const DEVICE_POLL_MS = 10 * 60 * 1000;
const NO_NOTICE_ENV = {
  LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
  LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
};

export function isAuthMissing(error) {
  return AUTH_MISSING.test(String(error?.message ?? error ?? ''));
}

export function createAuthAlert({
  config, run, sendText, log = null, clock = Date.now,
} = {}) {
  let active = false;
  let lastLinkAt = 0;

  function noticeText(url) {
    const lines = [
      '蔡龙的飞书用户授权已过期，主群轮询已停止。',
    ];
    if (url !== '') {
      lines.push('请在 10 分钟内打开链接完成授权：', url, '完成后服务会自动恢复，不需要重启。');
    } else {
      lines.push('自动生成授权链接失败。');
    }
    lines.push('如果链接失效，请在终端运行：lark-cli auth login --recommend');
    return lines.join('\n');
  }

  async function sendReminder(url) {
    const owner = config?.selfOpenId;
    if (typeof owner !== 'string' || owner === '') {
      log?.error?.('auth reminder has no selfOpenId');
      return false;
    }
    try {
      await sendText(owner, noticeText(url));
      return true;
    } catch (err) {
      log?.error?.(`auth reminder failed: ${err?.message ?? err}; run lark-cli auth login --recommend if needed`);
      return false;
    }
  }

  async function startFlow() {
    let link = null;
    try {
      const res = await run('lark-cli', ['auth', 'login', '--recommend', '--no-wait', '--json'], {
        timeoutMs: 60_000,
        env: NO_NOTICE_ENV,
        cwd: config?.root,
      });
      if (res?.code !== 0) throw new Error(`lark-cli auth login exited ${res?.code}`);
      link = JSON.parse(String(res.stdout ?? '').trim());
    } catch (err) {
      log?.warn?.(`auth link creation failed: ${err?.message ?? err}`);
    }

    const url = typeof link?.verification_url === 'string' ? link.verification_url : '';
    const deviceCode = typeof link?.device_code === 'string' ? link.device_code : '';
    lastLinkAt = clock();

    const sent = await sendReminder(url);
    if (!sent) return;
    if (url === '' || deviceCode === '') return;

    active = true;
    log?.warn?.('user authorization missing; re-auth reminder sent to owner');
    Promise.resolve(run('lark-cli', ['auth', 'login', '--device-code', deviceCode, '--json'], {
      timeoutMs: DEVICE_POLL_MS,
      env: NO_NOTICE_ENV,
      cwd: config?.root,
    })).then(
      (res) => {
        active = false;
        if (res?.code === 0) log?.info?.('user authorization completed from reminder');
        else log?.warn?.(`auth device-code poll ended with exit ${res?.code}`);
      },
      (err) => {
        active = false;
        log?.warn?.(`auth device-code poll failed: ${err?.message ?? err}`);
      },
    );
  }

  async function ensure(error) {
    if (config?.dryRun) return false;
    if (!isAuthMissing(error)) return false;
    if (active) return false;
    if (lastLinkAt !== 0 && clock() - lastLinkAt < LINK_COOLDOWN_MS) return false;
    await startFlow();
    return true;
  }

  function recovered() {
    if (!active && lastLinkAt === 0) return;
    active = false;
    lastLinkAt = 0;
    log?.info?.('user authorization recovered');
  }

  return { ensure, recovered };
}
