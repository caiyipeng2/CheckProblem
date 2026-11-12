// Parses a thread reply into the result contract expected by
// `record-m1-result`. The format is line-based on purpose: a Feishu card button
// cannot collect per-assertion text, while a thread reply can.

const EVIDENCE = /^om_[A-Za-z0-9_-]{1,80}$/;
const ASSERTION_LINE = /^(\S+)\s+(PASS|FAIL|BLOCKED)\s+(.+)$/i;
const EVIDENCE_LINE = /^(?:证据|evidence)\s*[:：]\s*(.*)$/i;
const COMMENT_LINE = /^(?:备注|comment)\s*[:：]\s*(.+)$/i;
const BLOCKED_LINE = /^BLOCKED\s+(.+)$/i;

const fail = (code) => ({ ok: false, code });

export function parseResultReply({ text, assertions } = {}) {
  const items = Array.isArray(assertions) ? assertions : [];
  const raw = typeof text === 'string' ? text.trim() : '';
  if (raw === '') return fail('M1_RESULT_EMPTY');

  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) return fail('M1_RESULT_EMPTY');

  const blocked = BLOCKED_LINE.exec(lines[0]);
  let evidenceIds = [];
  let comment = '';

  if (blocked) {
    const reason = blocked[1].trim();
    for (const line of lines.slice(1)) {
      const evidence = EVIDENCE_LINE.exec(line);
      if (evidence) {
        const parsed = parseEvidence(evidence[1]);
        if (!parsed.ok) return parsed;
        evidenceIds = parsed.ids;
        continue;
      }
      const note = COMMENT_LINE.exec(line);
      if (note) {
        comment = note[1].trim();
        continue;
      }
      return fail('M1_RESULT_FORMAT');
    }
    if (items.length === 0) return fail('M1_RESULT_INCOMPLETE');
    return {
      ok: true,
      decision: 'BLOCKED',
      comment: comment || reason,
      evidenceIds,
      observations: items.map((item) => ({
        assertion_id: item.assertion_id,
        status: 'BLOCKED',
        actual: reason,
        evidence_ids: evidenceIds,
      })),
    };
  }

  const observations = [];
  const seen = new Set();
  for (const line of lines) {
    const evidence = EVIDENCE_LINE.exec(line);
    if (evidence) {
      const parsed = parseEvidence(evidence[1]);
      if (!parsed.ok) return parsed;
      evidenceIds = parsed.ids;
      continue;
    }
    const note = COMMENT_LINE.exec(line);
    if (note) {
      comment = note[1].trim();
      continue;
    }
    const match = ASSERTION_LINE.exec(line);
    if (!match) return fail('M1_RESULT_FORMAT');

    const [, token, status, actual] = match;
    const assertionId = resolveAssertion(token, items);
    if (assertionId === '') return fail('M1_RESULT_UNKNOWN_ASSERTION');
    if (seen.has(assertionId)) return fail('M1_RESULT_DUPLICATE');
    seen.add(assertionId);
    observations.push({
      assertion_id: assertionId,
      status: status.toUpperCase(),
      actual: actual.trim(),
      evidence_ids: [],
    });
  }

  if (observations.length === 0) return fail('M1_RESULT_EMPTY');
  if (seen.size !== items.length) return fail('M1_RESULT_INCOMPLETE');

  const hasFail = observations.some((item) => item.status === 'FAIL');
  const hasBlocked = observations.some((item) => item.status === 'BLOCKED');
  if (!hasFail && hasBlocked) return fail('M1_RESULT_DECISION_UNSUPPORTED');
  const decision = hasFail ? 'FAIL' : 'PASS';

  if (evidenceIds.length === 0) return fail('M1_RESULT_EVIDENCE_REQUIRED');
  for (const item of observations) item.evidence_ids = evidenceIds;

  return {
    ok: true,
    decision,
    comment: comment || `M1 结果登记：${decision}`,
    evidenceIds,
    observations,
  };
}

function resolveAssertion(token, items) {
  if (/^\d+$/.test(token)) {
    const index = Number(token) - 1;
    return index >= 0 && index < items.length ? items[index].assertion_id : '';
  }
  return items.some((item) => item.assertion_id === token) ? token : '';
}

function parseEvidence(value) {
  const ids = value.split(/[,，、\s]+/).filter((item) => item !== '');
  if (ids.length === 0) return fail('M1_RESULT_EVIDENCE_INVALID');
  for (const id of ids) {
    if (!EVIDENCE.test(id)) return fail('M1_RESULT_EVIDENCE_INVALID');
  }
  return { ok: true, ids: [...new Set(ids)] };
}
