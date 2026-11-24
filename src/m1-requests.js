// M1 coordinator. Extraction and model analysis share one flow: an explicit
// command opens a short file window, the next document from the same sender is
// staged locally, then handed to the Python package. Review and TAPD writes are
// added by the following steps.
//
// Policy kept here, not in the cards:
//   - only allowed senders can open a window or feed it a document;
//   - one heavy operation at a time through the shared work slot;
//   - the model is called only with an explicit `M1分析` and `model.allow`;
//   - failures are stored as fixed codes, never as child or model text.

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildAnalysisCard,
  buildCaseDetailCard,
  buildCaseListCard,
  buildCommentPromptCard,
  buildExtractCard,
  buildGapCard,
  buildHandoffCard,
  buildResultPromptCard,
  buildTapdCasesCard,
  buildTapdConfirmCard,
} from './m1-cards.js';
import {
  allowedDocument,
  extractFileAttachment,
  m1CommandOf,
  safeSourceName,
} from './m1-input.js';
import { analysisDocTitle, renderAnalysisDoc } from './m1-doc.js';
import { renderCasesCsv, renderReportMarkdown } from './m1-export.js';
import { extractDocLinks } from './intent.js';
import { extractVideoFrames } from './m1-video.js';
import {
  collectWhiteboardTexts,
  composeDocument,
  parseDocumentStructure,
  renderSupplement,
  sheetToMarkdown,
} from './m1-doc-source.js';
import { parseResultReply } from './m1-result-input.js';
import { buildCaseName, caseExists, caseMarker, planCaseBatch } from './m1-tapd-cases.js';
import { extractPlainText, hasTrigger } from './trigger.js';
import { isArtOnlyTitle, isExplicitAnalysis } from './m1-gate.js';

const PENDING_TTL_MS = 5 * 60 * 1000;
const ASSET_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'm1-asset-extract.py');

const NOTICES = {
  filePrompt: '请在本群发送 DOCX / Markdown / TXT 文件（5 分钟内有效）。',
  multipleLinks: '一次只处理一个文档，请只发一条链接。',
  forbidden: '你没有 M1 提取权限。',
  busy: '正在处理其他任务，请稍后再试。',
  badType: '只支持 .docx、.md、.markdown、.txt 文件，请重新发送。',
  tooLarge: '文件超过大小上限，请拆分或压缩后重发。',
  modelNotAllowed: '未授权模型分析，本次只做本地抽取，不调用模型。',
  reviewerOnly: '只有配置的 M1 审核人可以操作。',
  notReviewable: '当前分析状态不可审核。',
  promptExpired: '该操作已超时，请重新点击卡片。',
  invalidComment: '审核意见需要 1-500 字。',
  resultNeedsApproved: 'M1_RESULT_REQUIRES_APPROVED：PASS/FAIL 需要先通过该用例审核。',
  gapUnavailable: 'M1_GAP_UNAVAILABLE：缺口报告生成失败，暂不能导出。',
  handoffUnavailable: 'M1_HANDOFF_UNAVAILABLE：M0 交接生成失败，暂不能导出。',
  tapdUnknownPending: 'TAPD_UNKNOWN_PENDING：存在未确认的用例，请先点「核对」。',
  tapdBusy: 'TAPD_SENDING：已有用例正在创建，请稍后再试。',
};

const PROMPT_TTL_MS = 5 * 60 * 1000;
const DECISION_ACTIONS = new Set(['approve', 'changes_requested', 'reject']);
const NAV_ACTIONS = new Set(['list', 'detail', 'summary']);
const MANAGEMENT = new Set(['gaps', 'handoff', 'export']);
const TAPD_ACTIONS = new Set(['tapd_cases', 'tapd_cases_commit', 'tapd_cases_check']);
const REVIEWABLE = new Set(['drafted', 'reviewing', 'result_recorded']);
const ACTIONS = new Set([...DECISION_ACTIONS, ...NAV_ACTIONS, ...MANAGEMENT, ...TAPD_ACTIONS, 'result']);
const CASE_ACTIONS = new Set(['detail', 'approve', 'changes_requested', 'reject', 'result']);
const DECISIONS = { approve: 'approved', changes_requested: 'changes_requested', reject: 'rejected' };
const VALUE_KEYS = ['workflow', 'action', 'runId', 'caseId', 'page', 'revision'];
const RUN_ID = /^[A-Za-z0-9-]{1,80}$/;
const CASE_ID = /^case-[A-Za-z0-9_-]{1,80}$/;

const RUNNING_STATUS = { extract: 'extracting', analyze: 'analyzing' };
const FAILED_STATUS = { extract: 'extract_failed', analyze: 'analysis_failed' };
const FALLBACK_ERROR = { extract: 'M1_EXTRACT_FAILED', analyze: 'M1_ANALYSIS_FAILED' };

function safeCode(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(value) ? value : '';
}

export function createM1Requests({ config, store, bridge, lark, slot, doc = null, tapdCases = null, videoFrames = extractVideoFrames, clock = () => Date.now(), log = null } = {}) {
  const m1 = config?.m1;
  const enabled = m1?.enabled === true
    && typeof store?.create === 'function'
    && typeof bridge?.extractDocument === 'function'
    && typeof lark?.sendCard === 'function'
    && typeof slot?.tryStart === 'function';
  const allowed = new Set(Array.isArray(m1?.allowedSenders) ? m1.allowedSenders : []);
  const reviewers = new Set(Array.isArray(m1?.reviewers) ? m1.reviewers : []);
  const modelAllowed = m1?.model?.allow === true;
  const documentHosts = Array.isArray(m1?.documentHosts) ? m1.documentHosts : [];
  const autoEnabled = m1?.auto?.enabled === true;
  const autoSenders = new Set(Array.isArray(m1?.auto?.senders) ? m1.auto.senders : []);
  const SENDER_NAME_TTL_MS = 10 * 60 * 1000;
  const senderNames = new Map();
  const maxBytes = Number.isFinite(m1?.limits?.maxDocumentBytes)
    ? m1.limits.maxDocumentBytes
    : 20 * 1024 * 1024;

  const tasks = new Set();
  const pending = new Map();
  const decisionPrompts = new Map();
  const resultPrompts = new Map();

  function logLine(level, message) {
    const write = log?.[level] ?? log?.warn ?? log?.info;
    if (typeof write !== 'function') return;
    try {
      write.call(log, message);
    } catch {
      // A broken logger must not cost a workflow step.
    }
  }

  function track(work) {
    const settled = Promise.resolve()
      .then(work)
      .then(() => true, (error) => {
        logLine('error', `m1 step failed: ${error?.message ?? 'M1_INTERNAL'}`);
        return false;
      });
    tasks.add(settled);
    settled.then(() => tasks.delete(settled));
    return settled;
  }

  async function notify(messageId, text) {
    try {
      await lark.reply(messageId, text);
    } catch (error) {
      logLine('warn', `m1 notice failed: ${error?.message ?? 'M1_NOTICE'}`);
    }
  }

  function artSkipNotice(title) {
    const label = String(title ?? '').trim().slice(0, 80) || '该文档';
    return `检测到「${label}」是美术/UI类文档，已跳过自动需求分析。如需分析，请 @${config?.triggerKeyword || '蔡龙'} 并明确说明“分析这份文档”。`;
  }

  async function showCard(chatId, card) {
    try {
      const sent = await lark.sendCard(chatId, card);
      return typeof sent?.messageId === 'string' ? sent.messageId : '';
    } catch (error) {
      logLine('warn', `m1 card send failed: ${error?.message ?? 'M1_CARD'}`);
      return '';
    }
  }

  async function refreshCard(messageId, card) {
    if (!messageId) return;
    // Any repaint replaces the prompt card: a later text reply must not be
    // mistaken for the review comment or result of a prompt that is gone.
    decisionPrompts.delete(messageId);
    resultPrompts.delete(messageId);
    try {
      await lark.updateCard(messageId, card);
    } catch (error) {
      logLine('warn', `m1 card update failed: ${error?.message ?? 'M1_CARD'}`);
    }
  }

  async function beginRun({ message, file, actor, kind }) {
    const chatId = typeof message?.chat_id === 'string' && message.chat_id !== ''
      ? message.chat_id
      : config.chatId;
    const run = store.create({
      chatId,
      messageId: message.message_id,
      initiator: actor,
      projectId: typeof config.defaultProjectId === 'string' ? config.defaultProjectId : null,
    });
    const status = RUNNING_STATUS[kind];
    const shown = { fileName: file.fileName, bytes: file.fileSize };
    const card = kind === 'analyze'
      ? buildAnalysisCard({ status, file: shown, runId: run.runId })
      : buildExtractCard({ status, file: shown, runId: run.runId });
    const cardMessageId = await showCard(chatId, card);
    const updated = store.update(run.runId, (record) => {
      record.status = status;
      record.kind = kind;
      record.file = shown;
      record.cardMessageId = cardMessageId;
    });
    return { run: updated, cardMessageId };
  }

  async function failRun({ runId, kind, file, errorCode, cardMessageId }) {
    try {
      store.update(runId, (run) => {
        run.status = FAILED_STATUS[kind];
        run.error = errorCode;
      });
    } catch (error) {
      logLine('error', `m1 run update failed: ${error?.message ?? 'M1_STORE'}`);
    }
    const shown = { fileName: file.fileName, bytes: file.fileSize };
    const card = kind === 'analyze'
      ? buildAnalysisCard({ status: 'analysis_failed', file: shown, errorCode, runId })
      : buildExtractCard({ status: 'extract_failed', file: shown, errorCode, runId });
    await refreshCard(cardMessageId, card);
  }

  // Download, size-check and copy into the run directory. The temporary copy is
  // removed here; callers only see a staged source path or a fixed error code.
  async function stageDocument({ message, file, runId }) {
    const tempPath = join(config.paths.imagesDir, 'm1', `${runId}-${file.fileKey}`);
    const sourceDir = join(m1.paths.dir, runId, 'source');
    let savedPath = tempPath;
    try {
      let downloaded;
      try {
        mkdirSync(dirname(tempPath), { recursive: true });
        downloaded = await lark.downloadFile({
          messageId: message.message_id,
          fileKey: file.fileKey,
          outputPath: tempPath,
        });
      } catch (error) {
        logLine('warn', `m1 download failed: ${error?.message ?? 'M1_DOWNLOAD_FAILED'}`);
        return { ok: false, code: 'M1_DOWNLOAD_FAILED' };
      }
      if (typeof downloaded?.path === 'string' && downloaded.path !== '') {
        savedPath = downloaded.path;
      }
      let bytes;
      try {
        bytes = statSync(savedPath).size;
      } catch {
        return { ok: false, code: 'M1_DOWNLOAD_FAILED' };
      }
      if (bytes > maxBytes) return { ok: false, code: 'M1_FILE_TOO_LARGE', bytes };

      mkdirSync(sourceDir, { recursive: true });
      const sourcePath = join(sourceDir, safeSourceName(file.fileName));
      copyFileSync(savedPath, sourcePath);
      return { ok: true, sourcePath, bytes };
    } finally {
      for (const path of new Set([tempPath, savedPath])) {
        try {
          rmSync(path, { force: true });
        } catch {
          // best effort
        }
      }
    }
  }

  async function executeExtract({ runId, cardMessageId, file, bytes, sourcePath }) {
    const extractDir = join(m1.paths.dir, runId, 'extract');
    const extracted = await bridge.extractDocument({ input: sourcePath, outputDir: extractDir });
    if (!extracted.ok) {
      await failRun({
        runId, kind: 'extract', file: { ...file, fileSize: bytes }, errorCode: extracted.code, cardMessageId,
      });
      return;
    }

    let manifest;
    let source;
    try {
      manifest = JSON.parse(readFileSync(join(extractDir, 'document-manifest.json'), 'utf8'));
      source = JSON.parse(readFileSync(join(extractDir, 'source.json'), 'utf8'));
    } catch {
      await failRun({
        runId, kind: 'extract', file: { ...file, fileSize: bytes }, errorCode: 'M1_OUTPUT_INVALID', cardMessageId,
      });
      return;
    }

    const summary = {
      sha256: manifest?.file_sha256 ?? manifest?.fingerprint?.sha256 ?? '',
      extractorVersion: manifest?.extractor_version ?? '',
      sections: Array.isArray(source?.sections) ? source.sections.length : 0,
      blocks: Array.isArray(manifest?.blocks) ? manifest.blocks.length : 0,
      sourceId: source?.source_id ?? '',
      modelAccess: source?.model_access === true,
    };

    store.update(runId, (record) => {
      record.status = 'extracted';
      record.file = { fileName: file.fileName, bytes };
      record.summary = summary;
    });
    await refreshCard(cardMessageId, buildExtractCard({
      status: 'extracted',
      file: { fileName: file.fileName, bytes },
      summary,
      runId,
    }));
    logLine('info', `m1 run ${runId} extracted (${summary.sections} sections)`);
  }

  async function extractDocument({ message, file, actor }) {
    const kind = 'extract';
    const { run, cardMessageId } = await beginRun({ message, file, actor, kind });
    const runId = run.runId;

    try {
      const staged = await stageDocument({ message, file, runId });
      if (!staged.ok) {
        await failRun({
          runId, kind, file: { ...file, fileSize: staged.bytes ?? file.fileSize },
          errorCode: staged.code, cardMessageId,
        });
        return;
      }

      if (await duplicateFile({ message, runId, cardMessageId, file, staged })) return;
      await executeExtract({
        runId,
        cardMessageId,
        file,
        bytes: staged.bytes,
        sourcePath: staged.sourcePath,
      });
    } catch (error) {
      // Anything unexpected still leaves a fixed code behind instead of a run
      // that looks like it is extracting forever.
      logLine('error', `m1 extraction failed: ${error?.message ?? FALLBACK_ERROR[kind]}`);
      await failRun({ runId, kind, file, errorCode: FALLBACK_ERROR[kind], cardMessageId });
    }
  }

  async function executeAnalyze({ runId, cardMessageId, file, bytes, sourcePath }) {
    const kind = 'analyze';
    const analyzeDir = join(m1.paths.dir, runId, 'analyze');
    const analyzed = await bridge.analyzeDocument({
      input: sourcePath,
      outputDir: analyzeDir,
      allowModel: true,
    });
    if (!analyzed.ok) {
      await failRun({
        runId, kind, file: { ...file, fileSize: bytes }, errorCode: analyzed.code, cardMessageId,
      });
      return;
    }

    let runJson;
    let analysis;
    try {
      runJson = JSON.parse(readFileSync(join(analyzeDir, 'run.json'), 'utf8'));
      analysis = JSON.parse(readFileSync(join(analyzeDir, 'analysis.json'), 'utf8'));
    } catch {
      await failRun({
        runId, kind, file: { ...file, fileSize: bytes }, errorCode: 'M1_OUTPUT_INVALID', cardMessageId,
      });
      return;
    }

    if (typeof analysis?.analysis_id !== 'string' || !Array.isArray(analysis.cases)) {
      // BLOCKED is also the successful-with-gaps status; without a usable
      // analysis.json it is still a failure, and the run category is the code.
      const code = safeCode(runJson?.category) || 'M1_OUTPUT_INVALID';
      await failRun({
        runId, kind, file: { ...file, fileSize: bytes }, errorCode: code, cardMessageId,
      });
      return;
    }

    const duplicate = store.findByAnalysisId(analysis.analysis_id);
    if (duplicate !== undefined && duplicate.runId !== runId) {
      // The same content reached us through another source key: reuse the
      // existing analysis instead of failing the run after the model call.
      store.update(runId, (record) => {
        record.status = 'duplicate';
        record.duplicateOf = duplicate.runId;
        record.file = { fileName: file.fileName, bytes };
      });
      const latest = store.get(runId);
      await refreshCard(cardMessageId, buildAnalysisCard({
        status: 'duplicate',
        file: { fileName: file.fileName, bytes },
        runId,
        revision: latest.revision,
      }));
      const url = duplicate.doc?.url ?? duplicate.ledger?.url ?? '';
      await notify(latest.messageId, url !== ''
        ? `该文档已分析过：${url}`
        : `该文档已分析过（分析编号 ${duplicate.analysisId ?? duplicate.runId}）。`);
      return;
    }

    store.writeArtifact(runId, 'analysis', analysis);
    const counts = runJson?.counts ?? {
      requirements: Array.isArray(analysis.requirements) ? analysis.requirements.length : 0,
      risks: Array.isArray(analysis.risks) ? analysis.risks.length : 0,
      testpoints: Array.isArray(analysis.testpoints) ? analysis.testpoints.length : 0,
      cases: analysis.cases.length,
      questions: Array.isArray(analysis.questions) ? analysis.questions.length : 0,
      gaps: Array.isArray(analysis.gaps) ? analysis.gaps.length : 0,
    };

    store.update(runId, (record) => {
      record.status = 'drafted';
      record.analysisId = analysis.analysis_id;
      record.counts = counts;
      record.file = { fileName: file.fileName, bytes };
    });
    const docState = await ensureDoc(runId);
    const latest = store.get(runId);
    await refreshCard(cardMessageId, buildAnalysisCard({
      status: 'drafted',
      file: { fileName: file.fileName, bytes },
      summary: { counts },
      runId,
      revision: latest.revision,
      docUrl: docState?.status === 'ready' ? docState.url : '',
      docStatus: docState?.status ?? '',
      tapdReady: tapdReadyFor(latest, analysis),
      enrichment: latest.enrichment ?? null,
    }));
    logLine('info', `m1 run ${runId} drafted (${counts.cases} cases)`);
  }

  async function analyzeDocument({ message, file, actor }) {
    const kind = 'analyze';
    const { run, cardMessageId } = await beginRun({ message, file, actor, kind });
    const runId = run.runId;

    try {
      const staged = await stageDocument({ message, file, runId });
      if (!staged.ok) {
        await failRun({
          runId, kind, file: { ...file, fileSize: staged.bytes ?? file.fileSize },
          errorCode: staged.code, cardMessageId,
        });
        return;
      }

      if (await duplicateFile({
        message, runId, cardMessageId, file, staged, requireAnalysis: true,
      })) return;
      await executeAnalyze({
        runId,
        cardMessageId,
        file,
        bytes: staged.bytes,
        sourcePath: staged.sourcePath,
      });
    } catch (error) {
      logLine('error', `m1 analysis failed: ${error?.message ?? FALLBACK_ERROR[kind]}`);
      await failRun({ runId, kind, file, errorCode: FALLBACK_ERROR[kind], cardMessageId });
    }
  }


  function parseAction(event) {
    if (event?.type !== 'card.action.trigger') return null;
    const chatId = typeof event.chat_id === 'string' ? event.chat_id : '';
    const messageId = typeof event.message_id === 'string' ? event.message_id : '';
    const actorId = typeof event.operator_id === 'string' ? event.operator_id : '';
    if (chatId === '' || messageId === '' || actorId === '') return null;
    let value = event.action_value;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (Object.keys(value).some((key) => !VALUE_KEYS.includes(key))) return null;
    if (value.workflow !== 'm1') return null;
    if (!ACTIONS.has(value.action)) return null;
    if (typeof value.runId !== 'string' || !RUN_ID.test(value.runId)) return null;
    if (!Number.isSafeInteger(value.revision) || value.revision < 0) return null;
    if (!Number.isSafeInteger(value.page) || value.page < 0 || value.page > 10_000) return null;
    const caseId = value.caseId;
    if (caseId !== undefined && (typeof caseId !== 'string' || !CASE_ID.test(caseId))) return null;
    if (CASE_ACTIONS.has(value.action) && caseId === undefined) return null;
    return {
      chatId,
      messageId,
      actorId,
      action: value.action,
      runId: value.runId,
      revision: value.revision,
      page: value.page,
      caseId,
    };
  }

  function analysisOf(runId) {
    try {
      return store.readArtifact(runId, 'analysis');
    } catch (error) {
      logLine('error', `m1 analysis unreadable: ${error?.message ?? 'M1_STORE'}`);
      return undefined;
    }
  }

  async function repaint(run, value) {
    if (value.action === 'summary') {
      const analysis = analysisOf(run.runId);
      await refreshCard(run.cardMessageId, buildAnalysisCard({
        status: 'drafted',
        file: run.file ?? {},
        summary: { counts: run.counts ?? {} },
        runId: run.runId,
        revision: run.revision,
        docUrl: run.doc?.status === 'ready' ? run.doc.url : '',
        docStatus: run.doc?.status ?? '',
        tapdReady: tapdReadyFor(run, analysis),
        enrichment: run.enrichment ?? null,
      }));
      return;
    }
    const current = value.action === 'detail' ? await ensureRunTitle(run) : run;
    const analysis = analysisOf(current.runId);
    if (analysis === undefined) return;
    const card = value.action === 'detail'
      ? buildCaseDetailCard({
        analysis, runId: current.runId, revision: current.revision, caseId: value.caseId,
        page: value.page, documentName: documentTitleOf(current),
      })
      : buildCaseListCard({
        analysis,
        runId: current.runId,
        revision: current.revision,
        page: value.page,
        pageSize: m1?.limits?.casePageSize,
      });
    if (card !== null) await refreshCard(current.cardMessageId, card);
  }

  async function noticeFor(run, text) {
    await notify(run.messageId, text);
  }

  async function applyReview({ runId, caseId, decision, comment, actor }) {
    let run = store.get(runId);
    if (!run) return;
    run = await ensureRunTitle(run);
    const analysis = analysisOf(runId);
    if (analysis === undefined) return;
    const current = Array.isArray(analysis.cases)
      ? analysis.cases.find((item) => item.case_id === caseId)
      : undefined;
    if (current === undefined) return;
    // Approved and rejected are terminal: the detail card only offers the
    // review buttons for pending/changes-requested cases.
    if (current.review_status === 'REJECTED' || current.review_status === 'APPROVED') {
      const card = buildCaseDetailCard({
        analysis, runId, revision: run.revision, caseId, errorCode: 'M1_CASE_TERMINAL',
        documentName: documentTitleOf(run),
      });
      if (card !== null) await refreshCard(run.cardMessageId, card);
      return;
    }

    const inputPath = store.writeArtifact(runId, 'analysis', analysis);
    const outputPath = join(m1.paths.dir, runId, 'analysis.review.json');
    const reviewed = await bridge.reviewM1({
      input: inputPath, output: outputPath, reviewer: actor, decision, comment, caseIds: [caseId],
    });
    if (!reviewed.ok) {
      const card = buildCaseDetailCard({
        analysis, runId, revision: run.revision, caseId, errorCode: reviewed.code,
        documentName: documentTitleOf(run),
      });
      if (card !== null) await refreshCard(run.cardMessageId, card);
      return;
    }

    let updated;
    try {
      updated = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch {
      const card = buildCaseDetailCard({
        analysis, runId, revision: run.revision, caseId, errorCode: 'M1_OUTPUT_INVALID',
        documentName: documentTitleOf(run),
      });
      if (card !== null) await refreshCard(run.cardMessageId, card);
      return;
    }
    try {
      rmSync(outputPath, { force: true });
    } catch {
      // best effort
    }

    store.writeArtifact(runId, 'analysis', updated);
    const latest = store.update(runId, (record) => {
      record.status = record.status === 'result_recorded' ? 'result_recorded' : 'reviewing';
      record.counts = { ...(record.counts ?? {}), cases: Array.isArray(updated.cases) ? updated.cases.length : 0 };
    });
    await refreshDoc(runId);
    const final = store.get(runId);
    const card = buildCaseDetailCard({
      analysis: updated, runId, revision: final.revision, caseId, documentName: documentTitleOf(final),
    });
    if (card !== null) await refreshCard(final.cardMessageId, card);
    logLine('info', `m1 run ${runId} case ${caseId} ${decision}`);
  }

  async function askDecisionComment(run, value) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return;
    const card = buildCommentPromptCard({
      analysis,
      runId: run.runId,
      revision: run.revision,
      caseId: value.caseId,
      decision: DECISIONS[value.action],
      page: value.page,
    });
    if (card === null) return;
    // One card carries one prompt at a time: opening the review comment prompt
    // invalidates a result prompt left on the same card, and vice versa.
    resultPrompts.delete(run.cardMessageId);
    await refreshCard(run.cardMessageId, card);
    decisionPrompts.set(run.cardMessageId, {
      runId: run.runId,
      caseId: value.caseId,
      decision: DECISIONS[value.action],
      actor: value.actorId,
      expiresAt: clock() + PROMPT_TTL_MS,
    });
  }

  async function askResult(run, value) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return;
    const card = buildResultPromptCard({
      analysis, runId: run.runId, revision: run.revision, caseId: value.caseId, page: value.page,
    });
    if (card === null) return;
    decisionPrompts.delete(run.cardMessageId);
    await refreshCard(run.cardMessageId, card);
    resultPrompts.set(run.cardMessageId, {
      runId: run.runId,
      caseId: value.caseId,
      actor: value.actorId,
      expiresAt: clock() + PROMPT_TTL_MS,
    });
  }

  async function applyResult({ runId, caseId, text, actor, replyId }) {
    let run = store.get(runId);
    if (!run) return false;
    run = await ensureRunTitle(run);
    const analysis = analysisOf(runId);
    if (analysis === undefined) return false;
    const item = Array.isArray(analysis.cases)
      ? analysis.cases.find((candidate) => candidate.case_id === caseId)
      : undefined;
    if (item === undefined) return false;
    const assertions = Array.isArray(item.expectation?.assertions) ? item.expectation.assertions : [];

    const parsed = parseResultReply({ text, assertions });
    if (!parsed.ok) {
      await notify(replyId, parsed.code);
      return false;
    }
    if (parsed.decision !== 'BLOCKED' && item.review_status !== 'APPROVED') {
      await notify(replyId, NOTICES.resultNeedsApproved);
      return false;
    }
    const digest = analysis?.provenance?.output_digest;
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      await notify(replyId, 'M1_OUTPUT_INVALID');
      return false;
    }

    const payload = {
      case_id: caseId,
      run_id: runId,
      source_result_digest: digest,
      decision: parsed.decision,
      reviewer: actor,
      comment: parsed.comment,
      observations: parsed.observations,
      evidence_ids: parsed.evidenceIds,
      created_at: new Date(clock()).toISOString(),
    };
    const analysisPath = store.writeArtifact(runId, 'analysis', analysis);
    const payloadPath = store.writeArtifact(runId, 'result-input', payload);
    const outputPath = join(m1.paths.dir, runId, 'analysis.result.json');
    const recorded = await bridge.recordResult({
      analysis: analysisPath, result: payloadPath, output: outputPath,
    });
    if (!recorded.ok) {
      await notify(replyId, recorded.code);
      return false;
    }
    let updated;
    try {
      updated = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch {
      await notify(replyId, 'M1_OUTPUT_INVALID');
      return false;
    }
    try {
      rmSync(outputPath, { force: true });
    } catch {
      // best effort
    }

    store.writeArtifact(runId, 'analysis', updated);
    const latest = store.update(runId, (record) => {
      record.status = 'result_recorded';
      record.lastResult = { caseId, decision: parsed.decision, at: payload.created_at };
    });
    await refreshDoc(runId);
    const final = store.get(runId);
    const card = buildCaseDetailCard({
      analysis: updated, runId, revision: final.revision, caseId, documentName: documentTitleOf(final),
    });
    if (card !== null) await refreshCard(final.cardMessageId, card);
    await notify(replyId, `结果已登记：${parsed.decision}`);
    return true;
  }

  async function runGapReport(run) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return undefined;
    const analysisPath = store.writeArtifact(run.runId, 'analysis', analysis);
    const outputPath = join(m1.paths.dir, run.runId, 'gap-report.next.json');
    const generated = await bridge.reportGaps({ input: analysisPath, output: outputPath });
    if (!generated.ok) {
      await refreshCard(run.cardMessageId, buildGapCard({
        runId: run.runId, revision: run.revision, errorCode: generated.code,
      }));
      return undefined;
    }
    const report = generated.json;
    store.writeArtifact(run.runId, 'gap-report', report);
    try {
      rmSync(outputPath, { force: true });
    } catch {
      // best effort
    }
    const reasons = Array.isArray(report?.blocked_reason) ? report.blocked_reason : [];
    const latest = store.update(run.runId, (record) => {
      record.gaps = { status: reasons.length ? 'BLOCKED' : 'PASS', reasons };
    });
    await refreshDoc(run.runId);
    const final = store.get(run.runId);
    await refreshCard(final.cardMessageId, buildGapCard({
      gap: report, runId: final.runId, revision: final.revision,
    }));
    return report;
  }

  async function runHandoff(run) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return undefined;
    const analysisPath = store.writeArtifact(run.runId, 'analysis', analysis);
    const outputPath = join(m1.paths.dir, run.runId, 'handoff.next.json');
    const promoted = await bridge.promoteM1({ input: analysisPath, output: outputPath });
    if (!promoted.ok) {
      await refreshCard(run.cardMessageId, buildHandoffCard({
        runId: run.runId, revision: run.revision, errorCode: promoted.code,
      }));
      return undefined;
    }
    const handoff = promoted.json;
    store.writeArtifact(run.runId, 'handoff', handoff);
    try {
      rmSync(outputPath, { force: true });
    } catch {
      // best effort
    }
    const latest = store.update(run.runId, (record) => {
      record.handoff = {
        status: handoff?.status === 'READY_FOR_M0_REVIEW' ? 'READY_FOR_M0_REVIEW' : 'BLOCKED',
        unresolved: Array.isArray(handoff?.unresolved_bindings) ? handoff.unresolved_bindings : [],
      };
    });
    await refreshDoc(run.runId);
    const final = store.get(run.runId);
    await refreshCard(final.cardMessageId, buildHandoffCard({
      handoff, runId: final.runId, revision: final.revision,
    }));
    return handoff;
  }

  async function runExport(run) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return;
    let gap;
    let handoff;
    try {
      handoff = store.readArtifact(run.runId, 'handoff');
    } catch {
      handoff = undefined;
    }
    // Reviews and results change after the last gap run; always regenerate so
    // the export never ships a stale BLOCKED/PASS verdict.
    gap = await runGapReport(run);
    if (gap === undefined) {
      await notify(run.messageId, NOTICES.gapUnavailable);
      return;
    }
    if (handoff === undefined) handoff = await runHandoff(run);
    if (handoff === undefined) {
      await notify(run.messageId, NOTICES.handoffUnavailable);
      return;
    }

    const exportDir = join(m1.paths.dir, run.runId, 'export');
    mkdirSync(exportDir, { recursive: true });
    const files = ['report.md', 'cases.csv', 'coverage.json', 'gap.json', 'handoff.json'];
    writeFileSync(join(exportDir, 'report.md'), renderReportMarkdown({ run, analysis, gap, handoff }));
    writeFileSync(join(exportDir, 'cases.csv'), renderCasesCsv(analysis));
    writeFileSync(join(exportDir, 'coverage.json'), JSON.stringify(gap?.coverage_by_category ?? {}, null, 2));
    writeFileSync(join(exportDir, 'gap.json'), JSON.stringify(gap ?? {}, null, 2));
    writeFileSync(join(exportDir, 'handoff.json'), JSON.stringify(handoff ?? {}, null, 2));

    let sent = 0;
    for (const name of files) {
      try {
        await lark.sendFile({ chatId: run.chatId, filePath: join(exportDir, name) });
        sent += 1;
      } catch (error) {
        logLine('warn', `m1 export ${name} failed: ${error?.message ?? 'M1_EXPORT_SEND'}`);
      }
    }
    store.update(run.runId, (record) => {
      record.exports = { dir: exportDir, files, sent, at: new Date(clock()).toISOString() };
    });
    await notify(run.messageId, `已导出 ${sent} 个文件：${files.join('、')}`);
  }

  function runManager(action, run) {
    if (action === 'gaps') return runGapReport(run);
    if (action === 'handoff') return runHandoff(run);
    return runExport(run);
  }

  async function handlePromptReply(message, actor) {
    let parent = '';
    if (typeof message?.parent_id === 'string' && message.parent_id !== '') parent = message.parent_id;
    else if (typeof message?.root_id === 'string') parent = message.root_id;
    if (parent === '') return false;

    const decision = decisionPrompts.get(parent);
    if (decision !== undefined) {
      if (decision.actor !== actor) return false;
      if (clock() > decision.expiresAt) {
        decisionPrompts.delete(parent);
        await notify(message.message_id, NOTICES.promptExpired);
        return true;
      }
      const text = extractPlainText(message).trim();
      if (text === '' || text.length > 500) {
        await notify(message.message_id, NOTICES.invalidComment);
        return true;
      }
      // The review CLI takes the comment as argv, and the runner refuses an
      // ASCII double quote there. Normalize it rather than losing the review.
      const comment = text.replace(/"/g, "'");
      // Reviewing rewrites the whole analysis artifact, so it must hold the
      // same slot as every other mutation; a prompt survives a busy answer.
      const started = slot.tryStart('m1-review', async () => {
        try {
          await applyReview({
            runId: decision.runId, caseId: decision.caseId, decision: decision.decision, comment, actor,
          });
        } catch (error) {
          logLine('error', `m1 review reply failed: ${error?.message ?? 'M1_REVIEW_FAILED'}`);
          await notify(message.message_id, 'M1_REVIEW_FAILED');
        }
      });
      if (!started.accepted) {
        await notify(message.message_id, NOTICES.busy);
        return true;
      }
      decisionPrompts.delete(parent);
      track(() => started.done);
      return true;
    }

    const result = resultPrompts.get(parent);
    if (result !== undefined) {
      if (result.actor !== actor) return false;
      if (clock() > result.expiresAt) {
        resultPrompts.delete(parent);
        await notify(message.message_id, NOTICES.promptExpired);
        return true;
      }
      const started = slot.tryStart('m1-result', async () => {
        let recorded = false;
        try {
          recorded = await applyResult({
            runId: result.runId,
            caseId: result.caseId,
            text: extractPlainText(message).trim(),
            actor,
            replyId: message.message_id,
          });
        } catch (error) {
          logLine('error', `m1 result reply failed: ${error?.message ?? 'M1_RESULT_FAILED'}`);
          await notify(message.message_id, 'M1_RESULT_FAILED');
          return;
        }
        if (recorded) resultPrompts.delete(parent);
      });
      if (!started.accepted) {
        await notify(message.message_id, NOTICES.busy);
        return true;
      }
      track(() => started.done);
      return true;
    }
    return false;
  }

  function artifactSafe(runId, name) {
    try {
      return store.readArtifact(runId, name);
    } catch {
      return undefined;
    }
  }

  function projectNameOf(projectId) {
    const list = Array.isArray(config?.projects) ? config.projects : [];
    const found = list.find((project) => project?.id === projectId);
    return typeof found?.name === 'string' && found.name !== '' ? found.name : projectId;
  }

  async function refreshLedger(runId) {
    if (doc === null) return;
    let run = store.get(runId);
    if (!run) return;
    run = await ensureRunTitle(run);
    const analysis = analysisOf(runId);
    const cases = Array.isArray(analysis?.cases) ? analysis.cases : [];
    const approved = cases.filter((item) => item.review_status === 'APPROVED').length;
    const projectId = typeof run.projectId === 'string' && run.projectId !== '' ? run.projectId : 'default';
    try {
      const record = await doc.upsertLedger({
        projectId,
        projectName: projectNameOf(projectId),
        entry: {
          runId: run.runId,
          name: documentTitleOf(run),
          analysisId: run.analysisId ?? '',
          status: run.status,
          cases: cases.length,
          approved,
          docUrl: run.doc?.url ?? '',
        },
      });
      if (record && typeof record.token === 'string' && record.token !== '') {
        store.update(runId, (r) => {
          r.ledger = { token: record.token, url: record.url, status: record.status };
        });
      }
    } catch (error) {
      logLine('warn', `m1 ledger failed: ${error?.message ?? 'M1_DOC_LEDGER'}`);
    }
  }

  async function ensureDoc(runId) {
    if (doc === null) return undefined;
    let run = store.get(runId);
    const analysis = analysisOf(runId);
    if (!run || analysis === undefined) return undefined;
    if (run.doc) return run.doc;
    run = await ensureRunTitle(run);
    const title = analysisDocTitle({ fileName: documentTitleOf(run), at: clock() });
    let state;
    try {
      state = await doc.createDoc({
        title, content: renderAnalysisDoc({ run, analysis, now: clock() }), format: 'xml',
      });
    } catch (error) {
      logLine('warn', `m1 doc create failed: ${error?.message ?? 'M1_DOC_CREATE'}`);
      state = { status: 'unknown', title };
    }
    store.update(runId, (r) => {
      r.doc = state;
    });
    await refreshLedger(runId);
    return state;
  }

  async function refreshDoc(runId) {
    if (doc === null) return;
    let run = store.get(runId);
    if (!run || !run.doc || run.doc.status === 'disabled') return;
    if (run.doc.status === 'unknown') {
      // A create whose outcome was unknown may still have produced a document.
      // Try to take it over by its unique title before every milestone; never
      // create a second document.
      const title = typeof run.doc.title === 'string' ? run.doc.title : '';
      const found = title !== '' && typeof doc.findDoc === 'function'
        ? await doc.findDoc(title)
        : undefined;
      if (found === undefined) return;
      run = store.update(runId, (r) => {
        r.doc = {
          status: 'ready', token: found.token, url: found.url, title, recovered: true,
        };
      });
    }
    if (typeof run.doc.token !== 'string' || run.doc.token === '') return;
    const analysis = analysisOf(runId);
    if (analysis === undefined) return;
    run = await ensureRunTitle(run);
    const content = renderAnalysisDoc({
      run,
      analysis,
      gap: artifactSafe(runId, 'gap-report'),
      now: clock(),
    });
    let status;
    try {
      status = await doc.updateDoc({ token: run.doc.token, content, format: 'xml' });
    } catch (error) {
      logLine('warn', `m1 doc update failed: ${error?.message ?? 'M1_DOC_UPDATE'}`);
      status = { status: 'stale' };
    }
    store.update(runId, (r) => {
      r.doc = { ...r.doc, status: status.status, syncedAt: new Date(clock()).toISOString() };
    });
    await refreshLedger(runId);
  }

  function tapdWorkspaceOf(run) {
    const projectId = run?.projectId;
    if (typeof projectId !== 'string' || projectId === '') return undefined;
    const workspace = m1?.tapd?.workspaces?.[projectId];
    if (!workspace) return undefined;
    const tokenFile = config?.tapd?.workspaces?.[projectId]?.tokenFile ?? config?.tapd?.tokenFile;
    return { ...workspace, projectId, projectName: projectNameOf(projectId), tokenFile };
  }

  function tapdReadyFor(run, analysis) {
    if (m1?.tapd?.enabled !== true || tapdCases === null) return false;
    if (tapdWorkspaceOf(run) === undefined) return false;
    return (Array.isArray(analysis?.cases) ? analysis.cases : [])
      .some((item) => item.review_status === 'APPROVED' && item.approved === true);
  }

  function titlesOf(analysis) {
    const titles = {};
    for (const item of Array.isArray(analysis?.cases) ? analysis.cases : []) {
      titles[item.case_id] = item.title;
    }
    return titles;
  }

  function updateTapdState(runId, caseId, state) {
    store.update(runId, (record) => {
      record.tapdCases = {
        ...(record.tapdCases ?? {}),
        [caseId]: { ...(record.tapdCases?.[caseId] ?? {}), ...state, at: new Date(clock()).toISOString() },
      };
    });
  }

  function tapdBlockedReason(states) {
    const values = Object.values(states ?? {});
    if (values.some((value) => value?.status === 'sending')) return NOTICES.tapdBusy;
    if (values.some((value) => value?.status === 'unknown')) return NOTICES.tapdUnknownPending;
    return '';
  }

  function doneCaseIds(states) {
    return Object.entries(states ?? {})
      .filter(([, value]) => value?.status === 'done')
      .map(([caseId]) => caseId);
  }

  async function showTapdConfirm(run) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return;
    const workspace = tapdWorkspaceOf(run);
    if (workspace === undefined) {
      await noticeFor(run, 'M1_TAPD_NOT_CONFIGURED');
      return;
    }
    const states = run.tapdCases ?? {};
    const blocked = tapdBlockedReason(states);
    if (blocked !== '') {
      // The status card carries the only reachable 「核对」 entry; repaint it so
      // an unknown case cannot strand the flow behind a notice-only reply.
      await refreshCard(run.cardMessageId, buildTapdCasesCard({
        states,
        titles: titlesOf(analysis),
        runId: run.runId,
        revision: run.revision,
      }));
      await noticeFor(run, blocked);
      return;
    }
    const plan = planCaseBatch({
      analysis,
      workspace,
      projectName: workspace.projectName,
      analysisId: analysis.analysis_id,
      limit: m1?.limits?.maxCasesPerBatch ?? 50,
      skip: doneCaseIds(states),
    });
    await refreshCard(run.cardMessageId, buildTapdConfirmCard({
      plan,
      projectName: workspace.projectName,
      workspaceId: workspace.workspaceId,
      categoryId: workspace.categoryId,
      type: workspace.type,
      limit: m1?.limits?.maxCasesPerBatch ?? 50,
      runId: run.runId,
      revision: run.revision,
    }));
  }

  async function runTapdCases(run) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return;
    const workspace = tapdWorkspaceOf(run);
    if (workspace === undefined) return;
    // Re-pressing the confirmation must never rewrite a finished case or
    // resend an unknown one; only failed/pending entries may be attempted.
    const states = run.tapdCases ?? {};
    const blocked = tapdBlockedReason(states);
    if (blocked !== '') {
      // The status card carries the only reachable 「核对」 entry; repaint it so
      // an unknown case cannot strand the flow behind a notice-only reply.
      await refreshCard(run.cardMessageId, buildTapdCasesCard({
        states,
        titles: titlesOf(analysis),
        runId: run.runId,
        revision: run.revision,
      }));
      await noticeFor(run, blocked);
      return;
    }
    const plan = planCaseBatch({
      analysis,
      workspace,
      projectName: workspace.projectName,
      analysisId: analysis.analysis_id,
      limit: m1?.limits?.maxCasesPerBatch ?? 50,
      skip: doneCaseIds(states),
    });
    if (plan.ready.length === 0) {
      await noticeFor(run, 'M1_TAPD_NOTHING_TO_CREATE');
      return;
    }

    let stopped = false;
    let attempted = 0;
    for (const item of plan.ready) {
      if (stopped) break;
      attempted += 1;
      const marker = caseMarker(analysis.analysis_id, item.caseId);
      updateTapdState(run.runId, item.caseId, { status: 'sending' });
      try {
        const rows = await tapdCases.findCases({
          workspaceId: workspace.workspaceId,
          name: item.payload.name,
          tokenFile: workspace.tokenFile,
        });
        const hit = caseExists(rows, { name: item.payload.name, marker });
        if (hit !== undefined) {
          updateTapdState(run.runId, item.caseId, { status: 'done', tapdId: hit.id, reused: true });
          continue;
        }
      } catch (error) {
        updateTapdState(run.runId, item.caseId, {
          status: 'unknown', error: safeCode(error?.code) || 'TAPD_UNKNOWN',
        });
        stopped = true;
        continue;
      }

      try {
        const created = await tapdCases.createCase(item.payload, { tokenFile: workspace.tokenFile });
        updateTapdState(run.runId, item.caseId, { status: 'done', tapdId: created.caseId });
      } catch (error) {
        const code = safeCode(error?.code) || 'TAPD_UNKNOWN';
        if (code === 'TAPD_REJECTED' || code === 'TAPD_UNSENT') {
          updateTapdState(run.runId, item.caseId, { status: 'failed', error: code });
        } else {
          updateTapdState(run.runId, item.caseId, { status: 'unknown', error: code });
          stopped = true;
        }
      }
    }

    store.update(run.runId, (record) => {
      record.tapdBatch = {
        at: new Date(clock()).toISOString(),
        workspaceId: workspace.workspaceId,
        attempted,
        total: plan.ready.length,
        skipped: plan.skipped.length,
        stopped,
      };
    });
    await refreshDoc(run.runId);
    const latest = store.get(run.runId);
    await refreshCard(latest.cardMessageId, buildTapdCasesCard({
      states: latest.tapdCases ?? {},
      titles: titlesOf(analysis),
      runId: latest.runId,
      revision: latest.revision,
    }));
  }

  async function checkTapdCases(run) {
    const analysis = analysisOf(run.runId);
    if (analysis === undefined) return;
    const workspace = tapdWorkspaceOf(run);
    if (workspace === undefined) return;
    const states = { ...(run.tapdCases ?? {}) };

    for (const [caseId, state] of Object.entries(states)) {
      if (state?.status !== 'unknown' && state?.status !== 'sending') continue;
      const item = (Array.isArray(analysis.cases) ? analysis.cases : [])
        .find((candidate) => candidate.case_id === caseId);
      if (item === undefined) continue;
      const name = buildCaseName({ projectName: workspace.projectName, case: item });
      const marker = caseMarker(analysis.analysis_id, caseId);
      try {
        const rows = await tapdCases.findCases({
          workspaceId: workspace.workspaceId,
          name,
          tokenFile: workspace.tokenFile,
        });
        const hit = caseExists(rows, { name, marker });
        if (hit !== undefined) {
          updateTapdState(run.runId, caseId, { status: 'done', tapdId: hit.id, reconciled: true });
        } else {
          updateTapdState(run.runId, caseId, { status: 'unknown', error: 'TAPD_NOT_FOUND' });
        }
      } catch (error) {
        updateTapdState(run.runId, caseId, {
          status: 'unknown', error: safeCode(error?.code) || 'TAPD_UNKNOWN',
        });
      }
    }

    await refreshDoc(run.runId);
    const latest = store.get(run.runId);
    await refreshCard(latest.cardMessageId, buildTapdCasesCard({
      states: latest.tapdCases ?? {},
      titles: titlesOf(analysis),
      runId: latest.runId,
      revision: latest.revision,
    }));
  }

  function activeWindow(actor) {
    const entry = pending.get(actor);
    if (entry === undefined) return undefined;
    if (clock() > entry.expiresAt) {
      pending.delete(actor);
      return undefined;
    }
    return entry;
  }

  async function isAutoSender(actor) {
    if (!autoEnabled) return false;
    if (autoSenders.has(actor)) return true;
    const names = [...autoSenders].filter((value) => !value.startsWith('ou_'));
    if (names.length === 0) return false;
    const cached = senderNames.get(actor);
    let name = cached?.name;
    if (cached === undefined || clock() > cached.expiresAt) {
      try {
        name = typeof lark.getSenderName === 'function' ? await lark.getSenderName(actor) : '';
      } catch {
        name = '';
      }
      // A failed lookup is retried next time instead of being cached forever.
      if (String(name).trim() === '') senderNames.delete(actor);
      else senderNames.set(actor, { name, expiresAt: clock() + SENDER_NAME_TTL_MS });
    }
    return names.includes(String(name).trim());
  }

  function cleanTitle(value) {
    return String(value ?? '')
      .replace(/^#+\s*/, '')
      .replace(/[*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  }

  function titleOf(markdown) {
    const text = String(markdown ?? '');
    // docs +fetch emits <title> as the real title; an H1 may be just the first
    // section heading ("设计目的"), so prefer the tag when present.
    const tag = /<title>([^<]{1,300})<\/title>/i.exec(text);
    if (tag) return cleanTitle(tag[1]);
    const match = /^#\s+(.+)$/m.exec(text);
    return cleanTitle(match ? match[1] : '');
  }

  function documentTitleOf(run) {
    return cleanTitle(run?.source?.title) || cleanTitle(run?.file?.fileName) || '';
  }

  // Older runs stored the first heading as fileName. Fetch the real document
  // title once by token and persist it, so source labels stay stable.
  async function ensureRunTitle(run) {
    if (!run || cleanTitle(run.source?.title) !== '') return run;
    const token = run.source?.docToken;
    if (typeof token !== 'string' || token === '') return run;
    try {
      const meta = await lark.getDocumentMeta({ token });
      const title = cleanTitle(meta?.title);
      if (title === '') return run;
      return store.update(run.runId, (record) => {
        record.source = { ...(record.source ?? {}), title };
      });
    } catch {
      return run;
    }
  }

  // Only a run that already produced (or is producing) an analysis may answer
  // a later request; an extraction-only run has no cases or document to reuse.
  const REUSABLE_STATUSES = new Set(['extracting', 'analyzing', 'drafted', 'reviewing', 'result_recorded']);
  const reusableByKey = (run, key, requireAnalysis) => run?.source?.key === key
    && REUSABLE_STATUSES.has(run.status)
    && (!requireAnalysis || typeof run.analysisId === 'string');

  function fileHash(path) {
    try {
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
      return '';
    }
  }

  function findDuplicateFile(runId, hash, { requireAnalysis = false } = {}) {
    return store.list().find(
      (run) => run.runId !== runId && reusableByKey(run, `sha256:${hash}`, requireAnalysis),
    );
  }

  function findReusableRun(key, { requireAnalysis = true } = {}) {
    return store.list().find((run) => reusableByKey(run, key, requireAnalysis));
  }

  async function duplicateFile({ message, runId, cardMessageId, file, staged, requireAnalysis = false }) {
    const hash = fileHash(staged.sourcePath);
    if (hash === '') return false;
    store.update(runId, (record) => {
      record.source = {
        kind: 'file', key: `sha256:${hash}`, sha256: hash, fileName: file.fileName, title: cleanTitle(file.fileName),
      };
    });
    const existing = findDuplicateFile(runId, hash, { requireAnalysis });
    if (existing === undefined) return false;

    store.update(runId, (record) => {
      record.status = 'duplicate';
      record.duplicateOf = existing.runId;
    });
    await refreshCard(cardMessageId, buildExtractCard({
      status: 'duplicate',
      file: { fileName: file.fileName, bytes: staged.bytes },
      runId,
    }));
    const url = existing.doc?.url ?? existing.ledger?.url ?? '';
    await notify(message.message_id, url !== ''
      ? `该文件已分析过：${url}`
      : `该文件已分析过（分析编号 ${existing.analysisId ?? existing.runId}）。`);
    return true;
  }

  function externalLinks(text, docLinks) {
    const known = new Set(docLinks.map((link) => link.url));
    const out = [];
    for (const match of String(text ?? '').matchAll(/https?:\/\/[^\s<>"'）)】\]]+/g)) {
      const url = match[0].replace(/[.,;!?，。；！？]+$/u, '');
      if (known.has(url) || out.includes(url)) continue;
      out.push(url);
      if (out.length >= 20) break;
    }
    return out;
  }

  function attachmentKind(item) {
    const name = String(item?.name ?? '').toLowerCase();
    const mime = String(item?.mime ?? '').toLowerCase();
    if (name.endsWith('.xlsx') || name.endsWith('.xlsm') || mime.includes('spreadsheetml')) return 'xlsx';
    if (name.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
    if (name.endsWith('.docx') || mime.includes('wordprocessingml')) return 'docx';
    if (name.endsWith('.csv')) return 'csv';
    if (/\.(md|markdown|txt|json)$/.test(name)) return 'text';
    return '';
  }

  function clipCsv(text, maxRows = 200) {
    const lines = String(text ?? '').split(/\r?\n/);
    return lines.slice(0, maxRows).join('\n') + (lines.length > maxRows ? '\n（CSV 已截断）' : '');
  }

  async function extractAttachments({ structure, assetsDir, limits }) {
    const extracted = [];
    const unresolved = [];
    const list = Array.isArray(structure?.attachments) ? structure.attachments : [];
    if (list.length === 0) return { extracted, unresolved };
    if (typeof assetsDir !== 'string' || assetsDir === '') {
      for (const item of list) unresolved.push(`附件 ${item.name || item.token}：未提取内容`);
      return { extracted, unresolved };
    }

    mkdirSync(assetsDir, { recursive: true });
    const maxBytes = limits.maxAttachmentBytes ?? 50 * 1024 * 1024;
    const maxCount = limits.maxAttachments ?? 5;
    const limitChars = 50_000;

    for (const item of list.slice(0, maxCount)) {
      const name = item.name || item.token;
      if (item.size > maxBytes) {
        unresolved.push(`附件 ${name}：超过大小上限`);
        continue;
      }
      const kind = attachmentKind(item);
      if (kind === '') {
        unresolved.push(`附件 ${name}：类型不支持`);
        continue;
      }

      const target = join(assetsDir, `${item.token}-${safeSourceName(item.name || item.token)}`);
      let savedPath = target;
      try {
        const saved = await lark.downloadDriveFile({ token: item.token, outputPath: target });
        // The CLI may add an extension or report another path; read what it wrote.
        if (typeof saved?.path === 'string' && saved.path !== '') savedPath = saved.path;
        const actual = Number.isFinite(saved?.size) && saved.size > 0 ? saved.size : statSync(savedPath).size;
        if (actual > maxBytes) {
          unresolved.push(`附件 ${name}：超过大小上限`);
          continue;
        }
      } catch {
        unresolved.push(`附件 ${name}：下载失败`);
        continue;
      }

      try {
        if (kind === 'docx') {
          const extractDir = join(assetsDir, `${item.token}-extract`);
          const extractedDoc = await bridge.extractDocument({ input: savedPath, outputDir: extractDir });
          if (!extractedDoc.ok) {
            unresolved.push(`附件 ${name}：${extractedDoc.code}`);
            continue;
          }
          const source = JSON.parse(readFileSync(join(extractDir, 'source.json'), 'utf8'));
          const text = (Array.isArray(source?.sections) ? source.sections : [])
            .map((section) => String(section.text ?? ''))
            .join('\n')
            .trim();
          if (text === '') {
            unresolved.push(`附件 ${name}：未提取到文本`);
            continue;
          }
          extracted.push({ name, content: text.slice(0, limitChars) });
        } else if (kind === 'xlsx' || kind === 'pdf') {
          const output = join(assetsDir, `${item.token}.json`);
          const script = ASSET_SCRIPT;
          const parsed = await bridge.extractAsset({ script, file: savedPath, kind, output });
          if (!parsed.ok || parsed.json?.ok !== true) {
            unresolved.push(`附件 ${name}：${parsed.code ?? parsed.json?.code ?? '解析失败'}`);
            continue;
          }
          if (kind === 'xlsx') {
            const table = sheetToMarkdown(
              (parsed.json.rows ?? []).map((row) => row.map((value) => ({ value }))),
              { maxRows: limits.maxSheetRows ?? 200, maxCols: limits.maxSheetCols ?? 30 },
            );
            const note = parsed.json.truncated === true ? '\n（内容已截断）' : '';
            extracted.push({ name, content: (table || '（空表）') + note });
          } else {
            const text = String(parsed.json.text ?? '').trim();
            if (text === '') {
              unresolved.push(`附件 ${name}：未提取到文本`);
              continue;
            }
            const note = parsed.json.truncated === true ? '\n（内容已截断）' : '';
            extracted.push({ name, content: text.slice(0, limitChars) + note });
          }
        } else {
          let text = readFileSync(savedPath, 'utf8');
          if (kind === 'csv') text = clipCsv(text, limits.maxSheetRows ?? 200);
          text = text.trim();
          if (text === '') {
            unresolved.push(`附件 ${name}：空文件`);
            continue;
          }
          extracted.push({ name, content: text.slice(0, limitChars) });
        }
      } catch {
        unresolved.push(`附件 ${name}：解析失败`);
      }
    }
    if (list.length > maxCount) {
      unresolved.push(`附件：超过 ${maxCount} 个上限的 ${list.length - maxCount} 个未处理`);
    }
    return { extracted, unresolved };
  }

  async function extractVideos({ structure, assetsDir, limits, allowDescribe = false }) {
    const extracted = [];
    const unresolved = [];
    const list = Array.isArray(structure?.videos) ? structure.videos : [];
    if (list.length === 0) return { extracted, unresolved };
    const maxCount = limits.maxVideos ?? 2;
    // Frames are only useful to a vision model. Without the model gate the
    // video must stay unread instead of being downloaded and described.
    if (allowDescribe !== true) {
      for (const item of list.slice(0, maxCount)) {
        unresolved.push(`视频 ${item.name || item.token}：未授权模型分析，未读取`);
      }
      return { extracted, unresolved };
    }
    if (typeof assetsDir !== 'string' || assetsDir === '') {
      for (const item of list) unresolved.push(`视频 ${item.name || item.token}：未提取内容`);
      return { extracted, unresolved };
    }

    mkdirSync(assetsDir, { recursive: true });
    const maxBytes = limits.maxVideoBytes ?? 100 * 1024 * 1024;
    const framesPerVideo = limits.framesPerVideo ?? 6;

    for (const item of list.slice(0, maxCount)) {
      const name = item.name || item.token;
      if (item.size > maxBytes) {
        unresolved.push(`视频 ${name}：超过大小上限`);
        continue;
      }
      const target = join(assetsDir, `${item.token}-${safeSourceName(item.name || item.token)}`);
      let savedPath = target;
      try {
        const saved = await lark.downloadDriveFile({ token: item.token, outputPath: target });
        if (typeof saved?.path === 'string' && saved.path !== '') savedPath = saved.path;
        const actual = Number.isFinite(saved?.size) && saved.size > 0 ? saved.size : statSync(savedPath).size;
        if (actual > maxBytes) {
          unresolved.push(`视频 ${name}：超过大小上限`);
          continue;
        }
      } catch {
        unresolved.push(`视频 ${name}：下载失败`);
        continue;
      }

      const framesDir = join(assetsDir, `${item.token}-frames`);
      const frames = await videoFrames({
        ffmpeg: limits.ffmpeg ?? 'ffmpeg',
        input: savedPath,
        outputDir: framesDir,
        count: framesPerVideo,
      });
      if (!frames.ok) {
        unresolved.push(`视频 ${name}：抽帧失败`);
        continue;
      }

      const output = join(assetsDir, `${item.token}-media.json`);
      let described;
      try {
        described = await bridge.describeMedia({ frames: framesDir, output });
      } catch {
        unresolved.push(`视频 ${name}：描述失败`);
        continue;
      }
      if (!described.ok || typeof described.json?.summary !== 'string') {
        unresolved.push(`视频 ${name}：${described.code ?? '描述失败'}`);
        continue;
      }

      const json = described.json;
      const scenes = (Array.isArray(json.scenes) ? json.scenes : [])
        .map((scene) => `第${scene.frame}帧：${scene.description}`)
        .join('\n');
      const uncertain = (Array.isArray(json.uncertain) ? json.uncertain : [])
        .map((line) => `- ${line}`)
        .join('\n');
      const description = [
        json.summary.trim(),
        scenes,
        uncertain === '' ? '' : `不确定：\n${uncertain}`,
        '（未分析音频）',
      ].filter((part) => part !== '').join('\n\n');
      extracted.push({ name, description });
    }
    if (list.length > maxCount) {
      unresolved.push(`视频：超过 ${maxCount} 个上限的 ${list.length - maxCount} 个未处理`);
    }
    return { extracted, unresolved };
  }

  async function enrichLinkDocument({ primary, xml, mainToken, limits = {}, assetsDir, allowMediaDescribe = false }) {
    const structure = parseDocumentStructure(xml);
    const unresolved = [];
    const whiteboards = [];
    const sheets = [];
    const linkedDocs = [];

    for (const board of structure.whiteboards.slice(0, 5)) {
      try {
        const nodes = await lark.exportWhiteboardRaw({ token: board.token });
        whiteboards.push({ token: board.token, texts: collectWhiteboardTexts(nodes) });
      } catch {
        unresolved.push(`画板 ${board.token}：读取失败`);
      }
    }
    if (structure.whiteboards.length > 5) {
      unresolved.push(`画板：超过 5 个上限的 ${structure.whiteboards.length - 5} 个未读取`);
    }

    for (const sheet of structure.sheets.slice(0, 5)) {
      if (sheet.sheetId === '') {
        unresolved.push(`内嵌表格 ${sheet.token}：缺少 sheet-id`);
        continue;
      }
      try {
        const cells = await lark.readSheet({ token: sheet.token, sheetId: sheet.sheetId });
        const rowCap = limits.maxSheetRows ?? 200;
        if ((Array.isArray(cells) ? cells.length : 0) >= rowCap) {
          unresolved.push(`内嵌表格 ${sheet.sheetId}：达到 ${rowCap} 行读取上限，可能已截断`);
        }
        sheets.push({
          sheetId: sheet.sheetId,
          table: sheetToMarkdown(cells, {
            maxRows: rowCap,
            maxCols: limits.maxSheetCols ?? 30,
          }),
        });
      } catch {
        unresolved.push(`内嵌表格 ${sheet.sheetId}：读取失败`);
      }
    }
    if (structure.sheets.length > 5) {
      unresolved.push(`内嵌表格：超过 5 个上限的 ${structure.sheets.length - 5} 个未读取`);
    }

    const allDocLinks = extractDocLinks(primary, documentHosts)
      .filter((link) => link.token !== mainToken);
    const docLinks = allDocLinks.slice(0, limits.maxLinkedDocs ?? 3);
    if (allDocLinks.length > docLinks.length) {
      unresolved.push(`关联文档：超过 ${docLinks.length} 篇上限的 ${allDocLinks.length - docLinks.length} 篇未读取`);
    }
    for (const link of docLinks) {
      try {
        const doc = await lark.fetchDocument({ doc: link.url });
        const text = String(doc?.content ?? '');
        if (text.trim() === '') {
          unresolved.push(`关联文档 ${link.url}：正文为空`);
          continue;
        }
        const cap = limits.maxLinkedChars ?? 20_000;
        const content = text.length > cap ? `${text.slice(0, cap)}\n（关联文档过长，已截断）` : text;
        linkedDocs.push({ title: titleOf(text) || link.token, url: link.url, content });
      } catch {
        unresolved.push(`关联文档 ${link.url}：读取失败`);
      }
    }

    for (const url of externalLinks(primary, docLinks)) {
      unresolved.push(`外部链接：${url}`);
    }

    const attachmentResult = await extractAttachments({ structure, assetsDir, limits });
    const attachments = attachmentResult.extracted;
    unresolved.push(...attachmentResult.unresolved);
    const videoResult = await extractVideos({
      structure, assetsDir, limits, allowDescribe: allowMediaDescribe === true,
    });
    const videos = videoResult.extracted;
    unresolved.push(...videoResult.unresolved);

    const images = structure.images.slice(0, 50);
    if (structure.images.length > images.length) {
      unresolved.push(`图片：超过 50 张上限的 ${structure.images.length - images.length} 张未读取`);
    }
    const supplement = renderSupplement({
      images,
      whiteboards,
      sheets,
      linkedDocs,
      attachments,
      videos,
      unresolved,
    });
    const markdown = composeDocument({ primary, supplement, maxBytes });
    return {
      markdown,
      stats: {
        tables: (String(xml ?? '').match(/<table\b/g) ?? []).length,
        images: structure.images.length,
        whiteboards: structure.whiteboards.length,
        sheets: structure.sheets.length,
        attachments: attachments.length,
        videos: videos.length,
        linkedDocs: linkedDocs.length,
        unread: unresolved.length,
      },
    };
  }

  function collectDocMentions(cells) {
    const found = new Map();
    for (const row of Array.isArray(cells) ? cells : []) {
      for (const cell of Array.isArray(row) ? row : []) {
        for (const segment of Array.isArray(cell?.rich_text) ? cell.rich_text : []) {
          if (segment?.type !== 'mention' || segment.mention_type !== 22) continue;
          if (typeof segment.mention_token !== 'string' || !/^[A-Za-z0-9]{10,}$/.test(segment.mention_token)) continue;
          if (!found.has(segment.mention_token)) {
            found.set(segment.mention_token, String(segment.text ?? '').trim() || segment.mention_token);
          }
        }
      }
    }
    return found;
  }

  async function analyzeSheetLink({ message, link, actor, mode = 'analyze', explicit = false }) {
    const useModel = modelAllowed && mode === 'analyze';
    const kind = useModel ? 'analyze' : 'extract';
    let info;
    try {
      info = await lark.getWorkbookInfo({ token: link.token });
    } catch (error) {
      logLine('warn', `m1 sheet fetch failed: ${error?.message ?? 'M1_SHEET_FETCH_FAILED'}`);
      await notify(message.message_id, 'M1_SHEET_FETCH_FAILED');
      return;
    }

    const limits = m1?.ingest ?? {};
    const sheets = (Array.isArray(info?.sheets) ? info.sheets : [])
      .filter((sheet) => sheet.hidden !== true && sheet.sheetId !== '')
      .slice(0, 10);
    const title = String(info?.title ?? '').trim() || `飞书表格 ${link.token.slice(-8)}`;
    if (!explicit && isArtOnlyTitle(title)) {
      await notify(message.message_id, artSkipNotice(title));
      return;
    }

    const received = [];
    const mentions = new Map();
    for (const sheet of sheets) {
      try {
        const cells = await lark.readSheetCells({ token: link.token, sheetId: sheet.sheetId });
        received.push({ sheet, cells });
        for (const [token, text] of collectDocMentions(cells)) {
          if (!mentions.has(token)) mentions.set(token, text);
        }
      } catch (error) {
        logLine('warn', `m1 sheet read failed: ${error?.message ?? 'M1_SHEET_READ_FAILED'}`);
        received.push({ sheet, cells: null });
      }
    }

    // A schedule sheet usually indexes requirement docs in its cells. When doc
    // mentions exist, follow them; the schedule table itself is not the spec.
    if (mentions.size > 0) {
      const docs = [...mentions.entries()].slice(0, limits.maxIndexDocs ?? 5);
      await notify(message.message_id, `识别到 ${docs.length} 个需求文档，开始逐个分析：${docs.map(([, text]) => text).join('、')}`);
      for (const [token] of docs) {
        await analyzeLink({
          message,
          link: { url: token, token, kind: 'docx', host: link.host },
          actor,
          mode,
          explicit,
        });
      }
      return;
    }

    const revisionId = Number.isInteger(info?.revision) ? info.revision : 0;
    const key = `sheets:${link.token}:${revisionId}`;
    const existing = findReusableRun(key);
    if (existing !== undefined) {
      const url = existing.doc?.url ?? existing.ledger?.url ?? '';
      await notify(message.message_id, url !== ''
        ? `该文档已分析过：${url}`
        : `该文档已分析过（分析编号 ${existing.analysisId ?? existing.runId}）。`);
      return;
    }

    const parts = [`# ${title}`, ''];
    let readable = false;
    for (const { sheet, cells } of received) {
      parts.push(`## ${sheet.sheetName || sheet.sheetId}`, '');
      if (cells === null) {
        parts.push('（读取失败）', '');
        continue;
      }
      const maxRows = limits.maxSheetRows ?? 200;
      const table = sheetToMarkdown(cells, {
        maxRows,
        maxCols: limits.maxSheetCols ?? 30,
      });
      if (table.trim() !== '') {
        parts.push(table, '');
        if ((Array.isArray(cells) ? cells.length : 0) >= maxRows) {
          parts.push(`（表格读取达到 ${maxRows} 行上限，可能已截断）`, '');
        }
        readable = true;
      } else {
        parts.push('（空表）', '');
      }
    }
    if (!readable) {
      await notify(message.message_id, 'M1_DOC_EMPTY');
      return;
    }

    const primary = parts.join('\n');
    const bytes = Buffer.byteLength(primary, 'utf8');
    if (bytes > maxBytes) {
      await notify(message.message_id, 'M1_DOC_TOO_LARGE');
      return;
    }

    const file = { fileName: title, fileSize: bytes };
    const { run, cardMessageId } = await beginRun({ message, file, actor, kind });
    const runId = run.runId;

    try {
      store.update(runId, (record) => {
        record.source = {
          kind: 'sheet',
          key,
          docToken: link.token,
          revisionId,
          host: link.host,
          fileName: title,
          title,
        };
      });
      const sourceDir = join(m1.paths.dir, runId, 'source');
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(join(sourceDir, 'raw.md'), primary);
      const sourcePath = join(sourceDir, 'document.md');
      writeFileSync(sourcePath, primary);

      if (!useModel) {
        await executeExtract({ runId, cardMessageId, file, bytes, sourcePath });
        return;
      }
      await executeAnalyze({ runId, cardMessageId, file, bytes, sourcePath });
    } catch (error) {
      logLine('error', `m1 sheet analysis failed: ${error?.message ?? FALLBACK_ERROR[kind]}`);
      await failRun({ runId, kind, file, errorCode: FALLBACK_ERROR[kind], cardMessageId });
    }
  }

  async function analyzeLink({ message, link, actor, mode = 'analyze', explicit = false }) {
    if (link.kind === 'sheets') {
      await analyzeSheetLink({ message, link, actor, mode, explicit });
      return;
    }
    const useModel = modelAllowed && mode === 'analyze';
    const kind = useModel ? 'analyze' : 'extract';
    let fetched;
    try {
      fetched = await lark.fetchDocument({ doc: link.url });
    } catch (error) {
      logLine('warn', `m1 doc fetch failed: ${error?.message ?? 'M1_DOC_FETCH_FAILED'}`);
      await notify(message.message_id, 'M1_DOC_FETCH_FAILED');
      return;
    }
    const content = String(fetched?.content ?? '');
    if (content.trim() === '') {
      await notify(message.message_id, 'M1_DOC_EMPTY');
      return;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > maxBytes) {
      await notify(message.message_id, 'M1_DOC_TOO_LARGE');
      return;
    }

    const revisionId = Number.isInteger(fetched?.revisionId) ? fetched.revisionId : 0;
    // wiki links expose a node token while the fetch returns the underlying
    // document id; dedupe and metadata must use the document id.
    const docId = typeof fetched?.documentId === 'string' && fetched.documentId !== ''
      ? fetched.documentId
      : link.token;
    const key = `${docId}:${revisionId}`;
    const existing = findReusableRun(key);
    if (existing !== undefined) {
      const url = existing.doc?.url ?? existing.ledger?.url ?? '';
      await notify(message.message_id, url !== ''
        ? `该文档已分析过：${url}`
        : `该文档已分析过（分析编号 ${existing.analysisId ?? existing.runId}）。`);
      return;
    }

    let meta = { title: '' };
    try {
      meta = await lark.getDocumentMeta({ token: docId });
    } catch (error) {
      logLine('warn', `m1 doc meta failed: ${error?.message ?? 'M1_DOC_META'}`);
    }
    const fileName = cleanTitle(meta?.title) || titleOf(content) || `飞书文档 ${docId.slice(-8)}`;
    if (!explicit && isArtOnlyTitle(fileName)) {
      await notify(message.message_id, artSkipNotice(fileName));
      return;
    }
    const file = { fileName, fileSize: bytes };
    const { run, cardMessageId } = await beginRun({ message, file, actor, kind });
    const runId = run.runId;

    try {
      store.update(runId, (record) => {
        record.source = {
          kind: 'link',
          key,
          docToken: docId,
          revisionId,
          host: link.host,
          fileName,
          title: fileName,
        };
      });
      const sourceDir = join(m1.paths.dir, runId, 'source');
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(join(sourceDir, 'raw.md'), content);

      let xml = '';
      try {
        const structure = await lark.fetchDocument({ doc: link.url, format: 'xml' });
        xml = String(structure?.content ?? '');
      } catch (error) {
        logLine('warn', `m1 doc structure failed: ${error?.message ?? 'M1_DOC_STRUCTURE'}`);
      }

      let composed;
      let enrichment = null;
      try {
        const enriched = await enrichLinkDocument({
          primary: content,
          xml,
          mainToken: link.token,
          limits: m1?.ingest ?? {},
          assetsDir: join(sourceDir, 'assets'),
          allowMediaDescribe: useModel,
        });
        composed = enriched.markdown;
        enrichment = enriched.stats;
      } catch (error) {
        logLine('warn', `m1 enrichment failed: ${error?.message ?? 'M1_ENRICH_FAILED'}`);
        composed = composeDocument({ primary: content, maxBytes });
      }
      const finalBytes = Buffer.byteLength(composed, 'utf8');
      const shown = { fileName, fileSize: finalBytes };
      store.update(runId, (record) => {
        record.file = shown;
        record.enrichment = enrichment;
      });
      writeFileSync(join(sourceDir, 'structure.xml'), xml);
      const sourcePath = join(sourceDir, 'document.md');
      writeFileSync(sourcePath, composed);

      if (!modelAllowed) {
        await executeExtract({ runId, cardMessageId, file: shown, bytes: finalBytes, sourcePath });
        return;
      }
      await executeAnalyze({ runId, cardMessageId, file: shown, bytes: finalBytes, sourcePath });
    } catch (error) {
      logLine('error', `m1 link analysis failed: ${error?.message ?? FALLBACK_ERROR[kind]}`);
      await failRun({ runId, kind, file, errorCode: FALLBACK_ERROR[kind], cardMessageId });
    }
  }

  async function handleMessage(message) {
    if (!enabled) return false;
    if (message?.sender?.sender_type === 'app') return false;
    const actor = message?.sender?.id ?? message?.sender?.open_id ?? '';
    if (typeof actor !== 'string' || actor === '') return false;

    if (await handlePromptReply(message, actor)) return true;

    const command = m1CommandOf(message, { keyword: config?.triggerKeyword });
    if (command !== null) {
      if (!allowed.has(actor)) {
        await notify(message.message_id, NOTICES.forbidden);
        return true;
      }
      const mode = command === 'analyze' && modelAllowed ? 'analyze' : 'extract';
      if (command === 'analyze' && !modelAllowed) {
        await notify(message.message_id, NOTICES.modelNotAllowed);
      }
      pending.set(actor, { expiresAt: clock() + PENDING_TTL_MS, mode });
      await notify(message.message_id, NOTICES.filePrompt);
      return true;
    }

    const links = extractDocLinks(extractPlainText(message), documentHosts);
    if (links.length > 0) {
      const window = activeWindow(actor);
      const addressed = hasTrigger(message, config?.triggerKeyword);
      const auto = window === undefined ? await isAutoSender(actor) : false;
      const authorized = allowed.has(actor) || reviewers.has(actor);
      if (window === undefined && !addressed && !auto) return false;
      if (!authorized && window === undefined && !auto) {
        await notify(message.message_id, NOTICES.forbidden);
        return true;
      }
      if (window !== undefined && !authorized) {
        pending.delete(actor);
        await notify(message.message_id, NOTICES.forbidden);
        return true;
      }
      if (links.length > 1) {
        await notify(message.message_id, NOTICES.multipleLinks);
        return true;
      }
      const mode = window !== undefined ? window.mode : 'analyze';
      const explicit = window !== undefined || isExplicitAnalysis(message, config?.triggerKeyword);
      const started = slot.tryStart('m1-link', () => analyzeLink({
        message, link: links[0], actor, mode, explicit,
      }));
      if (!started.accepted) {
        await notify(message.message_id, NOTICES.busy);
        return true;
      }
      if (window !== undefined) pending.delete(actor);
      track(() => started.done);
      return true;
    }

    const file = extractFileAttachment(message);
    if (file === null) return false;
    const entry = activeWindow(actor);
    const addressed = hasTrigger(message, config?.triggerKeyword);
    const passive = entry === undefined ? await isAutoSender(actor) : false;
    const authorized = allowed.has(actor) || reviewers.has(actor);
    if (entry === undefined && !passive) {
      if (!addressed) return false;
      if (!authorized) {
        await notify(message.message_id, NOTICES.forbidden);
        return true;
      }
    }
    if (entry !== undefined && !authorized) {
      pending.delete(actor);
      await notify(message.message_id, NOTICES.forbidden);
      return true;
    }

    const explicit = entry !== undefined || isExplicitAnalysis(message, config?.triggerKeyword);
    if (!explicit && isArtOnlyTitle(file.fileName)) {
      await notify(message.message_id, artSkipNotice(file.fileName));
      return true;
    }

    const mode = entry !== undefined ? entry.mode : (modelAllowed ? 'analyze' : 'extract');
    if (!allowedDocument(file.fileName)) {
      if (entry !== undefined) pending.set(actor, { expiresAt: clock() + PENDING_TTL_MS, mode: entry.mode });
      await notify(message.message_id, NOTICES.badType);
      return true;
    }
    if (file.fileSize > maxBytes) {
      if (entry !== undefined) pending.set(actor, { expiresAt: clock() + PENDING_TTL_MS, mode: entry.mode });
      await notify(message.message_id, NOTICES.tooLarge);
      return true;
    }

    const owner = mode === 'analyze' ? 'm1-analyze' : 'm1-extract';
    const work = mode === 'analyze'
      ? () => analyzeDocument({ message, file, actor })
      : () => extractDocument({ message, file, actor });
    const started = slot.tryStart(owner, work);
    if (!started.accepted) {
      await notify(message.message_id, NOTICES.busy);
      return true;
    }
    if (entry !== undefined) pending.delete(actor);
    track(() => started.done);
    return true;
  }

  return {
    handleMessage,
    // The intent card opens the same document window as `M1分析`: the next
    // link or file from this actor is analyzed without another command.
    openWindow(actorId) {
      if (!enabled || typeof actorId !== 'string' || actorId === '') return { ok: false };
      if (!allowed.has(actorId) && !reviewers.has(actorId)) {
        return { ok: false, reason: 'forbidden' };
      }
      const mode = modelAllowed ? 'analyze' : 'extract';
      pending.set(actorId, { expiresAt: clock() + PENDING_TTL_MS, mode });
      return { ok: true, mode };
    },
    enqueue(event) {
      if (!enabled) return false;
      const value = parseAction(event);
      if (value === null) return false;
      const run = store.get(value.runId);
      if (!run) return true;
      if (run.chatId !== value.chatId) return true;
      if (run.cardMessageId !== value.messageId) return true;

      if (value.revision !== run.revision) {
        track(() => repaint(run, value));
        return true;
      }
      if (NAV_ACTIONS.has(value.action)) {
        track(() => repaint(run, value));
        return true;
      }
      if (DECISION_ACTIONS.has(value.action)) {
        if (!reviewers.has(value.actorId)) {
          track(() => noticeFor(run, NOTICES.reviewerOnly));
          return true;
        }
        if (!REVIEWABLE.has(run.status)) {
          track(() => noticeFor(run, NOTICES.notReviewable));
          return true;
        }
        if (value.action === 'approve') {
          const started = slot.tryStart('m1-review', () => applyReview({
            runId: run.runId,
            caseId: value.caseId,
            decision: 'approved',
            comment: '通过',
            actor: value.actorId,
          }));
          if (!started.accepted) {
            track(() => noticeFor(run, NOTICES.busy));
            return true;
          }
          track(() => started.done);
          return true;
        }
        track(() => askDecisionComment(run, value));
        return true;
      }
      if (value.action === 'result') {
        if (!reviewers.has(value.actorId) && run.initiator !== value.actorId) {
          track(() => noticeFor(run, NOTICES.reviewerOnly));
          return true;
        }
        track(() => askResult(run, value));
        return true;
      }
      if (TAPD_ACTIONS.has(value.action)) {
        if (!reviewers.has(value.actorId) && run.initiator !== value.actorId) {
          track(() => noticeFor(run, NOTICES.reviewerOnly));
          return true;
        }
        if (m1?.tapd?.enabled !== true || tapdCases === null) {
          track(() => noticeFor(run, 'M1_TAPD_NOT_CONFIGURED'));
          return true;
        }
        if (!REVIEWABLE.has(run.status)) {
          track(() => noticeFor(run, NOTICES.notReviewable));
          return true;
        }
        if (value.action === 'tapd_cases') {
          track(() => showTapdConfirm(run));
          return true;
        }
        const tapdOwner = value.action === 'tapd_cases_commit' ? 'm1-tapd-cases' : 'm1-tapd-check';
        const tapdWork = value.action === 'tapd_cases_commit'
          ? () => runTapdCases(run)
          : () => checkTapdCases(run);
        const tapdStarted = slot.tryStart(tapdOwner, tapdWork);
        if (!tapdStarted.accepted) {
          track(() => noticeFor(run, NOTICES.busy));
          return true;
        }
        track(() => tapdStarted.done);
        return true;
      }
      if (MANAGEMENT.has(value.action)) {
        if (!reviewers.has(value.actorId) && run.initiator !== value.actorId) {
          track(() => noticeFor(run, NOTICES.reviewerOnly));
          return true;
        }
        if (!REVIEWABLE.has(run.status)) {
          track(() => noticeFor(run, NOTICES.notReviewable));
          return true;
        }
        const started = slot.tryStart(`m1-${value.action}`, () => runManager(value.action, run));
        if (!started.accepted) {
          track(() => noticeFor(run, NOTICES.busy));
          return true;
        }
        track(() => started.done);
        return true;
      }
      return false;
    },
    // A crash can leave a run in `extracting`/`analyzing` forever. The first pass after a
    // start marks it failed with a fixed code and refreshes its card; a second
    // pass sees the new status and does nothing.
    async flush() {
      if (!enabled) return;
      for (const run of store.list()) {
        if (run.status !== 'extracting' && run.status !== 'analyzing') continue;
        const kind = run.kind === 'analyze' || run.status === 'analyzing' ? 'analyze' : 'extract';
        try {
          store.update(run.runId, (record) => {
            record.status = FAILED_STATUS[kind];
            record.error = 'M1_INTERRUPTED';
          });
        } catch (error) {
          logLine('error', `m1 recovery failed: ${error?.message ?? 'M1_STORE'}`);
          continue;
        }
        const card = kind === 'analyze'
          ? buildAnalysisCard({
            status: 'analysis_failed',
            file: run.file ?? {},
            errorCode: 'M1_INTERRUPTED',
            runId: run.runId,
          })
          : buildExtractCard({
            status: 'extract_failed',
            file: run.file ?? {},
            errorCode: 'M1_INTERRUPTED',
            runId: run.runId,
          });
        await refreshCard(run.cardMessageId, card);
      }
      // A crash between writing `sending` and the TAPD reply leaves a case
      // forever "in flight". Park it as unknown so the read-only reconcile can
      // decide, exactly like a network timeout.
      for (const run of store.list()) {
        const sending = Object.entries(run.tapdCases ?? {})
          .filter(([, value]) => value?.status === 'sending')
          .map(([caseId]) => caseId);
        if (sending.length === 0) continue;
        let latest = run;
        try {
          for (const caseId of sending) {
            updateTapdState(run.runId, caseId, { status: 'unknown', error: 'M1_INTERRUPTED' });
          }
          latest = store.get(run.runId) ?? run;
        } catch (error) {
          logLine('error', `m1 tapd recovery failed: ${error?.message ?? 'M1_STORE'}`);
          continue;
        }
        const recoveredAnalysis = artifactSafe(run.runId, 'analysis');
        await refreshCard(latest.cardMessageId, buildTapdCasesCard({
          states: latest.tapdCases ?? {},
          titles: titlesOf(recoveredAnalysis),
          runId: latest.runId,
          revision: latest.revision,
        }));
      }
    },
    async whenIdle() {
      while (tasks.size > 0) {
        await Promise.allSettled([...tasks]);
      }
    },
  };
}