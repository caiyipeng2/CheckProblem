// Poll-loop state machine: turns group messages into confirmation prompts and
// runs at most one analysis job at a time. Every side effect (Feishu, git,
// codex, disk) is injected, so the whole loop runs offline in tests.
//
// Two invariants shape `tick`:
// - at most one tick runs at a time: an analysis can take minutes while the
//   poll interval keeps firing;
// - the cursor only moves forward, and only over messages that were actually
//   examined, so unrelated chatter is not re-read forever.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractPlainText, extractImageKeys, hasTrigger, classifyConfirmation, isUnseen, timeOf } from './trigger.js';
import { markSeen } from './state.js';
import { buildPrompt } from './analyze.js';
import {
  CONFIRM_PROMPT, TIMEOUT_NOTICE, CANCELLED_NOTICE, BUSY_NOTICE, WORK_BUSY_NOTICE, OFF_HOURS_NOTICE, clipForReply,
} from './reply.js';
import { createCardRequests } from './card-requests.js';
import { buildIntentCard, buildIntentHelpCard, buildIntentResolvedCard } from './intent-card.js';
import { classifyIntent, findRecentDocLink, isAnalysisFollowUp } from './intent.js';
import { clearImages, collectImages, imageDirFor, uniqueRefs } from './images.js';
import { createWorkSlot } from './work-slot.js';

// Enough for a busy chat plus the context window. The brief's
// max(20, contextMessages + 5) was replaced by a fixed page: context never
// exceeds a handful of lines and a wider page keeps the cursor honest.
const PAGE_SIZE = 50;

// One line per ten minutes proves the poll is alive without one line per tick.
const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
// One short retry for the visible running-card update; the bot card API can
// time out transiently right after a press.
const RUNNING_CARD_RETRY_MS = 1_000;

// One group line must not dominate the prompt.
const CONTEXT_LINE_CHARS = 200;

const INTERRUPTED_NOTICE = '上次分析中断，请重新发起';

function senderId(msg) {
  return msg?.sender?.id ?? msg?.sender?.open_id ?? '';
}

// Context lines use the display name already carried by the message when the
// adapter provided one; resolving names per line would cost an API call per
// message on every trigger.
function contextLine(msg) {
  const name = msg?.sender?.name;
  const who = typeof name === 'string' && name.trim() !== '' ? name : senderId(msg);
  return `${who}: ${extractPlainText(msg).trim().slice(0, CONTEXT_LINE_CHARS)}`;
}

export function createEngine({
  config, lark, syncRepo, runAnalysis, state, clock, log, saveState, retrieve, listBranches,
  tapd = null, slot = null, requirements = null, m1 = null, startGate = () => null,
}) {
  // One heavy-work slot for the whole process: 故障排查 and 需求拆分 share it, so
  // the entry point creates it once and hands the very same object to both.
  const workSlot = slot ?? createWorkSlot({ log });
  // A card press accepted before the crash-recovery pass of this process has run
  // would flip the job to `running` and be mistaken for an interrupted one. The
  // cards stay idle on `start` until the pass below opens the gate.
  let startReady = false;
  const cards = config.projects ? createCardRequests({
    config, state, lark, listBranches, clock, saveState, log, runJob, tapd,
    slot: workSlot, canStart: () => startReady, startGate,
  }) : null;

  // Event-driven groups keep their own job inside state.jobs. The primary poll
  // chat keeps state.job untouched until the full event-driven switch.
  if (!state.jobs || typeof state.jobs !== 'object') state.jobs = {};
  const eventChats = new Set(
    (Array.isArray(config.intake?.eventChats) ? config.intake.eventChats : [])
      .filter((id) => typeof id === 'string' && id !== ''),
  );
  const eventCoordinators = new Map();

  function stateForChat(chatId) {
    return new Proxy({}, {
      get(_target, prop) {
        if (prop === 'job') return state.jobs[chatId] ?? null;
        return state[prop];
      },
      set(_target, prop, value) {
        if (prop === 'job') {
          if (value === null || value === undefined) delete state.jobs[chatId];
          else state.jobs[chatId] = value;
          return true;
        }
        state[prop] = value;
        return true;
      },
    });
  }

  function coordinatorFor(chatId) {
    if (chatId === config.chatId) return cards;
    if (!cards) return null;
    if (!eventCoordinators.has(chatId)) {
      eventCoordinators.set(chatId, createCardRequests({
        config,
        state: stateForChat(chatId),
        lark,
        listBranches,
        clock,
        saveState: () => saveState(state),
        log,
        runJob,
        tapd,
        slot: workSlot,
        canStart: () => startReady,
        startGate,
        chatId,
      }));
    }
    return eventCoordinators.get(chatId);
  }

  function eventJobOf(chatId) {
    return state.jobs[chatId] ?? null;
  }

  function jobOf(chatId) {
    return chatId === config.chatId ? state.job : eventJobOf(chatId);
  }

  function markChatSeen(chatId, message) {
    state.chats = state.chats ?? {};
    state.chats[chatId] = {
      lastSeen: { createTimeMs: timeOf(message), messageId: String(message.message_id) },
    };
  }

  // Analyses started from the poll loop run in the background (one tick must not
  // block the group for minutes), so the engine keeps their promises for
  // whenIdle() — once mode and shutdown wait here.
  const runTasks = new Set();
  function trackRun(done) {
    const settled = Promise.resolve(done).then(() => true, (err) => {
      log?.error?.(`analysis job failed: ${err?.message ?? err}`);
      return false;
    });
    runTasks.add(settled);
    settled.then(() => runTasks.delete(settled));
    return settled;
  }
  const isServiceMessage = (message) => cards
    ? message?.sender?.sender_type === 'app'
    : senderId(message) === config.selfOpenId;

  // Screenshots are captured by reference only: the bytes stay on Feishu until
  // the operator starts the query, so a cancelled or expired card costs nothing.
  const imageRefsOf = (message) => (isServiceMessage(message) ? [] : extractImageKeys(message)
    .map((fileKey) => ({ messageId: message.message_id, fileKey })));

  function attachImages(job, message) {
    if (!job) return 0;
    const before = job.images?.length ?? 0;
    job.images = uniqueRefs([...(job.images ?? []), ...imageRefsOf(message)]);
    return job.images.length - before;
  }

  // A planning command belongs to 需求拆分 only. The coordinator consumes it when
  // it can act on it; when it cannot (no document, sender not allowed, feature
  // not configured) the message must still never open a 故障排查 card, so the
  // command prefix itself is checked before the group trigger rules run.
  const PLANNING_COMMAND = /^(拆分需求|修改拆分)/;
  // A command is often typed with a separator (`蔡龙：拆分需求`) or a politeness
  // word (`蔡龙 请拆分需求`). Those belong to the sentence, not to the command:
  // they are stripped before the prefix test, while a question such as
  // `请问拆分需求是什么` still fails the test after `请` is removed (`问…`).
  const LEADING_SEPARATORS = /^[\s:：,，、。.；;！!？?~～\-—…]+/u;
  const POLITE_PREFIX = /^(?:请|帮我|帮忙|麻烦)+/u;
  function planningCommand(message) {
    let text = extractPlainText(message).replace(/@_user_\d+/g, ' ').trim();
    const keyword = config.triggerKeyword;
    if (typeof keyword === 'string' && keyword !== '' && text.startsWith(keyword)) {
      text = text.slice(keyword.length).trim();
    }
    text = text.replace(LEADING_SEPARATORS, '');
    text = text.replace(POLITE_PREFIX, '');
    text = text.replace(LEADING_SEPARATORS, '');
    return PLANNING_COMMAND.test(text);
  }

  // Every unread message is offered to the requirement coordinator first: it is
  // the only owner of that workflow, and `true` means it consumed the message.
  async function requirementConsumed(message) {
    if (!requirements || typeof requirements.handleMessage !== 'function') return false;
    try {
      return (await requirements.handleMessage(message)) === true;
    } catch (err) {
      // A broken requirement step must not cost the bug flow its poll; the
      // planning-command guard below still keeps the command out of it.
      log?.error?.(`requirement message handling failed: ${err?.message ?? err}`);
      return false;
    }
  }
  // M1 is consulted second: its commands and file windows are disjoint from the
  // requirement flow, and `true` means the message belongs to M1.
  async function m1Consumed(message) {
    if (!m1 || typeof m1.handleMessage !== 'function') return false;
    try {
      return (await m1.handleMessage(message)) === true;
    } catch (err) {
      log?.error?.(`m1 message handling failed: ${err?.message ?? err}`);
      return false;
    }
  }
  let inFlight = false;
  let firstTick = true;
  let lastPollOkAt = 0;

  const faultKeywords = Array.isArray(config.fault?.keywords) ? config.fault.keywords : [];
  // Document routing only applies while an M1 runtime exists: with M1 off a
  // link-bearing bug report must still reach troubleshooting.
  const documentHosts = m1 && Array.isArray(config.m1?.documentHosts) ? config.m1.documentHosts : [];
  const intentRequests = new Map();
  const INTENT_TTL_MS = 10 * 60 * 1000;
  const INTENT_TEXT = '请说明要做什么：故障排查请带上报错或截图；需求分析请发在线文档链接。';
  const intentOf = (message) => classifyIntent(message, {
    keyword: config.triggerKeyword,
    documentHosts,
    faultKeywords,
  });

  async function startBugJob({ chatId = config.chatId, originMessageId, question, context, images }) {
    if (jobOf(chatId)) {
      await notice(originMessageId, WORK_BUSY_NOTICE);
      return false;
    }
    const coordinator = coordinatorFor(chatId);
    if (coordinator) {
      const job = await coordinator.create({
        chatId, triggerMessageId: originMessageId, question, context, images,
      });
      if (chatId === config.chatId) state.job = job;
      else state.jobs[chatId] = job;
    } else {
      const prompt = await lark.reply(originMessageId, CONFIRM_PROMPT);
      const job = {
        chatId,
        status: 'awaiting',
        triggerMessageId: originMessageId,
        question,
        context,
        images,
        promptMessageId: prompt?.messageId ?? '',
        expiresAt: clock() + config.confirmTimeoutSec * 1000,
        confirmer: null,
      };
      if (chatId === config.chatId) state.job = job;
      else state.jobs[chatId] = job;
    }
    saveState(state);
    return true;
  }

  async function askIntent(message, batch, chatId = message?.chat_id ?? config.chatId) {
    const index = batch.indexOf(message);
    const contextMessages = batch.slice(Math.max(0, index - config.contextMessages), index);
    const context = contextMessages.map(contextLine);
    const images = uniqueRefs([...contextMessages, message].flatMap(imageRefsOf));
    const question = extractPlainText(message).trim();

    if (!coordinatorFor(chatId)) {
      await lark.reply(message.message_id, INTENT_TEXT);
      return;
    }
    const card = buildIntentCard({
      originMessageId: message.message_id,
      chatId,
      question,
      allowRequirements: (Array.isArray(config.m1?.allowedSenders) && config.m1.allowedSenders.includes(senderId(message)))
        || (Array.isArray(config.m1?.reviewers) && config.m1.reviewers.includes(senderId(message))),
    });
    let sent;
    try {
      sent = await lark.sendCard(chatId, card);
    } catch (err) {
      log?.warn?.(`intent card failed: ${err?.message ?? err}`);
      await lark.reply(message.message_id, INTENT_TEXT);
      return;
    }
    const cardMessageId = sent?.messageId ?? '';
    if (cardMessageId !== '') {
      intentRequests.set(cardMessageId, {
        originMessageId: message.message_id,
        chatId,
        actorId: senderId(message),
        question,
        context,
        images,
        expiresAt: clock() + INTENT_TTL_MS,
      });
    }
  }

  function parseIntentAction(event) {
    if (event?.type !== 'card.action.trigger') return null;
    if (typeof event.chat_id !== 'string' || typeof event.message_id !== 'string') return null;
    if (typeof event.operator_id !== 'string') return null;
    let value = event.action_value;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.workflow !== 'intent') return null;
    if (value.action !== 'fault' && value.action !== 'requirements') return null;
    return { action: value.action, chatId: event.chat_id, messageId: event.message_id, actorId: event.operator_id };
  }

  async function handleIntentEvent(event) {
    const value = parseIntentAction(event);
    if (value === null) return;
    const request = intentRequests.get(value.messageId);
    if (!request) return;
    if (request.chatId !== value.chatId) return;

    const reviewers = Array.isArray(config.m1?.reviewers) ? config.m1.reviewers : [];
    if (value.actorId !== request.actorId && !reviewers.includes(value.actorId)) return;

    if (clock() > request.expiresAt) {
      intentRequests.delete(value.messageId);
      await lark.updateCard(value.messageId, buildIntentResolvedCard({ action: 'expired' })).catch(() => {});
      return;
    }
    intentRequests.delete(value.messageId);

    if (value.action === 'fault') {
      await lark.updateCard(value.messageId, buildIntentResolvedCard({ action: 'fault' })).catch(() => {});
      await startBugJob({
        chatId: request.chatId,
        originMessageId: request.originMessageId,
        question: request.question,
        context: request.context,
        images: request.images,
      });
      return;
    }

    const opened = m1?.openWindow?.(request.actorId);
    if (opened?.ok !== true) {
      const text = opened?.reason === 'forbidden'
        ? '你没有 M1 需求分析权限。'
        : 'M1 未启用，暂时无法进行需求分析。';
      await lark.reply(request.originMessageId, text).catch(() => {});
      return;
    }
    await lark.updateCard(value.messageId, buildIntentHelpCard({ originMessageId: request.originMessageId })).catch(() => {});
  }

  async function handleEventMessage(message, { batch } = {}) {
    const chatId = typeof message?.chat_id === 'string' ? message.chat_id : '';
    if (chatId === '' || chatId === config.chatId || !eventChats.has(chatId)) return false;
    if (!startReady) return false;
    if (message?.sender?.sender_type === 'app') return false;

    const seen = () => {
      markChatSeen(chatId, message);
      saveState(state);
    };
    const messages = Array.isArray(batch) && batch.length > 0
      ? batch
      : [...(Array.isArray(message.context) ? message.context : []), message];
    const intent = intentOf(message);

    if (await requirementConsumed(message)) {
      seen();
      return true;
    }
    if (await m1Consumed(message)) {
      seen();
      return true;
    }
    if (isServiceMessage(message)) return false;
    if (planningCommand(message)) {
      seen();
      return true;
    }

    // The link message can be lost (an edited copy, or a transient read error)
    // while the follow-up "帮我分析这份文档" still arrives. Reuse the nearest
    // same-sender link in the context instead of offering a fault card.
    if (intent.kind === 'ask' && isAnalysisFollowUp(extractPlainText(message))) {
      const followed = findRecentDocLink(messages, message, documentHosts);
      if (followed) {
        const merged = {
          ...message,
          content: JSON.stringify({
            text: `${extractPlainText(followed.message).trim()}\n${extractPlainText(message).trim()}`,
          }),
        };
        if (await m1Consumed(merged)) {
          log?.info?.(
            `M1 document follow-up ${message.message_id} used the link in ${followed.message.message_id}`,
          );
          seen();
          return true;
        }
      }
    }

    const current = eventJobOf(chatId);
    if (current?.status === 'awaiting') {
      let attached = 0;
      if (current.card) {
        attached = attachImages(current, message);
        if (attached > 0) {
          current.cardNeedsUpdate = true;
          saveState(state);
        }
      }
      if (!current.card) {
        const kind = classifyConfirmation(extractPlainText(message).trim());
        if (kind === 'cancel') {
          const coordinator = coordinatorFor(chatId);
          if (coordinator) await coordinator.finish(current, 'cancelled');
          await notice(current.triggerMessageId, CANCELLED_NOTICE);
          seen();
          return true;
        }
      }
      if (!attached && intent.kind === 'fault') await notice(message.message_id, BUSY_NOTICE);
      seen();
      return true;
    }
    if (current?.status === 'running') {
      await notice(message.message_id, WORK_BUSY_NOTICE);
      seen();
      return true;
    }

    if (intent.kind === 'none' || intent.kind === 'm1_document') {
      seen();
      return false;
    }
    if (intent.kind === 'ask') {
      await askIntent(message, messages, chatId);
      seen();
      return true;
    }

    const index = messages.indexOf(message);
    const contextMessages = index >= 0
      ? messages.slice(Math.max(0, index - config.contextMessages), index)
      : (Array.isArray(message.context) ? message.context : []);
    const context = contextMessages.map(contextLine);
    const images = uniqueRefs([...contextMessages, message].flatMap(imageRefsOf));
    const question = extractPlainText(message).trim();
    const started = await startBugJob({
      chatId,
      originMessageId: message.message_id,
      question,
      context,
      images,
    });
    seen();
    if (started) log?.info?.(`awaiting confirmation for ${message.message_id} in ${chatId}`);
    return true;
  }

  async function recoverEvents() {
    for (const [chatId, job] of Object.entries(state.jobs ?? {})) {
      if (!job || chatId === config.chatId) continue;
      const coordinator = coordinatorFor(chatId);
      if (!coordinator) continue;
      if (job.status === 'running') {
        log?.warn?.(`recovering interrupted analysis in ${chatId}`);
        await coordinator.finish(job, 'interrupted');
        await notice(job.triggerMessageId, '上次分析中断，请重新发起');
      } else if (job.status === 'awaiting' && clock() > job.expiresAt) {
        await coordinator.finish(job, 'expired');
        await notice(job.triggerMessageId, TIMEOUT_NOTICE);
      }
    }
  }

  async function maintainEvents() {
    const now = clock();
    for (const [chatId, job] of Object.entries(state.jobs ?? {})) {
      if (!job || chatId === config.chatId) continue;
      const coordinator = coordinatorFor(chatId);
      if (!coordinator) continue;
      if (job.status === 'awaiting' && now > job.expiresAt) {
        await coordinator.finish(job, 'expired');
        await notice(job.triggerMessageId, TIMEOUT_NOTICE);
        continue;
      }
      await coordinator.processPending?.();
    }
  }

  // Boundary of the running tick, and whether one skipped tick has already
  // been reported for this overlap.
  let tickStartedAt = 0;
  let overlapWarned = false;

  // The adapter never throws here, but a broken lookup must not cost us the
  // analysis: fall back to the raw open_id.
  async function confirmerFor(msg) {
    const openId = senderId(msg);
    try {
      if (typeof lark.getSenderName !== 'function') return openId;
      const name = await lark.getSenderName(openId);
      return name || openId;
    } catch (err) {
      log?.warn?.(`confirmer lookup failed for ${openId}: ${err?.message ?? err}`);
      return openId;
    }
  }

  // A notice is advisory: a recalled trigger or a flaky API must never change
  // control flow, so callers clear and save the job before asking for it.
  async function notice(messageId, text) {
    try {
      await lark.reply(messageId, text);
    } catch (err) {
      log?.error?.(`cannot deliver notice to ${messageId}: ${err?.message ?? err}`);
    }
  }

  async function runJob(msg, repo, job = state.job, cardApi = cards) {
    const triggerMessageId = job.triggerMessageId;
    // The start press is the last point where refusing costs nothing: the card
    // has not been flipped to 查询中, the repo is untouched and the slot is
    // released as soon as this returns. Off-hours queries must say so instead
    // of starting a run the Qoder worker will not pick up.
    const blocked = startGate?.();
    if (blocked) {
      const noticeText = blocked.notice ?? OFF_HOURS_NOTICE;
      log?.info?.(`analysis blocked for ${triggerMessageId}: ${blocked.reason ?? 'off-hours'}`);
      await notice(triggerMessageId, noticeText);
      await cardApi?.finish(job, 'offhours', noticeText);
      return;
    }
    const imagesDir = imageDirFor(config.paths.imagesDir, triggerMessageId);
    job.status = 'running';
    saveState(state);

    try {
      // Both cost a subprocess call, so they overlap. The card still has to be
      // visibly 查询中 before the query starts — a press that cannot be shown
      // must not launch a hidden one — but the confirmer name is only needed
      // for the reply at the end.
      let runningCardError = null;
      const runningCard = job.card
        ? (async () => {
            // The bot card API occasionally times out at the exact moment a
            // query starts. One short retry keeps the visible 查询中 state
            // instead of aborting the whole query behind an invisible press.
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                await cardApi.update(job);
                runningCardError = null;
                return;
              } catch (err) {
                runningCardError = err;
                if (attempt === 0) {
                  log?.warn?.(`running card update failed, retrying: ${err?.message ?? err}`);
                  await new Promise((resolve) => setTimeout(resolve, RUNNING_CARD_RETRY_MS));
                }
              }
            }
          })()
        : null;
      const confirmer = await confirmerFor(msg);
      if (runningCard) await runningCard;
      if (runningCardError) throw runningCardError;
      log?.info?.('card shows 查询中');
      job.confirmer = confirmer;
      saveState(state);
      log?.info?.(`confirmed by ${confirmer}, question=${job.question}`);

      const { provenance } = await syncRepo(repo);
      job.provenance = provenance;
      // The clone moved, so the search runs after the sync. A failed search only
      // costs precision: the model still gets the question.
      let evidence = '';
      if (typeof retrieve === 'function') {
        try {
          const found = await retrieve(job.question, repo);
          evidence = found?.digest ?? '';
          log?.info?.(`search: ${found?.terms?.length ?? 0} terms, ${found?.files?.length ?? 0} files${found?.note ? ` (${found.note})` : ''}`);
        } catch (err) {
          log?.warn?.(`search failed: ${err?.message ?? err}`);
        }
      }

      const images = await collectImages({
        refs: job.images,
        dir: imagesDir,
        download: lark.downloadImage,
        log,
      });
      if (job.images?.length) log?.info?.(`screenshots: ${images.length}/${job.images.length} attached`);

      const analysisProvenance = repo ? `${repo.name} · ${provenance}` : provenance;
      const prompt = buildPrompt({
        question: job.question,
        context: job.context,
        evidence,
        provenance: analysisProvenance,
        imageCount: images.length,
      });
      const analysisResult = await runAnalysis(prompt, repo, { images, history: state.engineStats });
      // The finished report is rendered from this text, so it has to be the
      // model's own answer, not the reply clipped to `maxReplyChars`.
      const { text } = analysisResult;
      if (analysisResult.history) state.engineStats = analysisResult.history;
      job.analysis = text;
      saveState(state);
      const { text: body, truncated, full } = clipForReply({
        analysis: text,
        provenance: analysisProvenance,
        confirmer,
        maxChars: config.maxReplyChars,
      });

      // The group answer is the product; the log file is an extra. In card mode
      // the answer and the TAPD button travel in one fresh completion card; the
      // old confirmation card is closed in place. Reply first either way, and
      // never let a failed archive turn a delivered answer into an error reply.
      if (job.card && typeof cardApi?.finishWithResult === 'function') {
        await cardApi.finishWithResult(job, {
          resultText: body,
          analysis: text,
          provenance: analysisProvenance,
          confirmer,
        });
      } else {
        await lark.reply(triggerMessageId, body);
        await cardApi?.finish(job, 'completed');
      }
      if (truncated) {
        try {
          mkdirSync(config.paths.jobsDir, { recursive: true });
          writeFileSync(join(config.paths.jobsDir, `${triggerMessageId}.md`), full);
        } catch (err) {
          log?.error?.(`cannot archive full analysis: ${err?.message ?? err}`);
        }
      }
      log?.info?.(`analysis for ${triggerMessageId} delivered at ${provenance}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log?.error?.(`analysis failed for ${triggerMessageId}: ${message}`);
      await cardApi?.finish(job, 'failed');
      // A failed query leaves no trace in the group: withdraw the failed card
      // and the error notice right after they are written.
      if (job.card && typeof job.promptMessageId === 'string' && job.promptMessageId !== ''
          && typeof lark.recall === 'function') {
        try {
          await lark.recall(job.promptMessageId);
        } catch (recallError) {
          log?.warn?.(`could not recall failed card: ${recallError?.message ?? recallError}`);
        }
      }
      const notice = await lark.reply(triggerMessageId, `分析失败：${message.slice(0, 200)}`);
      // The error text would otherwise stay in the group; withdraw it too.
      if (notice?.messageId && typeof lark.recall === 'function') {
        try {
          await lark.recall(notice.messageId);
        } catch (recallError) {
          log?.warn?.(`could not recall failure notice: ${recallError?.message ?? recallError}`);
        }
      }
    } finally {
      clearImages(imagesDir);
      // Only this job may clear the slot in the state file: a finished analysis
      // must never wipe a job that was created after it (the background run no
      // longer holds the poll loop, so that interleaving is now reachable).
      if (job.chatId === undefined || job.chatId === config.chatId) {
        if (state.job === job) {
          state.job = null;
          saveState(state);
        }
      } else if (state.jobs?.[job.chatId] === job) {
        delete state.jobs[job.chatId];
        saveState(state);
      }
    }
  }

  // The legacy (text-confirm) flow takes the very same slot as the card flow:
  // the reservation comes first, and only an accepted one lets the job leave
  // `awaiting`. A refusal keeps the confirmation pending and says why.
  function startLegacyJob(message) {
    const job = state.job;
    const owner = `bug:${job?.requestId ?? job?.triggerMessageId ?? 'legacy'}`;
    const reservation = workSlot.tryStart(owner, () => runJob(message));
    if (!reservation?.accepted) return false;
    job.status = 'running';
    saveState(state);
    trackRun(reservation.done);
    return true;
  }

  async function tick() {
    if (inFlight) {
      // A stalled child would otherwise stall the service silently: the timer
      // keeps firing, every tick returns instantly and nothing is written.
      // One line per overlap makes that visible without flooding the log, and
      // a legitimately running analysis is not a stall at all.
      if (!overlapWarned && state.job?.status !== 'running') {
        overlapWarned = true;
        log?.warn?.(`poll still running after ${Math.max(0, clock() - tickStartedAt)}ms, skipping this tick`);
      }
      return;
    }
    inFlight = true;
    tickStartedAt = clock();

    try {
      const now = clock();

      // A `running` job can only survive in the state file if the process died
      // mid-analysis: the result is unrecoverable, so say so once and move on.
      if (firstTick) {
        if (state.job?.status === 'running') {
          const job = state.job;
          const { triggerMessageId } = job;
          log?.warn?.(`recovering interrupted analysis of ${triggerMessageId}`);
          if (job.card && cards) await cards.finish(job, 'interrupted');
          else {
            state.job = null;
            saveState(state);
          }
          await notice(triggerMessageId, INTERRUPTED_NOTICE);
        }
        // The requirement ledger recovers once, before any card event or poll may
        // start new work for it. `flush` is idempotent and never waits for a
        // heavy operation, so it is safe to run on the first tick even when the
        // entry point already ran it before opening the event stream.
        if (requirements) {
          try {
            await requirements.flush?.();
          } catch (err) {
            log?.error?.(`requirement flush failed: ${err?.message ?? err}`);
          }
        }
        if (m1) {
          try {
            await m1.flush?.();
          } catch (err) {
            log?.error?.(`m1 flush failed: ${err?.message ?? err}`);
          }
        }
        firstTick = false;
        // Only now may a card press start an analysis: the crash-recovery check
        // above has already run, so a live `running` job is never misread.
        startReady = true;
      }

      if (state.job?.status === 'awaiting' && now > state.job.expiresAt) {
        const job = state.job;
        const { triggerMessageId } = job;
        log?.info?.(`confirmation for ${triggerMessageId} timed out`);
        if (job.card && cards) await cards.finish(job, 'expired');
        else {
          state.job = null;
          saveState(state);
        }
        await notice(triggerMessageId, TIMEOUT_NOTICE);
      }

      await cards?.processPending();
      const messages = await lark.listMessages(config.chatId, { pageSize: PAGE_SIZE });
      const batch = Array.isArray(messages) ? messages : [];
      if (now - lastPollOkAt >= HEARTBEAT_INTERVAL_MS) {
        lastPollOkAt = now;
        log?.info?.(`poll ok cursor=${state.lastSeen.createTimeMs} job=${state.job?.status ?? 'none'}`);
      }
      const unseen = batch.filter((m) => isUnseen(state.lastSeen, m));

      if (state.job?.status === 'awaiting') {
        let busyNotified = false;
        for (const message of unseen) {
          // The requirement workflow is offered every message before the bug
          // flow looks at it; a consumed message is simply seen.
          if (await requirementConsumed(message)) {
            markSeen(state, message);
            saveState(state);
            continue;
          }
          // An explicit 故障排查 always belongs to the bug flow, even when the
          // same message carries a document link.
          const intent = intentOf(message);
          const explicitFault = intent.kind === 'fault' && intent.reason === 'explicit';
          if (!explicitFault && await m1Consumed(message)) {
            markSeen(state, message);
            saveState(state);
            continue;
          }
          // A screenshot that answers the pending question is still useful after
          // the trigger, so it joins the job until the operator starts it.
          if (attachImages(state.job, message) > 0) {
            if (state.job.card) state.job.cardNeedsUpdate = true;
            saveState(state);
          }
          const kind = state.job.card ? null : classifyConfirmation(extractPlainText(message).trim());
          if (kind === 'confirm') {
            log?.info?.(`confirmation from ${senderId(message)} for ${state.job.triggerMessageId}`);
            // The analysis runs behind the work slot, not inside the tick: a
            // long query would otherwise freeze the poll and every review.
            const started = startLegacyJob(message);
            markSeen(state, message);
            saveState(state);
            if (!started) await notice(state.job?.triggerMessageId ?? message.message_id, WORK_BUSY_NOTICE);
            return;
          }
          if (kind === 'cancel') {
            const { triggerMessageId } = state.job;
            log?.info?.(`cancel from ${senderId(message)} for ${triggerMessageId}`);
            state.job = null;
            markSeen(state, message);
            saveState(state);
            await notice(triggerMessageId, CANCELLED_NOTICE);
            return;
          }
          // A second question must not vanish silently while one is pending, but
          // one notice per tick is enough; ordinary chatter stays ignored.
          if (
            !busyNotified &&
            !isServiceMessage(message) &&
            intentOf(message).kind === 'fault'
          ) {
            busyNotified = true;
            await notice(message.message_id, BUSY_NOTICE);
          }
          // Keep scanning so a 确认 later in the same batch is still honoured.
        }

        // Never start a second job while one is awaiting, but still advance the
        // cursor over the chatter we just read.
        if (unseen.length) {
          markSeen(state, unseen.at(-1));
          saveState(state);
        }
        return;
      }

      // A background analysis owns the group's single job: a new question must
      // be told to wait instead of silently replacing the running job (whose
      // `finally` would then wipe the replacement).
      const running = state.job?.status === 'running';
      let runningNotified = false;
      for (const message of unseen) {
        if (await requirementConsumed(message)) {
          markSeen(state, message);
          saveState(state);
          continue;
        }
        // An explicit 故障排查 outranks a document link carried by the same
        // message; M1 must not consume it.
        const intent = intentOf(message);
        const explicitFault = intent.kind === 'fault' && intent.reason === 'explicit';
        if (!explicitFault && await m1Consumed(message)) {
          markSeen(state, message);
          saveState(state);
          continue;
        }
        if (isServiceMessage(message)) continue;
        if (planningCommand(message)) {
          // 拆分需求/修改拆分 never belongs to the bug-query flow, even when the
          // coordinator could not act on it (no document, sender not allowed).
          log?.info?.(`planning command left to the requirement flow: ${message.message_id}`);
          markSeen(state, message);
          saveState(state);
          continue;
        }

        if (intent.kind === 'none' || intent.kind === 'm1_document') {
          // Document messages belong to M1. When M1 ignored one (unauthorized,
          // foreign host, not whitelisted) it must never fall into troubleshooting.
          continue;
        }
        if (intent.kind === 'ask') {
          await askIntent(message, batch);
          markSeen(state, message);
          saveState(state);
          return;
        }
        if (running) {
          if (!runningNotified) {
            runningNotified = true;
            await notice(message.message_id, WORK_BUSY_NOTICE);
          }
          markSeen(state, message);
          saveState(state);
          continue;
        }

        const index = batch.indexOf(message);
        const contextMessages = batch.slice(Math.max(0, index - config.contextMessages), index);
        const context = contextMessages.map(contextLine);
        const images = uniqueRefs([...contextMessages, message].flatMap(imageRefsOf));
        const question = extractPlainText(message).trim();
        const started = await startBugJob({
          originMessageId: message.message_id,
          question,
          context,
          images,
        });
        markSeen(state, message);
        saveState(state);
        if (started) log?.info?.(`awaiting confirmation for ${message.message_id}`);
        return;
      }

      if (unseen.length) {
        markSeen(state, unseen.at(-1));
        saveState(state);
      }
    } finally {
      inFlight = false;
      overlapWarned = false;
    }
  }

  // Settles when no heavy operation, requirement step or card-queue drain is
  // pending. The entry point uses it for once mode and the bounded shutdown.
  async function whenIdle() {
    let guard = 0;
    while (guard < 1000) {
      guard += 1;
      await Promise.allSettled([...runTasks]);
      await requirements?.whenIdle?.();
      await m1?.whenIdle?.();
      await cards?.whenIdle?.();
      for (const coordinator of eventCoordinators.values()) {
        await coordinator.whenIdle?.();
      }
      if (runTasks.size === 0 && !workSlot.isBusy()) return;
      await workSlot.whenIdle();
    }
    throw new Error('engine work did not settle');
  }

  // Legacy cards carry no workflow key, so only an explicit namespace routes a
  // press to the requirement flow. A namespace this build does not know is
  // refused outright: trying the old cards afterwards could execute a press
  // the new flow already rejected.
  function workflowOf(event) {
    let value = event?.action_value;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return typeof value.workflow === 'string' ? value.workflow : null;
  }

  return {
    tick,
    whenIdle,
    enqueueCardAction: (event) => {
      const workflow = workflowOf(event);
      if (workflow !== null) {
        if (workflow === 'requirements') {
          return requirements ? requirements.enqueue(event) === true : false;
        }
        if (workflow === 'm1') {
          return m1 ? m1.enqueue(event) === true : false;
        }
        if (workflow === 'intent') {
          trackRun(handleIntentEvent(event));
          return true;
        }
        return false;
      }
      if (event?.chat_id === config.chatId) return cards?.enqueue(event) ?? false;
      if (typeof event?.chat_id === 'string' && event.chat_id !== '') {
        const coordinator = coordinatorFor(event.chat_id);
        if (coordinator) return coordinator.enqueue(event) === true;
      }
      return false;
    },
    handleEventMessage,
    recoverEvents,
    maintainEvents,
  };
}
