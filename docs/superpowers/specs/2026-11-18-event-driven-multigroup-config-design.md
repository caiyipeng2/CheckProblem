# 事件驱动多群接入与配置分支模型 — 设计规格

日期：2026-11-18 ｜ 状态：方案已确认，待实施
关联：`2026-10-28-lark-code-agent-design.md`、`2026-11-12-m1-bot-integration-design.md`、`2026-11-12-m1-intent-doc-ingestion-design.md`

## 1. 背景与目标

当前服务以个人身份轮询单个群：`config.chatId` 指向武器店业务群。机器人被拉进其他群（如「冲冲小分队」）后，服务不会监听该群，也不会触发 M1 文档分析或故障排查。

目标：

1. 机器人被拉进任意内部群后，无需改配置、无需重启，即可响应 @ 消息、文档与故障排查。
2. 全量改为飞书消息事件驱动（`im.message.receive_v1`），替代单群轮询；所有群走同一套处理链路。
3. 支持多群独立任务：每个群可以有自己的待确认/运行中的故障查询与 M1 分析，重分析仍受全局工作槽串行约束。
4. 生产启用 M1，并支持 Codex 与 DeepSeek 混用、按实际速度选择模型。
5. 配置采用「功能分支模型」：生产配置是自测配置功能的超集；自测验收并经用户确认后，功能自动同步到生产。

## 2. 已核实事实（2026-11-18）

- 应用 `cli_a9317d6250b9dcc2` 已订阅 `im.message.receive_v1`，并已开通「获取群组中所有消息」权限（`im:message.group_msg`）。
- 机器人已在「武器店策划程序沟通」「冲冲小分队」「蔡龙自测」三个群内。
- `lark-cli event consume` 支持多个消费者并行：消息事件试消费 8 秒期间，现有 `card.action.trigger` 消费者保持存活。
- 机器人身份可读取群历史与单条消息详情（`+chat-messages-list`、`+messages-mget`）。
- 事件总线 daemon 由 lark-cli 管理；消费者通过 NDJSON 输出事件。
- 应用可用范围已改为「所有员工」，策划可自行搜索并添加机器人。
- M1 运行档案的 `chatId` 与发卡当前写死 `config.chatId`（需改为消息所在群）。
- M1 文本分析 Python provider 仅支持 `openai-compatible`；`codex-cli` 目前用于视觉/视频描述。M1 使用 Codex 文本分析需要 OpenAI 兼容的 Codex 网关，或 Python 侧新增 provider（跨仓库，另行确认）。
- 故障排查 `analyze.attempts` 已支持 `chat`（DeepSeek）与 `codex-fast`/`codex-deep`，当前按顺序回退。

## 3. 总体架构

```
飞书
├─ im.message.receive_v1 ──► 消息事件消费者 ──► 去重/过滤/补全 ─┐
└─ card.action.trigger ─────► 卡片事件消费者 ───────────────────┤
                                                               ▼
                                                   事件驱动引擎（按群）
                                                   ├─ 需求拆分（如启用）
                                                   ├─ M1 协调器（按群运行）
                                                   ├─ 意图分流 / 故障排查（按群任务）
                                                   └─ 卡片回调路由（按群 + 消息 + revision）
                                                               │
              全局工作槽（同一时刻最多一个重分析） ◄─────────────┤
              TAPD / 飞书文档 / Python M1 / 模型竞速 ◄──────────┘
```

- 消息入口只有事件流；不再轮询群消息。
- 事件消费者与卡片消费者并行；任一消费者异常退出，服务按现有 `card-events` 监督模式处理并退出，由外部拉起。
- 引擎按 `chatId` 维护独立任务与游标；全局工作槽串行化重分析。
- M1 运行、故障查询、卡片、TAPD 报告都带 `chatId`，所有回复与卡片发回原群。

## 4. 消息事件接入

### 4.1 消费者

- 新增 `src/message-events.js`，启动 `lark-cli event consume im.message.receive_v1 --as bot`，NDJSON 逐行解析。
- 仅处理 `type === "im.message.receive_v1"` 的事件；忽略机器人自己（`sender_type === "bot"` 或 `sender_id === selfOpenId`）与编辑消息（存在 `update_time` 的事件按编辑忽略或只处理首次创建）。
- 去重键：`message_id`。内存去重 + 持久化 `state.chats[chatId].lastSeen`；同一消息重复投递只处理一次。
- 启动后先做崩溃恢复与补漏，再开始消费；事件消费者不是首轮恢复的替代。

### 4.2 过滤与补全

- 先用事件里的 `chat_type`、`mentions`、`content` 和发送人做低成本过滤：
  - 群消息才进入流程；p2p 暂不处理。
  - 候选 = @ 机器人 / 文本包含故障关键词且对机器人说话 / 白名单自动发送人 / 含文档链接或文档文件 / M1 命令。
  - 非候选消息直接忽略，不调用 API。
- 候选消息用机器人身份补全：
  - `+messages-mget` 取原始消息（`body.content`、`mentions`、`sender`、`chat_id`、`msg_type`），还原为引擎现有消息结构。
  - `+chat-messages-list` 取该消息之前 `contextMessages` 条上下文；失败只记 warn，不阻塞。
- 事件里的 `content` 为预渲染文本，仅用于过滤；原始消息与上下文以 API 返回为准。

### 4.3 停机补漏

- 事件不会重放停机期间的消息。启动时对机器人所在群做一次补漏：
  - `im +chat-list --as bot --types=group --page-all` 获取群列表。
  - 对每个群读取最新一页（50 条），处理晚于 `state.chats[chatId].lastSeen` 的消息；新群首次见到时把 `lastSeen` 初始化为当前时间，避免回放历史。
  - 补漏只处理候选消息；补漏失败只记 warn，不阻塞事件消费。
- `--once` 语义改为：执行一次恢复 + 补漏后退出，不再启动事件消费者；runbook 同步更新。

## 5. 事件驱动引擎与多群状态

### 5.1 状态结构

```
state.json
  chats: {
    <chatId>: { lastSeen: { createTimeMs, messageId } }
  }
  jobs: {
    <chatId>: <job>        // 故障排查任务，每个群最多一个
  }
  reports: [...],          // 每个报告含 chatId
  cardUpdates: [...]       // 每项含 messageId
```

- 迁移：启动加载时若存在旧 `state.job`，迁入 `state.jobs[config.chatId]` 并删除旧字段；旧 `state.lastSeen` 迁入 `state.chats[config.chatId].lastSeen`。
- `jobs[chatId]` 生命周期与原单任务一致：`awaiting → running → completed/failed/cancelled/expired/interrupted`。
- 全局工作槽仍保证同一时刻只运行一个重分析；一个群 `running` 时，其他群点击开始收到忙碌提示。

### 5.2 消息处理

- 引擎不再有轮询 tick 处理新消息；新增 `handleEventMessage(message)`：
  1. 需求拆分（若启用）先判定；
  2. M1 协调器 `handleMessage`（按消息所在群）；
  3. 群内等待确认的文本回复（`确认`/`取消`）优先于新任务；
  4. 意图分流：显式故障排查 > 文档 > 故障关键词/图片 > 模糊 @ 选择卡 > 其他忽略；
  5. 故障查询创建/占用该群的任务，卡片发回该群。
- 上下文与图片沿用现有逻辑；图片从消息引用下载。
- 同一消息只处理一次；处理失败写固定错误码，不无限重试。

### 5.3 维护定时器

事件驱动不再有轮询主循环，新增一个 15 秒维护定时器：

- 所有群任务的确认超时检查；
- 卡片更新队列 `cardUpdates` 重试；
- 运行中任务的心跳/停滞检查；
- 每 10 分钟输出一行心跳（事件消费者状态、任务数、最近事件时间），替代原 `poll ok`。
- 重分析本身在后台任务中执行，不阻塞维护定时器与事件消费。

### 5.4 卡片回调

- 卡片事件仍由单一消费者接收；回调按 `action_value.requestId` 找到对应任务/报告，并校验：
  1. `event.chat_id` 等于任务/报告的 `chatId`；
  2. `event.message_id` 等于任务/报告的 `promptMessageId`；
  3. 操作人、revision、状态与原规则一致。
- 故障查询与 TAPD 报告都记录 `chatId`；TAPD 按钮、核对、取消、开始均按报告所属群路由。
- 旧卡片（没有 chatId 的历史报告）按 `config.chatId` 兼容。

### 5.5 M1 多群

- `beginRun` 的 `chatId` 改为 `message.chat_id`；发卡、文档、导出、TAPD 用例、通知全部使用 `run.chatId`，不写死 `config.chatId`。
- M1 run 台账与审核/结果提示按 run 隔离；卡片回调已校验 `run.chatId`，保持不变。
- 意图卡与 M1 帮助卡发送到消息所在群。

### 5.6 需求拆分

- 生产暂不启用；如启用，按消息所在群处理，卡片与台账使用该群 chatId。
- 未启用时不影响 M1/故障流程。

## 6. M1 生产启用

- 生产配置启用 M1：`enabled=true`、`model.allow=true`、`allowedSenders`（蔡逸鹏）、`reviewers`、`auto.senders`（南柯、丁可）、`documentHosts`（hellowd.feishu.cn）、`doc.enabled=true`。
- 新增 `m1.python.apiKeyFile`：Node 侧读取密钥文件，去掉 `key：`/`key:` 前缀，注入 Python 子进程的 `M1_MODEL_API_KEY`；不再依赖启动命令行环境变量。
- 新增 `m1.python.providers`：一组 provider 配置（见 §7），每个含 `label` 与 `providerConfig` 路径；生产/自测通过环境覆盖指定实际路径。
- M1 文档留存、审核卡、结果登记、导出、TAPD 用例在任意群可用；M1 文档落到登录用户（蔡逸鹏）的飞书空间。
- M1 模型分析仍占用全局工作槽；同一时间一个文档分析。

## 7. 模型竞速（Codex / DeepSeek）

### 7.1 故障排查

- `analyze.attempts` 增加 `strategy: "race"`（默认在验收后开启）：
  - 同时启动 `chat`（DeepSeek）与 `codex-fast`，同一 prompt；
  - 第一个成功且非空的答案胜出；立即中止另一个（HTTP abort / 进程树终止）；
  - 两者都失败时再顺序尝试 `codex-deep`；
  - 记录每个引擎的启动时间、耗时、胜者；回复落款仍只写分支/提交，不写模型。
- 保留 `strategy: "fallback"` 以支持旧配置与回滚。
- 竞速会增加模型调用成本；仅在两个快引擎之间竞速，深度引擎只做兜底。

### 7.2 M1 文档分析

- `m1.python.providers` 支持多个 OpenAI 兼容 provider；`strategy: "race"` 时并行启动多个 `analyze-document-m1`，各自独立输出目录：
  - 第一个产出合法 `analysis.json`（含 `analysis_id`、`cases`）且退出码 0/2 的胜出；
  - 终止其余进程，清理未胜出的临时目录；
  - 记录胜出 provider 标签与耗时；
  - 失败全部时按原固定错误码失败。
- **Codex 依赖**：M1 Python 文本 provider 目前只支持 OpenAI 兼容协议。若 Codex 只能以 CLI 使用，需要 Python 侧新增 provider（跨仓库，另行确认）；一期 M1 竞速支持「DeepSeek + 任意 OpenAI 兼容的 Codex 网关」，故障排查可直接竞速 Codex CLI 与 DeepSeek。若没有 Codex 网关，M1 仅 DeepSeek，Codex 只用于故障排查。
- 视觉/视频描述继续使用 `mediaProviderConfig`（codex-cli），不参与文本竞速。

## 8. 配置分支模型

### 8.1 文件结构

- `config.features.json`（仓库内、主分支、无密钥/无环境路径）：**生产已验证的功能基线**。
  - 包含：`m1`（enabled/allowedSenders/reviewers/auto/documentHosts/ingest/limits/doc/tapd 字段模板/python.packageRoot/providers 标签）、`fault.keywords`、`requirements`（如启用）、`intake`（`mode: poll|events`、`catchUp`）、`tapd.fields` 模板等。
  - 不包含：chatId、selfOpenId、本机路径、仓库 URL/分支、模型网关地址、令牌文件、provider 配置文件路径。
- `state/selftest/features.next.json`（git 忽略、自测功能分支）：**候选功能基线**。自测期间新功能先加到这里，不直接影响生产。
- 生产 `config.json`：`features` 指向 `config.features.json` + 生产环境覆盖 + 生产独有配置。
- 自测 `state/selftest/config.json`：`features` 指向 `features.next.json` + 自测环境覆盖 + `testOnly`。
- `loadConfig` 支持 `features` 引用与深合并；先合并基线，再用环境配置覆盖；合并后统一校验。
- 验收后 `config-promote` 把 `features.next.json` 的功能合并到 `config.features.json`（主分支）；自测随后可继续基于主基线 + 新的候选文件开发，避免长期分叉。

### 8.2 键分类（强制）

- **功能键**：两份配置都必须存在；自测有的功能键生产必须有；生产可以多。由共享基线保证。
- **环境键**：键与值允许两边不同；由 `config.contract.json`（或代码常量）标记必需/可选：
  - 必需环境键（如 `chatId`、`selfOpenId`、`paths.*`、`repo.*`、`projects`、`analyze.attempts`、`tapd.tokenFile`）两边都要存在；
  - 可选环境键（如 `m1.python.providerConfig`/`apiKeyFile`、`tapd.workspaces.*.tokenFile`、`m1.doc.folderToken`）允许单侧存在，由功能默认值兜底；
  - 值差异不视为错误，只在 compare 中列出。
- **testOnly**：只在自测存在，不参与包含比较、不进入生产；例如测试用低上限（`maxIndexDocs`、`maxVideoBytes`）、测试群、测试路径。

### 8.3 对比与同步

- 新增 `scripts/config-compare.mjs`：
  - 展开基线 + 环境覆盖为扁平键；
  - 校验：自测功能键 ⊆ 生产功能键；环境键两边存在；testOnly 排除；
  - 输出缺失键、生产独有键、环境值差异；
  - 默认遇到缺失功能键退出码非 0；开发期可用 `--allow-pending` 只看待同步清单；
  - 作为发版/上线前门禁与 `node --test` 的一环；发布门禁必须不带 `--allow-pending` 通过。
- 新增 `scripts/config-promote.mjs`：
  - 自测验收、用户确认后运行；
  - 把 `state/selftest/features.next.json` 的功能新增/变更合并到 `config.features.json`（主分支）；
  - 保留生产环境覆盖与生产独有键；不复制 testOnly；
  - 默认 dry-run 输出脱敏 diff；`--yes` 执行；自动备份、`loadConfig` 校验；
  - 同步完成后清空/重建候选文件，再运行 `config-compare`（不带 `--allow-pending`）通过；
  - 生产重启生效，重启前再次 compare。
- 流程等价于分支合并：自测是功能分支，生产是主分支；功能验收后合并，主分支始终包含且多于功能分支。

## 9. 状态迁移与兼容

- `state.json` 旧字段迁移见 §5.1；迁移幂等，失败时不破坏原文件（先备份）。
- 旧卡片事件（无 jobs 记录）按 `config.chatId` 兼容；历史报告保留。
- 旧 `--once` 行为改为恢复+补漏；runbook 更新。
- 事件消费者与卡片消费者并存；启动顺序：恢复 → 补漏 → 启动事件消费者 → 开放卡片事件处理。

## 10. 失败处理与可靠性

- 消息事件消费者异常退出：按 `card-events` 监督模式记录并退出，由外部拉起；重启后补漏。
- 事件重复/乱序：按 `message_id` 去重；回复/确认按群任务状态判定，不依赖全局顺序。
- 候选消息补全失败：记录固定错误码，不回复原文；M1/故障按现有错误码处理。
- 卡片更新失败：沿用 `cardUpdates` 重试队列；不因卡片失败回滚分析。
- TAPD/文档写入 unknown：沿用现有规则，不自动重试。
- 模型竞速：败者中止失败只记 warn；胜者结果为准；两败按固定错误码失败。
- API 限流：候选过滤 + 只对触发消息补全；必要时对补全调用做并发上限。

## 11. 安全与隐私

- 「获取群组中所有消息」是敏感权限：服务只做候选过滤，不处理无关群聊；不新增内容外发。
- 机器人只在被拉入的内部群工作；对外共享保持关闭。
- 事件/消息补全失败不回显远端原文；密钥只从文件读取，不写日志、不进卡片。
- M1 仍受 `documentHosts`、白名单/自动发送人、`model.allow` 约束；模型无权决定人员/项目/权限。
- 卡片回调按群 + 消息 + revision + 身份校验；伪造、跨群、旧版本一律拒绝。

## 12. 测试与验收

### 12.1 单元/集成

- 事件解析、过滤、去重、候选补全、上下文获取（假事件流）。
- 按群任务：两个群并发等待确认、一个群运行阻塞另一个群开始、超时、卡片按群路由。
- M1 按群建卡/文档/导出；意图卡发回原群。
- 启动补漏：停机期间消息、新群首次见到、重复消息。
- 模型竞速：快者胜、败者中止、两败回退、超时。
- 配置：基线合并、环境覆盖、compare 缺失/多余/环境差异、promote dry-run/--yes/备份/校验、testOnly 排除。
- 既有全量测试保持通过；旧单群轮询在 `intake.mode=poll` 下回滚可用。

### 12.2 自测群验收

1. @蔡龙 + 文档链接 → M1 分析卡 + 在线文档；南柯/丁可发链接 → 自动分析。
2. 故障排查 @ + 关键词 → 确认卡 → 分析 →（点按钮）TAPD 建单。
3. 两个群同时发起，互不串卡；一个群运行时另一个群收到忙碌提示。
4. 事件消费者重启/停机补漏：停机期间的消息在重启后补处理。
5. 配置 compare 通过；promote dry-run 显示新功能；确认后生产同步。

### 12.3 生产验收

- 武器店业务群回归：既有故障排查、卡片、TAPD、心跳。
- 冲冲小分队：南柯文档自动分析、@ 触发、卡片与文档落库。
- 回滚：`intake.mode=poll` 切回单群轮询，事件消费者停止。

## 13. 上线与回滚

1. 代码 + 测试全绿；自测配置新增 `intake.mode=events`、生产 M1、模型竞速。
2. 自测群验收通过 → 用户确认。
3. 运行 `config-promote`（dry-run → 确认 → `--yes`）→ `config-compare` 通过 → 生产重启。
4. 生产观察事件消费者、卡片、TAPD、M1 文档；异常时 `intake.mode=poll` 回滚并重启。
5. `--once`、runbook、巡检说明同步更新。

## 14. 非目标与风险

- 不支持外部群/外部租户；对外共享保持关闭。
- 不做 p2p 机器人会话（本期只处理内部群）。
- 不做消息事件的全量归档；只处理候选消息。
- M1 Codex 文本分析依赖 OpenAI 兼容网关；若只有 CLI，需要 Python 侧新 provider（另行确认）。
- 全事件驱动替换轮询，主业务群回归风险最高；用 `intake.mode` 与自测群先行降低风险。
- 竞速增加模型成本；仅两个快引擎竞速，深度引擎兜底。
- 事件消费者为长连接，依赖 lark-cli 事件总线稳定性；异常退出由启动器拉起。

## 15. 实施分期

1. **配置分支模型**：基线拆分、loadConfig features 合并、compare/promote、门禁；先把生产/自测配置结构统一。
2. **事件入口 + 多群 M1**：消息事件消费者、补漏、按群 M1、意图卡；自测群 @/自动触发验收。
3. **多群故障排查 + 卡片路由**：jobs 按群、卡片回调按群、TAPD 报告 chatId；自测群全流程验收。
4. **全事件驱动切换**：主群从轮询切到事件；`intake.mode` 回滚开关；回归业务群。
5. **模型竞速**：故障排查 race；M1 provider 竞速（Codex 网关可用时）；延迟/成本记录。
6. **生产同步**：自测验收、用户确认、promote、compare、重启；生产观察与回滚预案。
