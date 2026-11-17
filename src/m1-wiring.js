// Assembles the M1 runtime. Kept out of bin/checkproblem.js so the wiring
// itself is covered by tests: every optional client must actually be passed to
// the coordinator, not just constructed.

import { createM1Bridge } from './m1-bridge.js';
import { createM1Doc } from './m1-doc.js';
import { createM1Requests } from './m1-requests.js';
import { openM1Store } from './m1-store.js';
import { createTapdClient } from './tapd.js';

export function createM1Runtime({
  config, lark, slot, clock = () => Date.now(), log = null, tapdClientFactory = createTapdClient,
} = {}) {
  const settings = config.m1;
  const store = openM1Store(settings.paths.ledgerFile, { dir: settings.paths.dir });
  const bridge = createM1Bridge({ python: settings.python, log });
  const doc = createM1Doc({ settings: settings.doc, dir: settings.paths.dir, lark, clock, log });
  const tapdCases = settings.tapd?.enabled === true
    ? tapdClientFactory({
      tokenFile: config.tapd.tokenFile,
      baseUrl: config.tapd.baseUrl,
      log,
      timeoutMs: settings.limits.tapdCaseTimeoutMs,
    })
    : null;
  const requests = createM1Requests({
    config, store, bridge, lark, slot, doc, tapdCases, clock, log,
  });
  return { store, bridge, doc, tapdCases, requests };
}
