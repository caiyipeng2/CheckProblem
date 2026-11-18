// Message-event intake: decide whether an event can matter at all, then fetch
// the raw message and its preceding context for the engine. All filtering is
// cheap and side-effect free; no model or card work happens here.

import { extractDocLinks } from './intent.js';

const M1_COMMAND = /m1(提取|分析)/i;

function mentionNames(event) {
  return (Array.isArray(event?.mentions) ? event.mentions : [])
    .map((item) => (typeof item?.name === 'string' ? item.name : ''));
}

export function isCandidate(event, {
  triggerKeyword = '', documentHosts = [],
  autoSenders = [], senderName = '',
} = {}) {
  if (!event || typeof event !== 'object') return false;
  if (event.chat_type !== undefined && event.chat_type !== 'group') return false;
  const senderType = event.sender_type;
  if (senderType === 'bot') return false;
  // Edited copies of a message are not new requests.
  if (typeof event.update_time === 'string' && event.update_time !== '') return false;

  const content = typeof event.content === 'string' ? event.content : '';
  const keyword = typeof triggerKeyword === 'string' ? triggerKeyword : '';
  const addressed = keyword !== ''
    && (content.includes(keyword) || mentionNames(event).some((name) => name.includes(keyword)));
  const auto = (Array.isArray(autoSenders) ? autoSenders : []).some((sender) => (
    (typeof event.sender_id === 'string' && event.sender_id === sender)
    || (typeof senderName === 'string' && senderName !== '' && senderName === sender)
  ));
  const docLinks = keyword === '' && documentHosts.length === 0
    ? []
    : extractDocLinks(content, documentHosts);
  const command = M1_COMMAND.test(content);
  const file = event.message_type === 'file' || event.msg_type === 'file';
  const image = event.message_type === 'image' || event.msg_type === 'image';

  // Files and images can belong to an existing command window or a pending
  // confirmation, so they are always worth fetching; the engine decides.
  if (file || image) return true;
  // A plain @ needs the engine to offer the fault/analysis selection card.
  if (addressed) return true;
  // Passive planners only trigger on a document link or an explicit M1 command.
  if (auto && (docLinks.length > 0 || command)) return true;
  // An unaddressed M1 command is left to the engine's permission check.
  if (command) return true;
  return false;
}

export async function normalizeEvent(event, { lark, contextMessages = 5 } = {}) {
  if (!event || typeof event.message_id !== 'string' || event.message_id === '') return null;
  if (typeof lark?.getMessage !== 'function') return null;
  let raw;
  try {
    raw = await lark.getMessage(event.message_id);
  } catch {
    return null;
  }
  if (!raw || typeof raw.message_id !== 'string') return null;
  const chatId = typeof raw.chat_id === 'string' && raw.chat_id !== ''
    ? raw.chat_id
    : event.chat_id;
  let context = [];
  if (Number.isInteger(contextMessages) && contextMessages > 0 && typeof lark.listMessagesAsBot === 'function') {
    try {
      const page = await lark.listMessagesAsBot(chatId, { pageSize: Math.max(contextMessages + 5, 10) });
      const created = Number(raw.create_time) || 0;
      context = page
        .filter((item) => item && Number(item.create_time) < created)
        .slice(-contextMessages);
    } catch {
      context = [];
    }
  }
  return { ...raw, chat_id: chatId, context };
}

export function createEventDeduper({ limit = 1000 } = {}) {
  const seen = new Set();
  const order = [];
  return {
    claim(messageId) {
      if (typeof messageId !== 'string' || messageId === '' || seen.has(messageId)) return false;
      seen.add(messageId);
      order.push(messageId);
      while (order.length > limit) seen.delete(order.shift());
      return true;
    },
  };
}
