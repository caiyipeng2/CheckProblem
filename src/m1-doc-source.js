// Document enrichment: parse the DocxXML structure, collect embedded assets and
// render one Markdown supplement that the existing M1 pipeline can analyze.
// Everything here is pure; the caller owns network reads and ledger state.

const TAG = /<(img|whiteboard|sheet|source)\b([^>]*?)\/?>/g;
const ATTR = /([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"/g;

function unescape(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function attrsOf(text) {
  const attrs = {};
  for (const match of text.matchAll(ATTR)) attrs[match[1]] = unescape(match[2]);
  return attrs;
}

export function parseDocumentStructure(xml) {
  const images = [];
  const whiteboards = [];
  const sheets = [];
  const attachments = [];
  const videos = [];
  const seen = new Set();

  for (const match of String(xml ?? '').matchAll(TAG)) {
    const tag = match[1];
    const attrs = attrsOf(match[2]);
    const token = attrs.token ?? '';
    const key = `${tag}:${token || attrs.name || ''}`;
    if (tag !== 'img' && token !== '' && seen.has(key)) continue;
    if (tag !== 'img' && token !== '') seen.add(key);

    if (tag === 'img') {
      const name = attrs.name ?? '';
      const alt = attrs.alt ?? '';
      const imageKey = `img:${name}:${alt}`;
      if (seen.has(imageKey)) continue;
      seen.add(imageKey);
      images.push({ name, alt });
    } else if (tag === 'whiteboard' && token !== '') {
      whiteboards.push({ token });
    } else if (tag === 'sheet' && token !== '') {
      sheets.push({ token, sheetId: attrs['sheet-id'] ?? '' });
    } else if (tag === 'source' && token !== '') {
      const mime = attrs.mime ?? '';
      const item = {
        token,
        name: attrs.name ?? '',
        mime,
        size: Number(attrs.size) || 0,
      };
      if (mime.startsWith('video/')) videos.push(item);
      // Image sources are attachments too: the caller lists them as unread
      // instead of dropping them silently.
      else attachments.push(item);
    }
  }
  return { images, whiteboards, sheets, attachments, videos };
}

export function collectWhiteboardTexts(nodes) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    const text = String(value ?? '').trim();
    if (text === '' || seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'text_element') {
        if (typeof value?.text === 'string') add(value.text);
        else walk(value);
      } else if (key === 'text') {
        if (typeof value === 'string') add(value);
        else walk(value);
      } else {
        walk(value);
      }
    }
  };
  walk(nodes);
  return out.slice(0, 300);
}

export function sheetToMarkdown(cells, { maxRows = 200, maxCols = 30 } = {}) {
  const rows = (Array.isArray(cells) ? cells : [])
    .slice(0, maxRows)
    .map((row) => (Array.isArray(row) ? row : []).slice(0, maxCols)
      .map((cell) => String(cell?.value ?? cell?.text ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')));
  while (rows.length > 0 && rows.at(-1).every((value) => value === '')) rows.pop();
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((row) => row.length));
  for (const row of rows) while (row.length < width) row.push('');
  const lines = [
    `| ${rows[0].join(' | ')} |`,
    `| ${rows[0].map(() => '---').join(' | ')} |`,
    ...rows.slice(1).map((row) => `| ${row.join(' | ')} |`),
  ];
  return lines.join('\n');
}

export function renderSupplement({
  images = [], whiteboards = [], sheets = [], linkedDocs = [],
  attachments = [], videos = [], unresolved = [],
} = {}) {
  const parts = [];
  const unread = [...unresolved];

  if (images.length > 0) {
    parts.push('### 画面文字说明（以下均为文字描述，未附图片文件；不要生成 image_observations）', '');
    for (const image of images) {
      parts.push(`- ${image.name || '图片'}：${image.alt || '（无描述，需人工确认）'}`);
    }
    parts.push('');
  }
  for (const board of whiteboards) {
    parts.push(`### 画板 ${board.token}`, '');
    if (Array.isArray(board.texts) && board.texts.length > 0) {
      for (const line of board.texts) parts.push(`- ${line}`);
    } else {
      parts.push('（无文本节点，需人工查看预览）');
    }
    parts.push('');
  }
  for (const sheet of sheets) {
    parts.push(`### 内嵌表格 ${sheet.sheetId || sheet.token}`, '');
    parts.push(sheet.table ? sheet.table : '（未读取到单元格内容）');
    parts.push('');
  }
  for (const doc of linkedDocs) {
    parts.push(`### 关联文档：${doc.title || doc.url}（${doc.url}）`, '');
    parts.push(String(doc.content ?? '').trim() || '（未读取到正文）');
    parts.push('');
  }
  for (const attachment of attachments) {
    if (typeof attachment.content === 'string' && attachment.content.trim() !== '') {
      parts.push(`### 附件：${attachment.name}`, '');
      parts.push(attachment.content.trim());
      parts.push('');
    } else {
      unread.push(`附件 ${attachment.name || attachment.token}：未提取内容`);
    }
  }
  for (const video of videos) {
    if (typeof video.description === 'string' && video.description.trim() !== '') {
      parts.push(`### 视频：${video.name}`, '');
      parts.push(video.description.trim());
      parts.push('');
    } else {
      unread.push(`视频 ${video.name || video.token}：尚未生成画面描述`);
    }
  }
  if (unread.length > 0) {
    parts.push('## 未读取内容', '');
    for (const item of unread) parts.push(`- ${item}`);
    parts.push('');
  }
  return parts.join('\n').trim();
}

export function composeDocument({ primary, supplement = '', maxBytes = 20 * 1024 * 1024 } = {}) {
  const head = `${String(primary ?? '').trim()}\n\n`;
  if (supplement.trim() === '') return head.trimEnd() + '\n';
  const note = '\n\n（补充资料过长，已截断）\n';
  const prefix = '## 补充资料（自动抓取）\n\n';
  const full = `${head}${prefix}${supplement.trim()}\n`;
  if (Buffer.byteLength(full) <= maxBytes) return full;

  const noteBytes = Buffer.byteLength(note);
  const prefixBytes = Buffer.byteLength(prefix);
  let headText = head;
  while (headText !== '' && Buffer.byteLength(headText) + prefixBytes + noteBytes > maxBytes) {
    headText = headText.slice(0, -1);
  }
  const budget = maxBytes - Buffer.byteLength(headText) - prefixBytes - noteBytes;
  let cut = '';
  let used = 0;
  for (const char of supplement) {
    const size = Buffer.byteLength(char);
    if (used + size > budget) break;
    cut += char;
    used += size;
  }
  return `${headText}## 补充资料（自动抓取）\n\n${cut}${note}`;
}
