import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResultReply } from '../src/m1-result-input.js';

const ASSERTIONS = [
  { assertion_id: 'assert-1', description: '商店打开' },
  { assertion_id: 'assert-2', description: '金币显示' },
];

const codeOf = (result) => (result.ok ? '' : result.code);

test('all assertions PASS with evidence produces a PASS result', () => {
  const result = parseResultReply({
    text: '1 PASS 看到商店列表\n2 PASS 金币显示 100\n证据：om_a, om_b',
    assertions: ASSERTIONS,
  });

  assert.equal(result.ok, true);
  assert.equal(result.decision, 'PASS');
  assert.equal(result.evidenceIds.length, 2);
  assert.deepEqual(result.observations, [
    { assertion_id: 'assert-1', status: 'PASS', actual: '看到商店列表', evidence_ids: ['om_a', 'om_b'] },
    { assertion_id: 'assert-2', status: 'PASS', actual: '金币显示 100', evidence_ids: ['om_a', 'om_b'] },
  ]);
  assert.ok(result.comment.length > 0);
});

test('one FAIL makes the result FAIL', () => {
  const result = parseResultReply({
    text: 'assert-1 PASS 打开正常\nassert-2 FAIL 点击后闪退\n证据：om_a',
    assertions: ASSERTIONS,
  });

  assert.equal(result.decision, 'FAIL');
  assert.equal(result.observations[1].status, 'FAIL');
  assert.equal(result.observations[1].actual, '点击后闪退');
});

test('a BLOCKED line records every assertion as blocked', () => {
  const result = parseResultReply({
    text: 'BLOCKED 版本未提测\n证据：om_a',
    assertions: ASSERTIONS,
  });

  assert.equal(result.ok, true);
  assert.equal(result.decision, 'BLOCKED');
  assert.equal(result.comment, '版本未提测');
  assert.deepEqual(result.observations.map((item) => item.status), ['BLOCKED', 'BLOCKED']);
});

test('every assertion must be covered exactly once', () => {
  assert.equal(codeOf(parseResultReply({ text: '1 PASS 正常\n证据：om_a', assertions: ASSERTIONS })), 'M1_RESULT_INCOMPLETE');
  assert.equal(codeOf(parseResultReply({
    text: '1 PASS a\n1 PASS b\n证据：om_a', assertions: ASSERTIONS,
  })), 'M1_RESULT_DUPLICATE');
});

test('unknown indexes or ids are refused', () => {
  assert.equal(codeOf(parseResultReply({
    text: '3 PASS x\n证据：om_a', assertions: ASSERTIONS,
  })), 'M1_RESULT_UNKNOWN_ASSERTION');
  assert.equal(codeOf(parseResultReply({
    text: 'assert-9 PASS x\n证据：om_a', assertions: ASSERTIONS,
  })), 'M1_RESULT_UNKNOWN_ASSERTION');
});

test('PASS and FAIL require evidence and valid message ids', () => {
  assert.equal(codeOf(parseResultReply({
    text: '1 PASS a\n2 PASS b', assertions: ASSERTIONS,
  })), 'M1_RESULT_EVIDENCE_REQUIRED');
  assert.equal(codeOf(parseResultReply({
    text: '1 PASS a\n2 PASS b\n证据：http://x', assertions: ASSERTIONS,
  })), 'M1_RESULT_EVIDENCE_INVALID');
});

test('a mixed result without FAIL is not a valid PASS', () => {
  assert.equal(codeOf(parseResultReply({
    text: '1 PASS a\n2 BLOCKED 无法验证\n证据：om_a', assertions: ASSERTIONS,
  })), 'M1_RESULT_DECISION_UNSUPPORTED');
});

test('empty replies and malformed lines are refused', () => {
  assert.equal(codeOf(parseResultReply({ text: '', assertions: ASSERTIONS })), 'M1_RESULT_EMPTY');
  assert.equal(codeOf(parseResultReply({ text: '随便说说', assertions: ASSERTIONS })), 'M1_RESULT_FORMAT');
});
