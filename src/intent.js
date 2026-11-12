// Pure intent classification for the poll loop. The engine decides what to do
// with the answer; this module only separates a requirement document from a
// troubleshooting request so a link can never fall into the code-analysis flow.

import { allowedDocument, extractFileAttachment } from './m1-input.js';
import { extractImageKeys, extractPlainText, hasTrigger } from './trigger.js';

const URL_PATTERN = /https?:\/\/[^\s<>"'）)】\]]+/gi;
const DOC_PATH = /^\/(docx|wiki|sheets)\/([A-Za-z0-9]{10,})/;
const EXPLICIT_FAULT = /故障排查|故障排除/;

export function extractDocLinks(text, documentHosts) {
  const hosts = new Set(
    (Array.isArray(documentHosts) ? documentHosts : [])
      .filter((host) => typeof host === 'string' && host !== '')
      .map((host) => host.toLowerCase()),
  );
  if (hosts.size === 0 || typeof text !== 'string' || text === '') return [];

  const seen = new Set();
  const links = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[.,;!?，。；！？]+$/u, '');
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    if (!hosts.has(host)) continue;
    const path = DOC_PATH.exec(parsed.pathname);
    if (!path) continue;
    const key = `${path[1]}:${path[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ url: raw, host, kind: path[1], token: path[2] });
  }
  return links;
}

export function classifyIntent(message, {
  keyword = '', documentHosts = [], faultKeywords = [],
} = {}) {
  const text = extractPlainText(message).replace(/@_user_\d+/g, ' ');
  const addressed = hasTrigger(message, keyword);
  const links = extractDocLinks(text, documentHosts);
  const file = extractFileAttachment(message);
  const explicitFault = EXPLICIT_FAULT.test(text);
  const faultKeyword = faultKeywords.some(
    (item) => typeof item === 'string' && item !== '' && text.toLowerCase().includes(item.toLowerCase()),
  );
  const hasImage = extractImageKeys(message).length > 0;

  if (explicitFault && addressed) {
    return { kind: 'fault', reason: 'explicit', addressed, links, file };
  }
  if (links.length > 0 || (file !== null && allowedDocument(file.fileName))) {
    return { kind: 'm1_document', reason: 'document', addressed, links, file };
  }
  if (addressed && faultKeyword) {
    return { kind: 'fault', reason: 'keyword', addressed, links, file };
  }
  if (addressed && hasImage) {
    return { kind: 'fault', reason: 'image', addressed, links, file };
  }
  if (addressed) {
    return { kind: 'ask', reason: 'ambiguous', addressed, links, file };
  }
  return { kind: 'none', reason: 'unaddressed', addressed, links, file };
}
