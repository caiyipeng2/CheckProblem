// Message-event intake: decide whether an event can matter at all, then fetch
// the raw message and its preceding context for the engine. All filtering is
// cheap and side-effect free; no model or card work happens here.

import { extractDocLinks } from './intent.js';

const M1_COMMAND = /m1(提取|分析)/i;

function mentionNames(event) {
  return (Array.isArray(event?.mentions) ? event.mentions : [])
    .map((item) => (typeof item?.name === 'string' ? item.name : ''));
}

const messageOf = (err) => (err instanceof Error ? err.message : String(err));

// The event-thread gateway. An edited message is deliberately accepted: Feishu
// may deliver only the edited copy (for example when @蔡龙 was added right after
// sending), and the message-id deduper prevents a second processing when the
// original copy was already handled.
export function isIntakeEvent(event, { eventChats = [] } = {}) {
  if (!event || typeof event !== 'object') return false;
  if (event.chat_type === 'p2p') return false;
  if (event.sender_type === 'bot') return false;
  const chats = eventChats instanceof Set ? eventChats : new Set(Array.isArray(eventChats) ? eventChats : []);
  return typeof event.chat_id === 'string' && chats.has(event.chat_id);
}

export function isCandidate(event, {
  triggerKeyword = '', documentHosts = [],
  autoSenders = [], senderName = '',
} = {}) {
  if (!event || typeof event !== 'object') return false;
  if (event.chat_type !== undefined && event.chat_type !== 'group') return false;
  const senderType = event.sender_type;
  if (senderType === 'bot') return false;
  // Edits are not filtered here: an immediate edit (adding the bot mention) is
  // still the request. The caller's message-id deduper handles duplicates.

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

export async function normalizeEvent(event, {
  lark, contextMessages = 5, log = null, retries = 2, retryDelayMs = 500,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!event || typeof event.message_id !== 'string' || event.message_id === '') return null;
  if (typeof lark?.getMessage !== 'function') return null;

  // Feishu returns transient 502/timeout errors on the bot read path as well as
  // on the poll path. Without a retry the event would be dropped silently and
  // the user would see no answer at all.
  const attempts = Number.isInteger(retries) && retries >= 0 ? retries + 1 : 3;
  let raw = null;
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      raw = await lark.getMessage(event.message_id);
      if (raw && typeof raw.message_id === 'string') break;
      raw = null;
      lastError = new Error('message not found');
    } catch (err) {
      raw = null;
      lastError = err;
    }
    if (attempt + 1 < attempts) {
      log?.warn?.(`message event ${event.message_id}: getMessage failed (${attempt + 1}/${attempts}), retrying`);
      if (Number.isFinite(retryDelayMs) && retryDelayMs > 0) await sleep(retryDelayMs * (attempt + 1));
    }
  }
  if (raw === null) {
    log?.warn?.(`message event ${event.message_id} dropped: ${messageOf(lastError).slice(0, 200)}`);
    return null;
  }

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
    } catch (err) {
      context = [];
      log?.warn?.(`message event ${event.message_id}: context fetch failed: ${messageOf(err).slice(0, 200)}`);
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
