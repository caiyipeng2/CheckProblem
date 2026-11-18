// One-shot chat completion. The agent CLIs explore the repository themselves,
// which on a multi-gigabyte Unity project costs tens of minutes; a plain request
// over the pre-search digest answers in seconds. Read-only by construction:
// nothing here can touch the repo.

import { readFileSync } from 'node:fs';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY';
const LINE_BREAK = /\r?\n/;
const LABEL_PREFIX = /^key\s*[:：]\s*/i;
// Node's fetch gives up on a stalled response before our own AbortController
// fires, and reports only "fetch failed"; keep the real reason visible.
const TRANSPORT_TIMEOUTS = {
  UND_ERR_HEADERS_TIMEOUT: '等待响应超时（服务端长时间没有返回）',
  UND_ERR_BODY_TIMEOUT: '响应读取超时',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
};
const TRANSIENT_STATUS = new Set([502, 503, 504]);

// The key comes from an environment variable or, if that is not set, from a
// file the operator writes themselves — so a secret never has to be pasted into
// a chat transcript or committed to config. A hand-written file often carries a
// label ("key：…"), so that prefix is stripped.
export function resolveApiKey({
  apiKeyEnv = DEFAULT_KEY_ENV,
  apiKeyFile,
  env = process.env,
  readFile = (file) => readFileSync(file, 'utf8'),
} = {}) {
  const fromEnv = apiKeyEnv ? env[apiKeyEnv] : undefined;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  if (!apiKeyFile) return undefined;

  let line;
  try {
    line = String(readFile(apiKeyFile))
      .split(LINE_BREAK)
      .map((entry) => entry.trim())
      .find((entry) => entry !== '');
  } catch {
    return undefined;
  }
  if (!line) return undefined;
  const stripped = line.replace(LABEL_PREFIX, '').trim();
  return stripped === '' ? undefined : stripped;
}

// Screenshots travel as OpenAI-style content parts. A file that cannot be read
// must fail this attempt before any request is sent: a half-filled multimedia
// request only produces a confusing gateway error.
function imageParts(images) {
  return (Array.isArray(images) ? images : []).map((image) => {
    let data;
    try {
      data = readFileSync(image.path);
    } catch (err) {
      throw new Error(`截图无法读取：${image.path}（${err?.message ?? err}）`);
    }
    const mime = typeof image.mime === 'string' && image.mime !== '' ? image.mime : 'image/png';
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}` } };
  });
}

export async function askChat({
  prompt,
  images = [],
  baseUrl,
  model,
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  retries = 4,
  retryDelayMs = 2_000,
  signal,
}) {
  if (!baseUrl) throw new Error('chat 引擎缺少 baseUrl');
  if (!model) throw new Error('chat 引擎缺少 model');
  if (!apiKey) throw new Error(`chat 引擎缺少 API Key（模型 ${model}）`);
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 没有可用的 fetch');

  const parts = imageParts(images);
  const messageContent = parts.length ? [{ type: 'text', text: prompt }, ...parts] : prompt;

  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // A winning race cancels the losing request through the same controller, so
  // the gateway connection is dropped instead of left running to completion.
  const abortFromCaller = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }

  const post = async () => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: messageContent }],
        temperature: 0.2,
        stream: false,
      }),
      signal: controller.signal,
    });

    const raw = await res.text();
    if (!res.ok) {
      const failure = new Error(`${model} 返回 HTTP ${res.status}: ${raw.trim().slice(-300)}`);
      failure.status = res.status;
      throw failure;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`${model} 返回了非 JSON 响应`);
    }

    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim() === '') {
      throw new Error(`${model} 返回空内容`);
    }
    return { text: content.trim() };
  };

  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await post();
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error(`${model} 超时（${Math.round(timeoutMs / 1000)} 秒）`);
        const transportTimeout = TRANSPORT_TIMEOUTS[err?.cause?.code];
        if (transportTimeout) throw new Error(`${model} ${transportTimeout}`);
        // The gateway answers 502 while its upstream model reconnects; retrying
        // briefly turns that into a slow answer instead of a dead analysis.
        const transient = TRANSIENT_STATUS.has(err?.status) || err?.cause !== undefined;
        if (!transient || attempt >= retries) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelayMs * 2 ** attempt, 15_000)));
      }
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', abortFromCaller);
  }
}
