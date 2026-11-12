// Pure M1 input helpers: which message is the command, which message carries a
// document, and what name may be written under the run directory. No I/O.

const FILE_KEY = /^file_[A-Za-z0-9_-]{1,200}$/;
const DOCUMENT_NAME = /^[^/\\]+\.(docx|md|markdown|txt)$/i;
const COMMAND = /^m1(提取|分析)$/i;
const LEADING_SEPARATORS = /^[\s:：,，、。.；;！!？?~～\-—…]+/u;
const POLITE_PREFIX = /^(?:请|帮我|帮忙|麻烦)+/u;

function parseBody(message) {
  const raw = message?.body?.content ?? message?.content ?? '';
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function textOf(message) {
  if (message?.msg_type !== 'text') return '';
  const data = parseBody(message);
  return typeof data?.text === 'string' ? data.text : '';
}

export function m1CommandOf(message, { keyword = '' } = {}) {
  let text = textOf(message).replace(/@_user_\d+/g, ' ').trim();
  if (typeof keyword === 'string' && keyword !== '' && text.startsWith(keyword)) {
    text = text.slice(keyword.length).trim();
  }
  text = text.replace(LEADING_SEPARATORS, '');
  text = text.replace(POLITE_PREFIX, '');
  text = text.replace(LEADING_SEPARATORS, '');
  const match = COMMAND.exec(text);
  if (!match) return null;
  return match[1] === '提取' ? 'extract' : 'analyze';
}

export function extractFileAttachment(message) {
  if (message?.msg_type !== 'file') return null;
  const data = parseBody(message);
  const fileKey = data?.file_key;
  const fileName = data?.file_name;
  if (typeof fileKey !== 'string' || !FILE_KEY.test(fileKey)) return null;
  if (typeof fileName !== 'string' || fileName.trim() === '') return null;
  return {
    fileKey,
    fileName: fileName.trim(),
    fileSize: Number.isFinite(data?.file_size) ? data.file_size : 0,
  };
}

export function allowedDocument(fileName) {
  return typeof fileName === 'string' && DOCUMENT_NAME.test(fileName);
}

export function safeSourceName(fileName) {
  const base = String(fileName ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9\u4e00-\u9fff._-]/gu, '_').replace(/^\.+/, '');
  if (cleaned === '') return 'source';
  return cleaned.slice(0, 120);
}
