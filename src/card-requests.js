import { randomUUID } from 'node:crypto';
import { buildBranchOptions, buildQueryCard, buildResultCard } from './cards.js';
import { matchProject } from './projects.js';
import { buildBugPayload } from './tapd.js';
import { clearImages, collectImages, imageDirFor } from './images.js';
import { WORK_BUSY_NOTICE } from './reply.js';
import { createWorkSlot } from './work-slot.js';

const REPORT_LIMIT = 20;
// A start can race the branch/project card refresh; allow it for a short
// window, still using the selection the coordinator has already applied.
const SELECTION_GRACE_MS = 10_000;
// TAPD's image upload accepts these only; src/images.js also keeps webp because
// the model gateways take it, so the ticket path filters again.
const TAPD_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp']);

export function createCardRequests({
  config, state, lark, listBranches, clock, saveState, log, runJob, tapd = null,
  slot = null, canStart = () => true, chatId = null,
}) {
  const boundChatId = chatId ?? config.chatId;
  // The one slot shared with 需求拆分: a card start reserves it before the job
  // leaves `awaiting`, so two heavy operations can never overlap.
  const workSlot = slot ?? createWorkSlot({ log });
  const queue = [];
  let draining = null;
  let selectionChanged = null;
  // Queries started behind the slot are tracked, not awaited: the drain must
  // stay short so the poll and the review cards keep working during a query.
  const starts = new Set();
  // A press is worth acting on the moment it arrives, so an accepted event
  // drains the queue from the event callback instead of waiting for the poll.
  const schedule = (action) => queueMicrotask(() => {
    // The receive time of this line, against the 查询中 line, is the whole
    // operator-visible latency: transport, queue and the card write.
    log?.info?.(`card action ${action} received`);
    processPending().catch((err) => log?.error?.(`card action failed: ${err?.message ?? err}`));
  });
  const entryFor = (projectId) => (tapd ? config.tapd?.workspaces?.[projectId] ?? null : null);
  const card = (job) => buildQueryCard({ job, projects: config.projects, tapd: entryFor(job.projectId) });
  // A completed report (carrying resultText) is rendered as the result card on
  // every later update too; otherwise a TAPD press would patch the answer away.
  const cardFor = (job) => (typeof job?.resultText === 'string'
    ? buildResultCard({ job, projects: config.projects, tapd: entryFor(job.projectId) })
    : card(job));
  const update = (job) => lark.updateCard(job.promptMessageId, cardFor(job));

  async function publish(job) {
    job.cardNeedsUpdate = true;
    saveState(state);
    await update(job);
    delete job.cardNeedsUpdate;
    saveState(state);
  }

  async function retryTerminalUpdates() {
    for (const pending of [...(state.cardUpdates ?? [])]) {
      try {
        await lark.updateCard(pending.messageId, pending.card);
        state.cardUpdates = state.cardUpdates.filter((item) => item !== pending);
        saveState(state);
      } catch {
        log?.error?.('terminal card update failed; retained for retry');
      }
    }
  }

  function rememberReport(closed) {
    const previous = (Array.isArray(state.reports) ? state.reports : [])
      .filter((item) => item.requestId !== closed.requestId);
    const snapshot = { ...closed, finishedAt: clock() };
    state.reports = [...previous, snapshot].slice(-REPORT_LIMIT);
    return snapshot;
  }

  async function finish(job, status, note = '') {
    if (!job.card) return;
    let closed = { ...job, status, note, branches: job.branch ? [job.branch] : [], branchPage: 0 };
    // A completed job becomes the stored report object itself, so the card we
    // are about to PATCH and the report a later press finds are the same thing.
    if (status === 'completed') closed = rememberReport(closed);
    const pending = { messageId: closed.promptMessageId, card: card(closed) };
    state.cardUpdates = (state.cardUpdates ?? []).filter((item) => item.messageId !== pending.messageId);
    state.cardUpdates.push(pending);
    if (state.job?.requestId === job.requestId) state.job = null;
    saveState(state);
    await retryTerminalUpdates();
  }

  // Completion sends a fresh card under the result instead of patching the old
  // confirmation card: a long analysis leaves that card far above, and the
  // operator expects the answer and the TAPD button in one place.
  async function finishWithResult(job, { resultText, analysis, provenance, confirmer } = {}) {
    if (!job.card) {
      await lark.reply(job.triggerMessageId, resultText);
      return undefined;
    }
    const completed = {
      ...job,
      status: 'completed',
      note: '',
      branches: job.branch ? [job.branch] : [],
      branchPage: 0,
      analysis: analysis ?? job.analysis,
      resultText,
      provenance: provenance ?? job.provenance,
      confirmer: confirmer ?? job.confirmer,
    };
    let sent;
    try {
      sent = await lark.replyCard(completed.triggerMessageId, buildResultCard({
        job: completed, projects: config.projects, tapd: entryFor(completed.projectId),
      }));
    } catch (err) {
      log?.warn?.(`result card failed: ${err?.message ?? err}`);
    }
    const resultCardId = typeof sent?.messageId === 'string' ? sent.messageId : '';
    if (resultCardId === '') {
      // Never lose the answer because the card could not be sent.
      await lark.reply(completed.triggerMessageId, resultText);
      await finish(job, 'completed');
      return undefined;
    }

    completed.promptMessageId = resultCardId;
    const report = rememberReport(completed);
    // Close the old confirmation card: no second TAPD button, and it points at
    // the result card below.
    const closed = {
      ...job,
      status: 'completed',
      superseded: true,
      note: '',
      branches: job.branch ? [job.branch] : [],
      branchPage: 0,
    };
    const pending = { messageId: job.promptMessageId, card: card(closed) };
    state.cardUpdates = (state.cardUpdates ?? []).filter((item) => item.messageId !== pending.messageId);
    state.cardUpdates.push(pending);
    if (state.job?.requestId === job.requestId) state.job = null;
    saveState(state);
    await retryTerminalUpdates();
    return report;
  }

  function trackStart(done) {
    const settled = Promise.resolve(done).then(() => true, (err) => {
      log?.error?.(`card query failed: ${err?.message ?? err}`);
      return false;
    });
    starts.add(settled);
    settled.then(() => starts.delete(settled));
    return settled;
  }

  // A refusal is advisory: a recalled message or a flaky API must not change the
  // job, which stays awaiting for the next press.
  async function busyNotice(job) {
    try {
      await lark.reply(job.triggerMessageId, WORK_BUSY_NOTICE);
    } catch (err) {
      log?.error?.(`cannot deliver busy notice to ${job.triggerMessageId}: ${err?.message ?? err}`);
    }
  }

  async function loadBranches(job) {
    job.branchPage = 0;
    job.branch = '';
    job.branches = [];
    job.note = '';
    const project = config.projects.find((p) => p.id === job.projectId);
    try {
      const branches = await listBranches(project);
      if (!Array.isArray(branches) || branches.length === 0) throw new Error('没有可选分支');
      job.branches = branches;
      job.branch = branches.includes(project.branch) ? project.branch : branches[0];
    } catch (err) {
      job.note = '远端分支获取失败，请重新选择项目重试，或取消。';
      log?.warn?.(`branch listing failed for ${project.id}: ${err.message}`);
    }
  }

  async function create({ chatId = boundChatId, triggerMessageId, question, context, images = [] }) {
    const job = {
      card: true, chatId, requestId: randomUUID(), revision: 0, status: 'awaiting',
      triggerMessageId, question, context, images, confirmer: null, timeoutSec: config.confirmTimeoutSec,
      projectId: matchProject(config.projects, question) ?? config.defaultProjectId ?? config.projects[0].id,
      branch: '', branches: [], note: '',
    };
    await loadBranches(job);
    const prompt = await lark.replyCard(triggerMessageId, card(job));
    if (!prompt?.messageId) throw new Error('飞书未返回卡片消息 ID');
    job.promptMessageId = prompt.messageId;
    job.expiresAt = clock() + config.confirmTimeoutSec * 1000;
    return job;
  }

  // Everything that must hold for any card action, regardless of which job it
  // belongs to: same chat, a plausible operator, and a parseable action value.
  function readEvent(event) {
    if (event?.type !== 'card.action.trigger') return null;
    if (event.chat_id !== boundChatId) return null;
    if (typeof event.operator_id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(event.operator_id)) return null;
    if (typeof event.event_id !== 'string' || !event.event_id || event.event_id.length > 200) return null;
    if (typeof event.action_value !== 'string' || event.action_value.length > 1000) return null;
    if (event.option !== undefined && (typeof event.option !== 'string' || event.option.length > 500)) return null;
    try {
      const action = JSON.parse(event.action_value);
      if (!action || typeof action.requestId !== 'string' || !Number.isSafeInteger(action.revision)) return null;
      return { action, event };
    } catch {
      return null;
    }
  }

  function enqueue(event) {
    const read = readEvent(event);
      if (!read) return false;
    const { action, event: cardEvent } = read;
    if (queue.length >= 100) throw new Error('卡片事件队列已满，停止接收以避免丢失操作');

    if (action.action === 'tapd') {
      if (!tapd || cardEvent.action_tag !== 'button') return false;
      const report = (state.reports ?? []).find((item) => item.requestId === action.requestId);
      if (!report || report.status !== 'completed') return false;
      if (cardEvent.chat_id !== (report.chatId ?? boundChatId)) return false;
      if (cardEvent.message_id !== report.promptMessageId) return false;
      // The revision is the idempotency key: the card we are looking at is the
      // one that rendered this number, and a press consumes it.
      if (action.revision !== report.revision) return false;
      // A `submitting` report is deliberately let through: submitTapd refuses
      // it by status, so the queued press cannot file a second ticket. Only a
      // finished report is refused here, because its card no longer has a button.
      if (report.tapd?.status === 'done' || report.ignored) return false;
      queue.push({ action: 'tapd', requestId: action.requestId, revision: action.revision, operatorId: cardEvent.operator_id });
      schedule(action.action);
      return true;
    }

    if (action.action === 'ignore') {
      if (cardEvent.action_tag !== 'button') return false;
      const report = (state.reports ?? []).find((item) => item.requestId === action.requestId);
      if (!report || report.status !== 'completed') return false;
      if (cardEvent.chat_id !== (report.chatId ?? boundChatId)) return false;
      if (cardEvent.message_id !== report.promptMessageId) return false;
      if (action.revision !== report.revision) return false;
      if (report.ignored || report.tapd?.status === 'done' || report.tapd?.status === 'submitting') return false;
      queue.push({ action: 'ignore', requestId: action.requestId, revision: action.revision, operatorId: cardEvent.operator_id });
      schedule(action.action);
      return true;
    }

    const job = state.job;
    if (!job?.card || job.status !== 'awaiting') return false;
    if (cardEvent.chat_id !== (job.chatId ?? boundChatId)) return false;
    if (cardEvent.message_id !== job.promptMessageId) return false;
    const expectedTag = ['project', 'branch'].includes(action.action) ? 'select_static' : 'button';
    if (!['project', 'branch', 'start', 'cancel'].includes(action.action) || cardEvent.action_tag !== expectedTag) return false;
    if (action.requestId !== job.requestId) return false;
    queue.push({ action: action.action, requestId: action.requestId, revision: action.revision,
      projectId: action.projectId, branch: action.branch,
      option: cardEvent.option, operatorId: cardEvent.operator_id });
    schedule(action.action);
    return true;
  }

  async function cancelPending() {
    const current = state.job;
    // Cancelling an older visible revision remains safe when its replacement cannot be published.
    if (current?.card && current.status === 'awaiting' && queue.some((event) =>
      event.action === 'cancel' && event.requestId === current.requestId
      && event.revision >= 0 && event.revision <= current.revision)) {
      queue.length = 0;
      await finish(current, 'cancelled');
      return true;
    }
    return false;
  }

  async function publishCard(report) {
    const pending = { messageId: report.promptMessageId, card: cardFor(report) };
    state.cardUpdates = (state.cardUpdates ?? []).filter((item) => item.messageId !== pending.messageId);
    state.cardUpdates.push(pending);
    saveState(state);
    await retryTerminalUpdates();
  }

  // The downloaded screenshots are gone by the time the operator presses submit
  // (the analysis clears them), so they are fetched again from the message that
  // carried them and uploaded to TAPD, which only shows images from its own
  // storage. Every failure here is soft: a ticket with a note beats no ticket.
  async function uploadScreenshots(report, entry) {
    const refs = Array.isArray(report.images) ? report.images : [];
    if (refs.length === 0) return [];
    if (typeof tapd?.uploadImage !== 'function' || typeof lark?.downloadImage !== 'function') return [];

    const dir = imageDirFor(config.paths.imagesDir, `${report.requestId}-tapd`);
    try {
      const files = await collectImages({ refs, dir, download: lark.downloadImage, log });
      const html = [];
      for (const file of files) {
        if (!TAPD_IMAGE_MIMES.has(file.mime)) {
          log?.warn?.(`tapd: 截图格式 ${file.mime} 不受支持，已跳过`);
          continue;
        }
        try {
          const uploaded = await tapd.uploadImage({
            workspaceId: entry.workspaceId,
            file: file.path,
            mime: file.mime,
            tokenFile: entry.tokenFile,
          });
          if (uploaded?.htmlCode) html.push(uploaded.htmlCode);
        } catch (err) {
          log?.warn?.(`tapd: 截图上传失败：${err?.message ?? err}`);
        }
      }
      return html;
    } finally {
      clearImages(dir);
    }
  }

  async function ignoreReport(event) {
    const report = (state.reports ?? []).find((item) => item.requestId === event.requestId);
    if (!report) return;
    if (report.revision !== event.revision || report.ignored || report.tapd?.status === 'done' || report.tapd?.status === 'submitting') return;
    // Consume the revision before anything else: a stale TAPD press on the same
    // card can no longer file a ticket after the report is dismissed.
    report.revision += 1;
    report.ignored = { at: clock(), by: event.operatorId };
    log?.info?.(`report marked not-bug for ${report.triggerMessageId}`);
    saveState(state);
    await publishCard(report);
  }

  async function submitTapd(event) {
    const report = (state.reports ?? []).find((item) => item.requestId === event.requestId);
    if (!report) return;
    const entry = entryFor(report.projectId);
    if (!entry) return;
    if (report.revision !== event.revision || report.ignored || report.tapd?.status === 'done' || report.tapd?.status === 'submitting') return;

    // Book the press before the network call: a second click on the old card
    // revision is now rejected, and a crash mid-request leaves `submitting`
    // rather than a silent second ticket.
    report.revision += 1;
    report.tapd = { status: 'submitting' };
    saveState(state);
    // Persist the disabled card through the same retry queue before the write:
    // if the process dies during the request, the card can still say the state
    // is unknown after the restart instead of silently offering the button.
    await publishCard(report);
    try {
      const imageHtml = await uploadScreenshots(report, entry);
      const { bugId, url } = await tapd.createBug(
        buildBugPayload({ report, entry, projects: config.projects, imageHtml }),
        { tokenFile: entry.tokenFile },
      );
      report.tapd = { status: 'done', bugId, url, at: clock() };
      log?.info?.(`tapd: ${report.triggerMessageId} -> bug ${bugId}`);
    } catch (err) {
      // Only the client's own pre-request failures carry `unsent`; anything
      // thrown during the request may have reached TAPD and keeps the honest
      // "outcome unknown" wording.
      report.tapd = {
        status: 'failed',
        unsent: err?.unsent === true,
        error: String(err?.message ?? err).slice(0, 200),
      };
      log?.warn?.(`tapd submit failed for ${report.triggerMessageId}: ${report.tapd.error}`);
    }
    saveState(state);
    await publishCard(report);
  }

  async function processPending() {
    // One consumer at a time: a press starts the drain from the event callback,
    // and the poll tick joins the same run instead of racing it.
    if (draining) return draining;
    draining = drain().finally(() => { draining = null; });
    return draining;
  }

  async function drain() {
    if (await cancelPending()) return;
    await retryTerminalUpdates();
    if (state.job?.cardNeedsUpdate) await publish(state.job);
    while (queue.length) {
      if (await cancelPending()) return;
      const event = queue.shift();
      if (event.action === 'tapd') {
        await submitTapd(event);
        continue;
      }
      if (event.action === 'ignore') {
        await ignoreReport(event);
        continue;
      }
      const job = state.job;
      if (!job?.card || job.status !== 'awaiting' || job.requestId !== event.requestId) continue;
      if (clock() > job.expiresAt) continue;
      if (job.revision !== event.revision) {
        // The card on screen may not have refreshed yet, so its revision is
        // behind. A start that names the project and branch still shown is the
        // press the operator meant; so is a start that immediately follows the
        // operator's own branch/project change, even though the card it was
        // clicked on still carries the previous selection.
        const sameSelection = event.action === 'start'
          && event.projectId === job.projectId && event.branch === job.branch;
        const justSelected = event.action === 'start'
          && selectionChanged?.requestId === job.requestId
          && clock() - selectionChanged.at <= SELECTION_GRACE_MS;
        if (!sameSelection && !justSelected) {
          log?.warn?.('ignoring an action on an outdated card revision');
          continue;
        }
        if (justSelected) log?.info?.('start accepted after a just-changed selection');
      }
      if (event.action === 'project') {
        if (!config.projects.some((p) => p.id === event.option)) continue;
        const candidate = { ...job, projectId: event.option, revision: job.revision + 1 };
        await loadBranches(candidate);
        card(candidate);
        Object.assign(job, candidate);
        await publish(job);
        selectionChanged = { requestId: job.requestId, at: clock() };
      } else if (event.action === 'branch') {
        if (!buildBranchOptions(job).some((option) => option.value === event.option)) continue;
        const candidate = { ...job, revision: job.revision + 1 };
        if (event.option.startsWith(':page:')) candidate.branchPage = Number(event.option.slice(6));
        else candidate.branch = event.option;
        card(candidate);
        Object.assign(job, candidate);
        await publish(job);
        selectionChanged = { requestId: job.requestId, at: clock() };
      } else if (event.action === 'start') {
        const project = config.projects.find((p) => p.id === job.projectId);
        if (!project || !job.branch || !job.branches.includes(job.branch)) continue;
        if (canStart() !== true) {
          // The startup recovery pass has not run yet. Starting now would mark
          // the job `running` and be mistaken for a job left by a dead process,
          // so the press waits in the queue until the poll opens the gate.
          queue.unshift(event);
          log?.info?.('card start deferred until startup recovery completes');
          return;
        }
        // Reserve first, change the job second. A refused reservation must leave
        // the card exactly as it was: still awaiting, same revision, no hidden
        // query — otherwise a slot held by 需求拆分 would strand the card on
        // 查询中 with nothing behind it.
        const reservation = workSlot.tryStart(`bug:${job.requestId}`, () => runJob(
          { sender: { id: event.operatorId } },
          { ...project, branch: job.branch },
          job,
          { update, finish, finishWithResult },
        ));
        if (!reservation?.accepted) {
          await busyNotice(job);
          selectionChanged = null;
          continue;
        }
        job.status = 'running';
        saveState(state);
        selectionChanged = null;
        trackStart(reservation.done);
      }
    }
  }

  // Drain anything still queued, then wait for every query started behind the
  // slot. The engine's whenIdle() is built on this.
  async function whenIdle() {
    await processPending();
    let guard = 0;
    while (starts.size > 0) {
      guard += 1;
      if (guard > 1000) throw new Error('card work did not settle');
      await Promise.allSettled([...starts]);
    }
  }

  return { create, enqueue, processPending, update, finish, finishWithResult, whenIdle };
}
