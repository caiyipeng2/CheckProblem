# 事件驱动多群接入（阶段 A）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不影响现有单群轮询的前提下，增加 `im.message.receive_v1` 事件入口，按群维护独立任务与卡片，支持任意被允许群里的 M1 文档分析与故障排查全流程。

**Architecture:** 保留主业务群现有轮询；新增消息事件消费者与按群任务协调器。事件消息用机器人身份补全原始消息与上下文，进入同一套路由（需求/M1/意图/故障）。状态从单 `job` 迁移为按 `chatId` 的 `jobs`；卡片回调按群 + 消息 + revision 校验。阶段 A 用 `intake.eventChats` 白名单只处理自测群与验证群，生产业务群仍走轮询；验收后阶段 C 再整体切事件驱动。

**Tech Stack:** Node.js >= 22、零依赖、`node --test`、lark-cli 事件总线、飞书开放 API。

**Spec:** `docs/superpowers/specs/2026-11-18-event-driven-multigroup-config-design.md`

## Global Constraints

- Node >= 22；不引入 npm 依赖；测试入口只有 `node --test`。
- 现有单群轮询行为在 `intake.eventChats` 未命中的群必须完全不变。
- 所有写入/回复/卡片必须回到消息所在群，不写死 `config.chatId`。
- 不把消息原文、密钥、模型原始输出写进日志或卡片；错误只记固定码。
- 每个任务先写失败测试，再实现，测试通过后提交。

---

## 文件结构

**新增**
- `src/message-events.js`：`im.message.receive_v1` 消费者（spawn lark-cli、NDJSON 解析、ready/stop/监督）。
- `src/event-intake.js`：事件→内部消息补全、候选过滤、去重、按群分发。
- `src/maintenance.js`：确认超时、卡片队列重试、心跳的维护定时器。
- `test/message-events.test.js`、`test/event-intake.test.js`、`test/maintenance.test.js`。

**修改**
- `src/lark.js`：新增 `getMessage(messageId)`、`listMessagesAsBot(chatId,{pageSize})`。
- `src/card-requests.js`：`state.job` → `state.jobs[chatId]`；任务/报告带 `chatId`；卡片回调按群路由。
- `src/index.js`：提取消息路由；事件消息入口；按群任务；维护定时器；M1/意图卡按群；`--once` 恢复+补漏。
- `src/m1-requests.js`：`beginRun`/`showCard` 使用 `message.chat_id`；导出/通知使用 `run.chatId`。
- `bin/checkproblem.js`：启动消息事件消费者与维护定时器；关闭时停止。
- `config.example.json`：`intake.eventChats` 示例。

---

### Task 1: 飞书单条消息与机器人上下文读取

**Files:**
- Modify: `src/lark.js`
- Test: `test/lark.test.js`

**Interfaces:**
- Produces:
  - `lark.getMessage(messageId) -> { chat_id, message_id, msg_type, body:{content}, sender:{id,sender_type}, mentions, create_time, parent_id, root_id }`
  - `lark.listMessagesAsBot(chatId, { pageSize = 50 }) -> message[]`（升序）

- [ ] **Step 1: 写失败测试**

```js
test('getMessage reads one raw message with the bot identity', async () => {
  const { calls, run } = capture(() => envelope({
    items: [{
      message_id: 'om_1', chat_id: 'oc_x', msg_type: 'file', create_time: '1790000000000',
      body: { content: JSON.stringify({ file_key: 'file_x', file_name: 'a.docx', file_size: 10 }) },
      sender: { id: 'ou_sender', sender_type: 'user' }, mentions: [],
    }],
  }));
  const msg = await createLark({ run }).getMessage('om_1');
  assert.equal(msg.body.content.includes('file_key'), true);
  assert.equal(calls[0].args.includes('--as'), true);
  assert.equal(calls[0].args[calls[0].args.indexOf('--as') + 1], 'bot');
});

test('listMessagesAsBot reads the group page with the bot identity', async () => {
  const { calls, run } = capture(() => envelope({ items: [
    { message_id: 'om_2', create_time: '1790000000200', body: { content: '{}' } },
    { message_id: 'om_1', create_time: '1790000000100', body: { content: '{}' } },
  ] }));
  const rows = await createLark({ run }).listMessagesAsBot('oc_x', { pageSize: 5 });
  assert.deepEqual(rows.map((m) => m.message_id), ['om_1', 'om_2']);
  assert.equal(calls[0].args[calls[0].args.indexOf('--as') + 1], 'bot');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/lark.test.js`
Expected: FAIL `getMessage is not a function`

- [ ] **Step 3: 实现**

```js
async getMessage(messageId) {
  const safeMessageId = requireSafeId('messageId', messageId);
  const data = await call(
    ['api', 'GET', `${MESSAGES_PATH}/${safeMessageId}`],
    undefined,
    BOT_IDENTITY,
  );
  return data;
}
async listMessagesAsBot(chatId, { pageSize = 50 } = {}) {
  const safeChatId = requireSafeId('chatId', chatId);
  const data = await call([
    'api', 'GET', MESSAGES_PATH,
    '--params', JSON.stringify({ container_id_type: 'chat', container_id: safeChatId, page_size: pageSize, sort_type: 'ByCreateTimeDesc' }),
  ], undefined, BOT_IDENTITY);
  return [...(data.items ?? [])].reverse();
}
```

- [ ] **Step 4: 测试通过并提交**

Run: `node --test test/lark.test.js`
Expected: PASS
Commit: `feat: read single messages and group history as the bot`

---

### Task 2: 消息事件消费者

**Files:**
- Create: `src/message-events.js`
- Test: `test/message-events.test.js`

**Interfaces:**
- Produces: `startMessageEvents({ onEvent, log, spawnImpl = spawn, startupTimeoutMs = 15000, shutdownTimeoutMs = 5000 }) -> { ready, done, stop }`
- 与 `src/card-events.js` 同构：NDJSON、ready 标记、异常退出、有界关闭；事件键 `im.message.receive_v1`，身份 `--as bot`。

- [ ] **Step 1: 写失败测试（fake spawn）**

```js
test('message events stream ready and deliver parsed events', async () => {
  const child = fakeChild();
  const seen = [];
  const events = startMessageEvents({ onEvent: (e) => seen.push(e), spawnImpl: () => child, log: quietLog });
  child.stderr.push('[event] ready event_key=im.message.receive_v1\n');
  await events.ready;
  child.stdout.push(JSON.stringify({ type: 'im.message.receive_v1', message_id: 'om_1' }) + '\n');
  assert.equal(seen[0].message_id, 'om_1');
  child.close(0);
  await events.done;
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/message-events.test.js`
Expected: FAIL 模块不存在

- [ ] **Step 3: 实现消费者**

复制 `card-events.js` 的行读取/监督骨架，事件键与 ready 标记改为：

```js
const EVENT_KEY = 'im.message.receive_v1';
const READY_MARKER = `[event] ready event_key=${EVENT_KEY}`;
child = spawnImpl('lark-cli', ['event', 'consume', EVENT_KEY, '--as', 'bot'], {
  shell: process.platform === 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
});
```

`stdoutLine` 只接受 `value.type === EVENT_KEY` 的对象并调用 `onEvent`；stderr 诊断脱敏。

- [ ] **Step 4: 通过并提交**

Run: `node --test test/message-events.test.js`
Expected: PASS
Commit: `feat: consume im.message.receive_v1 events`

---

### Task 3: 事件补全与候选过滤

**Files:**
- Create: `src/event-intake.js`
- Test: `test/event-intake.test.js`

**Interfaces:**
- Produces:
  - `normalizeEvent(event, { lark, contextMessages }) -> message | null`：调用 `lark.getMessage`，补上下文后返回轮询消息结构。
  - `isCandidate(event, { triggerKeyword, faultKeywords, documentHosts, autoSenders, selfOpenId }) -> boolean`：只用事件字段做低成本过滤。
  - `createEventDeduper()`：`seen(messageId) -> boolean`。

- [ ] **Step 1: 写失败测试**

```js
test('a bot echo or edited event is ignored', () => {
  assert.equal(isCandidate({ sender_type: 'bot', content: '蔡龙' }, cfg), false);
  assert.equal(isCandidate({ sender_type: 'user', update_time: '1', content: '蔡龙 报错' }, cfg), false);
});
test('an @ mention or an auto sender document link is a candidate', () => {
  assert.equal(isCandidate({ sender_type: 'user', mentions: [{ name: '蔡龙' }], content: '分析' }, cfg), true);
  assert.equal(isCandidate({ sender_type: 'user', sender_id: 'ou_nanke', content: 'https://hellowd.feishu.cn/docx/x' }, cfg), true);
});
test('normalizeEvent fetches the raw message and context', async () => {
  const msg = await normalizeEvent({ message_id: 'om_1', chat_id: 'oc_x' }, { lark: fakeLark, contextMessages: 2 });
  assert.equal(msg.chat_id, 'oc_x');
  assert.equal(fakeLark.got, 'om_1');
  assert.deepEqual(msg.context.map((m) => m.message_id), ['om_a', 'om_b']);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/event-intake.test.js`
Expected: FAIL 模块不存在

- [ ] **Step 3: 实现**

- `isCandidate`：`chat_type === 'group'`、非 bot/self、无 `update_time`；命中 mentions 名称含 trigger、content 含故障关键词、发送人命中 auto senders（显示名或 open_id）、content 含 `documentHosts` 链接或 M1 命令即候选。
- `normalizeEvent`：`lark.getMessage(message_id)` 得到原始消息；`lark.listMessagesAsBot(chat_id, { pageSize: contextMessages + 5 })` 取 `create_time` 之前的尾部 `contextMessages` 条，写入 `message.context`；失败只记 warn。
- `createEventDeduper`：进程内 `Set`，有上限（1000）淘汰最旧。

- [ ] **Step 4: 通过并提交**

Run: `node --test test/event-intake.test.js`
Expected: PASS
Commit: `feat: normalize and filter message events`

---

### Task 4: 按群任务状态与卡片路由

**Files:**
- Modify: `src/card-requests.js`、`src/index.js`
- Test: `test/card-engine.test.js`

**Interfaces:**
- Consumes: 现有 `createCardRequests`、`buildQueryCard`、`state.job`。
- Produces:
  - `state.jobs[chatId]`；`create({ chatId, triggerMessageId, ... })` 返回的任务含 `chatId`。
  - `finish/report` 含 `chatId`；卡片事件按 `requestId` 找到 job/report，校验 `event.chat_id === entry.chatId`。
  - 引擎 `jobFor(chatId)`、`jobsForTimeout()`。

- [ ] **Step 1: 写失败测试**

```js
test('two chats keep independent awaiting jobs and cards', async () => {
  const h = harness();
  h.setBatch([msg('om_a', 10, '蔡龙 奖励没到账', 'ou_a')]);
  await h.engine.tick();                    // chat oc_a 触发
  h.setGroupChatId('oc_b');
  h.setBatch([msg('om_b', 20, '蔡龙 报错', 'ou_b')]);
  await h.engine.tick();                    // chat oc_b 触发
  assert.deepEqual(h.state.jobs['oc_a'].status, 'awaiting');
  assert.deepEqual(h.state.jobs['oc_b'].status, 'awaiting');
  assert.notEqual(h.state.jobs['oc_a'].requestId, h.state.jobs['oc_b'].requestId);
});
test('a card press from another chat is refused', async () => {
  const h = harness();
  const job = h.state.jobs['oc_a'];
  const press = h.eventOn('oc_b', job, 'start');
  h.engine.enqueueCardAction(press);
  await h.engine.tick();
  assert.equal(h.state.jobs['oc_a'].status, 'awaiting');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/card-engine.test.js`
Expected: FAIL `state.jobs` 不存在 / 跨群按被接受

- [ ] **Step 3: 实现**

- `card-requests.create` 接收 `chatId`（引擎从消息 `chat_id` 传入），任务与报告写 `chatId`。
- `readEvent`/`enqueue`：用 `action.requestId` 找 `state.jobs` 或 `reports`，校验 `event.chat_id === entry.chatId`；`start/cancel/project/branch` 只作用于该群任务；TAPD 按报告 chatId。
- 引擎 `state.job` 引用全部改为 `state.jobs[chatId]`；旧 `state.job` 启动迁移（Task 5）。
- `cardUpdates` 不变；`rememberReport` 保留 chatId。

- [ ] **Step 4: 通过并提交**

Run: `node --test test/card-engine.test.js test/cards.test.js`
Expected: PASS
Commit: `feat: keep fault jobs and cards per chat`

---

### Task 5: 引擎事件入口、维护定时器与 M1 按群

**Files:**
- Modify: `src/index.js`、`src/m1-requests.js`、`src/intent-card.js`、`bin/checkproblem.js`
- Test: `test/engine.test.js`、`test/m1-requests.test.js`、`test/e2e.test.js`

**Interfaces:**
- Produces:
  - `engine.handleEventMessage(message, { batch }) -> Promise<boolean>`；事件允许群来自 `config.intake.eventChats`。
  - `engine.maintain(now)`：所有群任务超时、卡片重试、心跳；15 秒定时器。
  - `--once`：启动恢复 + 一次补漏后退出。
  - M1 `beginRun` 使用 `message.chat_id`；意图卡发送到消息所在群。

- [ ] **Step 1: 写失败测试**

```js
test('an event message is routed and its card lands in the same chat', async () => {
  const h = harness({ eventChats: ['oc_evt'] });
  const message = msg('om_evt', 10, '蔡龙 奖励没到账', 'ou_a', 'oc_evt');
  await h.engine.handleEventMessage(message, { batch: [message] });
  assert.equal(h.state.jobs['oc_evt'].status, 'awaiting');
  assert.equal(h.cards.at(-1).chatId, 'oc_evt');
});
test('M1 cards use the event chat instead of config.chatId', async () => {
  const h = m1Harness({ eventChats: ['oc_evt'] });
  await h.requests.handleMessage(textMessageInChat('om_1', 'M1分析', 'oc_evt'));
  await h.requests.handleMessage(fileMessageInChat('om_2', '需求.docx', 'oc_evt'));
  await h.requests.whenIdle();
  assert.equal(h.store.list()[0].chatId, 'oc_evt');
  assert.equal(h.larkCalls.find((c) => c.op === 'sendCard').chatId, 'oc_evt');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/engine.test.js test/m1-requests.test.js`
Expected: FAIL `handleEventMessage` 不存在 / M1 chatId 仍是 `oc_chat`

- [ ] **Step 3: 实现**

- 从 `tick` 提取 `routeMessage(message, batch)`，供轮询与事件共用。
- `handleEventMessage`：仅接受 `config.intake.eventChats` 内的群；`await requirements.handleMessage` → `m1.handleMessage` → 群内确认回复 → 意图/故障任务。
- `jobs` 按群；维护定时器遍历所有群任务做超时/卡片重试/心跳；`bin` 用 `setInterval(maintain, 15000)`，关闭时清定时器。
- M1：`beginRun` 的 `chatId: message.chat_id`；`showCard(message.chat_id, ...)`；意图卡 `chatId: message.chat_id`；导出/通知用 `run.chatId`。
- 启动迁移旧 `state.job`/`lastSeen`；`--once` 执行恢复+补漏后退出。

- [ ] **Step 4: 通过并提交**

Run: `node --test test/engine.test.js test/m1-requests.test.js test/e2e.test.js`
Expected: PASS
Commit: `feat: route event messages per chat and run maintenance`

---

### Task 6: 事件消费者接线与自测群验收

**Files:**
- Modify: `bin/checkproblem.js`、`config.example.json`
- Test: `test/message-events.test.js`、`test/e2e.test.js`

**Interfaces:**
- `intake.eventChats` 白名单；未配置时事件消费者不启动，行为与现在完全一致。
- 启动顺序：恢复 → 补漏 → 事件消费者 ready → 卡片事件放行；关闭时先停事件消费者。

- [ ] **Step 1: 写失败测试**

```js
test('no eventChats means the message consumer is not started', async () => {
  const started = [];
  await boot({ config: { intake: {} }, startMessageEvents: (opts) => { started.push(opts); } });
  assert.equal(started.length, 0);
});
test('eventChats starts the consumer and stops it on shutdown', async () => {
  const started = [];
  const booted = await boot({ config: { intake: { eventChats: ['oc_evt'] } }, startMessageEvents: (opts) => { started.push(opts); return fakeStream(); } });
  assert.equal(started.length, 1);
  await booted.stop();
  assert.equal(started[0].stopped, true);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/e2e.test.js`
Expected: FAIL 事件消费者未接线

- [ ] **Step 3: 实现**

- `bin` 读取 `intake.eventChats`（默认空）；非空时启动 `startMessageEvents`，`onEvent` 先 `isCandidate` 再 `normalizeEvent` 再 `engine.handleEventMessage`。
- 补漏：启动时对 `eventChats` 各拉一页，按 `state.chats[chatId].lastSeen` 处理候选消息。
- 关闭：先 `stop()` 消费者，再有界等待。
- `config.example.json` 增加 `"intake": { "eventChats": [] }`。

- [ ] **Step 4: 全量测试并提交**

Run: `node --test`
Expected: 全绿
Commit: `feat: wire message events behind intake.eventChats`

---

### Task 7: 自测群真机验收（非代码）

- [ ] 自测实例配置加入 `intake.eventChats: ["oc_43b1b6d76577ab084f4023e613e67bdc", "oc_36fa4cf1bb26ecd698dc2e5db569b5d5"]`（自测群 + 冲冲小分队），重启自测实例；生产轮询保持不动。
- [ ] 在冲冲小分队用蔡逸鹏发 `@蔡龙 + 文档链接`，确认分析卡、在线文档落在该群；再用故障关键词验证确认卡。
- [ ] 自测群回归既有 M1/故障流程；确认生产业务群未被事件实例影响（事件实例忽略业务群）。
- [ ] 记录问题并修复，全部通过后再进入阶段 B（配置对比/同步）与阶段 C（生产切换）。

---

## 后续阶段（另出计划）

- **阶段 B：配置分支模型** — features 基线、`config-compare`/`config-promote`、包含关系门禁；用于把自测验收的 M1/事件功能同步到生产。
- **阶段 C：生产切换** — 生产配置启用 M1、事件驱动，Promote 后重启；`intake.eventChats` 改为全群模式，保留 `poll` 回滚。
- **阶段 D：模型竞速** — 故障排查 DeepSeek/Codex 并行竞速；M1 多 provider 竞速（Codex 网关依赖）。
