// Feishu adapter. Every lark-cli invocation lives here so the rest of the
// service deals in plain data only.
//
// The `im +chat-messages-list` / `im +messages-reply` shortcuts statically
// require the `im:message.reactions:read` scope even with `--no-reactions`, and
// that scope cannot be granted in our tenant. The raw `lark-cli api` escape
// hatch uses scopes we already hold, so all message access goes through it.

import { isAbsolute, relative } from 'node:path';

const IDENTITY = ['--as', 'user', '--json'];
const BOT_IDENTITY = ['--as', 'bot', '--json'];

const MESSAGES_PATH = '/open-apis/im/v1/messages';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export class LarkError extends Error {
  constructor(message, { code = null, missingScopes = [] } = {}) {
    super(message);
    this.name = 'LarkError';
    this.code = code;
    this.missingScopes = missingScopes;
  }
}

// Ids come from the network and are interpolated into CLI arguments and the API
// path, so accept only the character set Feishu actually uses.
function requireSafeId(field, value) {
  if (typeof value === 'string' && SAFE_ID.test(value)) return value;
  throw new LarkError(`invalid ${field}: ${String(value).slice(0, 40)}`);
}

// Free text (titles, search queries) becomes one argv token. cmd.exe expands
// %VAR% even inside quotes and the runner refuses `"`, so neither may pass.
function safeArgText(value, max) {
  return String(value ?? '')
    .replace(/["%\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// A failed call still prints its failure envelope on stdout, so stdout is
// always the primary signal; stderr only matters when stdout is empty.
function parseEnvelope(stdout) {
  let env;
  try {
    env = JSON.parse(stdout);
  } catch {
    throw new LarkError(`lark-cli returned unparseable output: ${String(stdout).slice(0, 200)}`);
  }
  if (env?.ok !== true) {
    const err = env?.error ?? {};
    throw new LarkError(err.message ?? 'lark-cli call failed', {
      code: err.code ?? null,
      missingScopes: err.missing_scopes ?? [],
    });
  }
  return env.data ?? {};
}

export function createLark({ run, dryRun = false, log = null, botReplies = false, cwd = null }) {
  // Reads always execute, even under dryRun, so `--dry-run` still exercises
  // real polling against Feishu.
  //
  // Free-form bodies must not travel in argv: on Windows the CLI is an npm
  // `.cmd` shim, so the runner needs `shell: true`, and long Chinese bodies can
  // also exceed the command-line limit. Bodies go through stdin instead.
  //
  // No explicit timeout: the runner bounds every call with its own default, so
  // a hung lark-cli cannot leave the poll tick pending forever.
  const call = async (args, stdin, identity = IDENTITY) => {
    const opts = stdin === undefined ? {} : { stdin };
    if (cwd !== null) opts.cwd = cwd;
    const res = (await run('lark-cli', [...args, ...identity], opts)) ?? {};
    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    if (stdout.trim() === '') {
      // stderr may be undefined/empty; the exit code still tells the story.
      throw new LarkError(
        `lark-cli exited ${res.code ?? 'unknown'} with no output: ${String(res.stderr ?? '').slice(0, 300)}`,
      );
    }
    return parseEnvelope(stdout);
  };

  const textContent = (text) => JSON.stringify({ text });
  const cardContent = (card) => {
    let content;
    try {
      content = JSON.stringify(card);
    } catch {
      throw new LarkError('card must be JSON serializable');
    }
    if (typeof content !== 'string') throw new LarkError('card must be JSON serializable');
    if (Buffer.byteLength(content, 'utf8') > 30 * 1024) {
      throw new LarkError('card serialized content exceeds 30 KiB');
    }
    return content;
  };

  // The CLI writes the binary itself and reports where; nothing binary ever
  // crosses the runner, whose stdout is decoded as UTF-8. `--output` must live
  // under an allowed root (cwd, the account temp directory, ~/files).
  const downloadResource = async (type, { messageId, fileKey, outputPath }) => {
    const safeMessageId = requireSafeId('messageId', messageId);
    const safeFileKey = requireSafeId('fileKey', fileKey);
    if (typeof outputPath !== 'string' || outputPath === '') {
      throw new LarkError('invalid download output path');
    }
    if (dryRun) {
      log?.info?.(`[dry-run] download${type === 'image' ? 'Image' : 'File'} ${safeMessageId} ${safeFileKey}`);
      return { path: '' };
    }
    const data = await call([
      'im',
      '+messages-resources-download',
      '--message-id',
      safeMessageId,
      '--file-key',
      safeFileKey,
      '--type',
      type,
      '--output',
      outputPath,
    ]);
    return {
      path: typeof data.saved_path === 'string' ? data.saved_path : '',
      size: Number.isFinite(data.size_bytes) ? data.size_bytes : 0,
    };
  };

  return {
    async replyCard(messageId, card) {
      const safeMessageId = requireSafeId('messageId', messageId);
      const content = cardContent(card);
      if (dryRun) {
        log?.info?.(`[dry-run] replyCard ${safeMessageId}`);
        return { messageId: 'dry-run' };
      }
      const data = await call(
        ['api', 'POST', `${MESSAGES_PATH}/${safeMessageId}/reply`, '--data', '-'],
        JSON.stringify({ msg_type: 'interactive', content }),
        BOT_IDENTITY,
      );
      return { messageId: data.message_id ?? '' };
    },

    async updateCard(messageId, card) {
      const safeMessageId = requireSafeId('messageId', messageId);
      const content = cardContent(card);
      if (dryRun) {
        log?.info?.(`[dry-run] updateCard ${safeMessageId}`);
        return;
      }
      await call(
        ['api', 'PATCH', `${MESSAGES_PATH}/${safeMessageId}`, '--data', '-'],
        JSON.stringify({ content }),
        BOT_IDENTITY,
      );
    },

    // Withdraw a message this service just posted. Card mode posts as the app,
    // legacy mode as the signed-in user, so the recall must use the same
    // identity; Feishu only lets the sender recall its own message.
    async recall(messageId) {
      const safeMessageId = requireSafeId('messageId', messageId);
      if (dryRun) {
        log?.info?.(`[dry-run] recall ${safeMessageId}`);
        return;
      }
      await call(
        ['api', 'DELETE', `${MESSAGES_PATH}/${safeMessageId}`],
        undefined,
        botReplies ? BOT_IDENTITY : IDENTITY,
      );
    },

    async sendCard(chatId, card) {
      const safeChatId = requireSafeId('chatId', chatId);
      const content = cardContent(card);
      if (dryRun) {
        log?.info?.(`[dry-run] sendCard ${safeChatId}`);
        return { messageId: 'dry-run' };
      }
      const data = await call(
        ['api', 'POST', MESSAGES_PATH, '--params', JSON.stringify({ receive_id_type: 'chat_id' }), '--data', '-'],
        JSON.stringify({ receive_id: safeChatId, msg_type: 'interactive', content }),
        BOT_IDENTITY,
      );
      return { messageId: data.message_id ?? '' };
    },

    // A private reminder to one user, used when the user identity expires.
    // The body travels on stdin so its Chinese text and auth URL never enter argv.
    async sendUserText(openId, text) {
      const safeOpenId = requireSafeId('openId', openId);
      const content = textContent(text);
      if (dryRun) {
        log?.info?.(`[dry-run] sendUserText ${safeOpenId}`);
        return { messageId: 'dry-run' };
      }
      const data = await call(
        ['api', 'POST', MESSAGES_PATH, '--params', JSON.stringify({ receive_id_type: 'open_id' }), '--data', '-'],
        JSON.stringify({ receive_id: safeOpenId, msg_type: 'text', content }),
        BOT_IDENTITY,
      );
      return { messageId: data.message_id ?? '' };
    },

    async listMessages(chatId, { pageSize = 20 } = {}) {
      const safeChatId = requireSafeId('chatId', chatId);
      const data = await call([
        'api',
        'GET',
        MESSAGES_PATH,
        '--params',
        JSON.stringify({
          container_id_type: 'chat',
          container_id: safeChatId,
          page_size: pageSize,
          // Asc returns the chat's oldest page, so a single-page poll would
          // never observe new messages once the chat exceeds one page.
          sort_type: 'ByCreateTimeDesc',
        }),
      ]);
      // The page arrives newest-first; callers (and the poll cursor) depend on
      // ascending create_time order, so flip it back.
      return [...(data.items ?? [])].reverse();
    },

    // Event processing runs as the bot and never sees the poll cursor: one
    // message by id plus the chat's recent page for context.
    async getMessage(messageId) {
      const safeMessageId = requireSafeId('messageId', messageId);
      const data = await call(
        ['api', 'GET', `${MESSAGES_PATH}/${safeMessageId}`],
        undefined,
        BOT_IDENTITY,
      );
      const item = Array.isArray(data.items) ? data.items[0] : undefined;
      if (!item || typeof item !== 'object' || typeof item.message_id !== 'string') {
        throw new LarkError('message not found');
      }
      return item;
    },

    async listMessagesAsBot(chatId, { pageSize = 50 } = {}) {
      const safeChatId = requireSafeId('chatId', chatId);
      const data = await call([
        'api',
        'GET',
        MESSAGES_PATH,
        '--params',
        JSON.stringify({
          container_id_type: 'chat',
          container_id: safeChatId,
          page_size: pageSize,
          sort_type: 'ByCreateTimeDesc',
        }),
      ], undefined, BOT_IDENTITY);
      return [...(data.items ?? [])].reverse();
    },

    // The CLI writes the binary itself and reports where; nothing binary ever
    // crosses the runner, whose stdout is decoded as UTF-8. `--output` must
    // live under the account temp directory (see config.paths.imagesDir).
    async downloadImage(options) {
      return downloadResource('image', options);
    },

    async downloadFile(options) {
      return downloadResource('file', options);
    },

    // Export files are sent by path because the CLI writes no attachment key:
    // it accepts only paths under its working directory, so the caller passes
    // an absolute path and this adapter makes it cwd-relative.
    async sendFile({ chatId, filePath }) {
      const safeChatId = requireSafeId('chatId', chatId);
      if (typeof filePath !== 'string' || filePath === '') {
        throw new LarkError('invalid file path');
      }
      const rel = cwd === null ? filePath : relative(cwd, filePath);
      if (rel === '' || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
        throw new LarkError('file must live under the working directory');
      }
      if (dryRun) {
        log?.info?.(`[dry-run] sendFile ${safeChatId} ${rel}`);
        return { messageId: '' };
      }
      const data = await call([
        'im', '+messages-send', '--chat-id', safeChatId, '--file', rel.split('\\').join('/'),
      ]);
      return { messageId: data.message_id ?? '' };
    },

    // M1 documents always use Markdown + stdin: the body can be long and may
    // contain characters that do not belong in one argv.
    async createDocument({ title, content, folderToken = '', format = 'markdown' }) {
      const safeTitle = safeArgText(title, 200);
      if (safeTitle === '') throw new LarkError('invalid document title');
      if (typeof content !== 'string' || content === '') throw new LarkError('invalid document content');
      if (dryRun) {
        log?.info?.(`[dry-run] createDocument ${safeTitle.slice(0, 80)}`);
        return { documentId: '', url: '' };
      }
      const args = [
        'docs', '+create', '--title', safeTitle,
        '--content', '-', '--doc-format', format === 'xml' ? 'xml' : 'markdown',
      ];
      if (folderToken !== '') args.push('--parent-token', requireSafeId('folderToken', folderToken));
      else args.push('--parent-position', 'my_library');
      const data = await call(args, content);
      const document = data?.document ?? {};
      return {
        documentId: typeof document.document_id === 'string' ? document.document_id : '',
        url: typeof document.url === 'string' ? document.url : '',
      };
    },

    async updateDocument({ doc, content, format = 'markdown' }) {
      const safeDoc = requireSafeId('doc', doc);
      if (typeof content !== 'string' || content === '') throw new LarkError('invalid document content');
      if (dryRun) {
        log?.info?.(`[dry-run] updateDocument ${safeDoc}`);
        return { documentId: safeDoc };
      }
      const data = await call([
        'docs', '+update', '--doc', safeDoc, '--command', 'overwrite',
        '--doc-format', format === 'xml' ? 'xml' : 'markdown', '--content', '-',
      ], content);
      return {
        documentId: typeof data?.document?.document_id === 'string' ? data.document.document_id : safeDoc,
      };
    },

    async downloadDriveFile({ token, outputPath }) {
      const safeToken = requireSafeId('fileToken', token);
      if (typeof outputPath !== 'string' || outputPath === '') {
        throw new LarkError('invalid download output path');
      }
      if (dryRun) {
        log?.info?.(`[dry-run] downloadDriveFile ${safeToken}`);
        return { path: '', size: 0 };
      }
      try {
        const data = await call([
          'drive', '+download', '--file-token', safeToken, '--output', outputPath, '--overwrite',
        ]);
        return {
          path: typeof data.saved_path === 'string' && data.saved_path !== ''
            ? data.saved_path
            : (typeof data.output_path === 'string' && data.output_path !== '' ? data.output_path : outputPath),
          size: Number.isFinite(data.size_bytes) ? data.size_bytes : 0,
        };
      } catch {
        // Files embedded in a document often have no Drive export grant; the
        // preview endpoint is the documented source_file fallback.
        const preview = await call([
          'drive', '+preview', '--file-token', safeToken, '--type', 'source_file',
          '--output', outputPath, '--if-exists', 'overwrite',
        ]);
        return {
          path: typeof preview.saved_path === 'string' && preview.saved_path !== ''
            ? preview.saved_path
            : (typeof preview.output_path === 'string' && preview.output_path !== ''
              ? preview.output_path
              : outputPath),
          size: Number.isFinite(preview.size_bytes) ? preview.size_bytes : 0,
        };
      }
    },

    async exportWhiteboardRaw({ token }) {
      const safeToken = requireSafeId('whiteboardToken', token);
      const data = await call(['whiteboard', '+export', '--whiteboard-token', safeToken, '--output-type', 'raw']);
      return Array.isArray(data?.nodes) ? data.nodes : [];
    },

    async readSheetCells({ token, sheetId, range = 'A1:AD200' }) {
      const safeToken = requireSafeId('spreadsheetToken', token);
      const safeSheet = requireSafeId('sheetId', sheetId);
      const data = await call([
        'sheets', '+cells-get', '--spreadsheet-token', safeToken,
        '--sheet-id', safeSheet, '--range', range,
      ]);
      const cells = data?.ranges?.[0]?.cells;
      return Array.isArray(cells) ? cells : [];
    },

    async getWorkbookInfo({ token }) {
      const safeToken = requireSafeId('spreadsheetToken', token);
      const data = await call(['sheets', '+workbook-info', '--spreadsheet-token', safeToken]);
      return {
        title: typeof data.title === 'string' ? data.title : '',
        revision: Number.isFinite(data.revision) ? data.revision : 0,
        sheets: (Array.isArray(data.sheets) ? data.sheets : []).map((sheet) => ({
          sheetId: typeof sheet.sheet_id === 'string' ? sheet.sheet_id : '',
          sheetName: typeof sheet.sheet_name === 'string' ? sheet.sheet_name : '',
          rowCount: Number.isFinite(sheet.row_count) ? sheet.row_count : 0,
          columnCount: Number.isFinite(sheet.column_count) ? sheet.column_count : 0,
          hidden: sheet.is_hidden === true,
        })),
      };
    },

    async readSheet({ token, sheetId, range = 'A1:AD200' }) {
      const safeToken = requireSafeId('spreadsheetToken', token);
      const safeSheet = requireSafeId('sheetId', sheetId);
      const data = await call([
        'sheets', '+cells-get', '--spreadsheet-token', safeToken,
        '--sheet-id', safeSheet, '--range', range, '--include', 'value',
      ]);
      const cells = data?.ranges?.[0]?.cells;
      return Array.isArray(cells) ? cells : [];
    },

    async getDocumentMeta({ token }) {
      const safeToken = requireSafeId('documentToken', token);
      const data = await call(
        ['drive', 'metas', 'batch_query', '--data', '-'],
        JSON.stringify({ request_docs: [{ doc_token: safeToken, doc_type: 'docx' }], with_url: true }),
      );
      const meta = Array.isArray(data?.metas) ? data.metas[0] : undefined;
      return {
        title: typeof meta?.title === 'string' ? meta.title : '',
        url: typeof meta?.url === 'string' ? meta.url : '',
      };
    },

    async fetchDocument({ doc, format = 'markdown' }) {
      if (typeof doc !== 'string' || doc.trim() === '') throw new LarkError('invalid document');
      const docFormat = format === 'xml' ? 'xml' : 'markdown';
      const data = await call(['docs', '+fetch', '--doc', doc.trim(), '--doc-format', docFormat, '--scope', 'full']);
      const document = data?.document ?? {};
      const raw = typeof document.content === 'string' ? document.content : '';
      const content = raw.replace(/^<fragment[^>]*>/, '').replace(/<\/fragment>\s*$/, '');
      return {
        documentId: typeof document.document_id === 'string' ? document.document_id : '',
        revisionId: Number.isInteger(document.revision_id) ? document.revision_id : 0,
        content,
      };
    },

    async searchDocuments({ query, pageSize = 10 }) {
      const text = safeArgText(query, 200);
      if (text === '') return [];
      const size = Math.min(Math.max(Number(pageSize) || 10, 1), 20);
      const data = await call(['docs', '+search', '--query', text, '--page-size', String(size)]);
      return (Array.isArray(data?.results) ? data.results : [])
        .map((item) => ({
          token: typeof item?.result_meta?.token === 'string' ? item.result_meta.token : '',
          url: typeof item?.result_meta?.url === 'string' ? item.result_meta.url : '',
          title: String(item?.title_highlighted ?? '').replace(/<\/?h>/g, ''),
          type: typeof item?.result_meta?.doc_types === 'string' ? item.result_meta.doc_types : '',
        }))
        .filter((item) => item.token !== '');
    },

    // Generated M1 documents are shared with everyone in the tenant who gets
    // the link. The caller passes the verified tier from config; this method
    // never invents a broader scope.
    async setDocPublicPermission({
      token, type = 'docx', linkShareEntity = 'tenant_editable', externalAccess = false,
    } = {}) {
      const safeToken = requireSafeId('fileToken', token);
      const types = new Set(['doc', 'docx', 'sheet', 'bitable', 'file', 'wiki', 'mindnote', 'minutes', 'slides']);
      const safeType = types.has(type) ? type : 'docx';
      const tiers = new Set(['tenant_readable', 'tenant_editable', 'anyone_readable', 'anyone_editable', 'closed']);
      const tier = tiers.has(linkShareEntity) ? linkShareEntity : 'tenant_editable';
      const body = {
        link_share_entity: tier,
        external_access: tier.startsWith('anyone') || externalAccess === true,
        comment_entity: 'anyone_can_view',
      };
      if (dryRun) {
        log?.info?.(`[dry-run] share ${safeType} ${safeToken} ${tier}`);
        return;
      }
      await call([
        'drive', 'permission.public', 'patch',
        '--token', safeToken,
        '--type', safeType,
        '--data', JSON.stringify(body),
        '--yes',
      ], undefined, IDENTITY);
    },

    async reply(messageId, text) {
      const safeMessageId = requireSafeId('messageId', messageId);
      if (dryRun) {
        log?.info?.(`[dry-run] reply ${safeMessageId}: ${String(text).slice(0, 80)}`);
        return { messageId: 'dry-run' };
      }
      const data = await call(
        [
          'api',
          'POST',
          `${MESSAGES_PATH}/${safeMessageId}/reply`,
          // `-` tells the CLI to read the body from stdin.
          '--data',
          '-',
        ],
        // `content` is a JSON string, not an object.
        JSON.stringify({ content: textContent(text), msg_type: 'text' }),
        botReplies ? BOT_IDENTITY : IDENTITY,
      );
      return { messageId: data.message_id ?? '' };
    },

    async send(chatId, text) {
      const safeChatId = requireSafeId('chatId', chatId);
      if (dryRun) {
        log?.info?.(`[dry-run] send ${safeChatId}: ${String(text).slice(0, 80)}`);
        return { messageId: 'dry-run' };
      }
      const data = await call(
        [
          'api',
          'POST',
          MESSAGES_PATH,
          '--params',
          JSON.stringify({ receive_id_type: 'chat_id' }),
          '--data',
          '-',
        ],
        JSON.stringify({ receive_id: safeChatId, msg_type: 'text', content: textContent(text) }),
      );
      return { messageId: data.message_id ?? '' };
    },

    // Best effort display name; the engine falls back to the raw open_id.
    async getSenderName(openId) {
      let safeOpenId;
      try {
        safeOpenId = requireSafeId('openId', openId);
      } catch (err) {
        log?.warn?.(`[lark] skipping display name lookup: ${err?.message ?? err}`);
        return '';
      }
      try {
        const data = await call(['contact', '+get-user', '--user-id', safeOpenId]);
        const name = data?.user?.name;
        if (typeof name !== 'string' || name === '') {
          log?.warn?.(`[lark] no display name for ${safeOpenId}`);
          return '';
        }
        return name;
      } catch (err) {
        log?.warn?.(`[lark] cannot resolve display name for ${safeOpenId}: ${err?.message ?? err}`);
        return '';
      }
    },
  };
}
