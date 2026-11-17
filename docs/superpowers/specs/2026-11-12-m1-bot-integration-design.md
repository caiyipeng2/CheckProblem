# 蔡龙 × AI-Test-Agent M1 完整接入 — 设计文档

日期：2026-11-12 ｜ 状态：方案已确认；增补见 `2026-11-12-m1-intent-doc-ingestion-design.md`（意图分流与文档富集，覆盖本文的链接/自动触发/内嵌抓取边界）；第 1–6 步已实施并通过全量测试，TAPD /tcases 已在 weapon workspace 真实验证通过；2026-11-17 审阅修复（审核/登记并发、视频隐私闸门、TAPD 重提与恢复、去重与文档找回）；缺陷联动待后续步骤，M1规则分析/M1导入/M1绑定未接入
分支：`feat/m1-bot-integration`（worktree `.worktrees/m1-integration`）
关联：`docs/superpowers/specs/2026-10-28-lark-code-agent-design.md`、`2026-10-29-tapd-bug-integration-design.md`、`2026-10-30-planning-document-story-decomposition-design.md`

## 1. 背景与目标

`E:\Ai-Test-Agent` 的 `ai_test_agent` 已具备设备无关的 M1 需求分析能力：从 DOCX/Markdown 提取章节，调用模型产出需求、风险、测试点、用例草稿，并支持人工审核、结果登记、缺口报告和 M0 handoff 信封。当前这些能力只能在命令行手工串起来。

本设计把它完整接入飞书群里的蔡龙机器人，使产品/测试同学在群里完成一条闭环：

1. 发送 DOCX 或 Markdown，触发 M1 分析；
2. 在卡片上逐用例审核、打回、拒绝；
3. 登记逐断言执行结果；
4. 生成缺口报告；
5. 一键把审核通过的用例写成 TAPD 测试用例；
6. 把失败结果写成 TAPD 缺陷单，把历史缺陷同步回缺口报告；
7. 全程把分析、审核、结果、TAPD 链接同步到一篇飞书在线文档，并维护项目级台账；
8. 需要时导出报告或生成 M0 handoff 信封。

**核心约束（继承既有决策）**：自动分析不等于自动建单；人决定审核结论、缺陷类别和来源锚点；模型没有人员、目标项目和权限的决定权；TAPD 写入是显式按钮触发的一次性写，结果未知不自动重试。

## 2. 范围与非目标

### 2.1 本轮范围

- 群内触发：`M1提取`、`M1分析` 加 DOCX/Markdown 附件；管理命令 `M1规则分析`、`M1导入`、`M1绑定`。
- 卡片交互：分析摘要、分页审核、单用例详情、结果登记、缺口报告、TAPD 用例/缺陷、导出报告、M0 交接。
- TAPD 测试用例创建（可配置，默认关闭）与 TAPD 缺陷双向联动（可配置，默认关闭）。
- 飞书在线文档留存与项目级台账（可配置，默认开启，仅在 M1 开启时生效）。
- Python bridge 与完整性矩阵测试：每个 M1 CLI 子命令都有机器人入口和测试。

### 2.2 非目标

- 不做 M0 真实设备执行；`M1绑定` 只生成 handoff 信封，不运行设备、不安装包、不点屏幕。
- 不做 TAPD 用例的测试计划分配、执行记录回写和自动状态流转。
- 不做 TAPD 缺陷的自动状态流转、自动指派和自动关闭。
- 链接输入、自动触发与内嵌内容抓取由增补规格覆盖，本文不再限制。
- 不做多文档批量分析、增量文档同步；链接递归深度与数量上限见增补规格。
- 不修改 M1 的模型提示词、校验规则和输出契约；机器人只调用现有 CLI 并展示结果。
- 不自动把 TAPD 历史缺陷升级为 `known_bug`；类别与来源锚点必须由人确认。

## 3. 已核实的现状与事实

### 3.1 M1 Python 侧（`E:\Ai-Test-Agent`）

`src/ai_test_agent/__main__.py` 已注册以下子命令（本轮接入必须全覆盖）：

| 子命令 | 关键参数 | 作用 |
| --- | --- | --- |
| `extract-document-m1` | `<input> --output-dir <dir>` | 只解包/抽取 DOCX/Markdown，不调用模型 |
| `analyze-document-m1` | `<input> --output-dir <dir> --provider-config <file> --allow-model` | 抽取后调用配置的分析模型 |
| `analyze-m1` | `<input> --output <file>` | 对已提取/规则输入生成 M1 草稿 |
| `import-m1` | `<input> --output <file>` | 严格导入会话生成的 M1 结果 |
| `review-m1` | `<input> --output <file> --reviewer --decision approved\|changes_requested\|rejected --comment` | 应用人工审核结论 |
| `record-m1-result` | `<analysis> <result> --output <file>` | 追加一条设备无关的人工执行结果 |
| `report-m1-gaps` | `<analysis> [--defects <file>] --output <file>` | 覆盖缺口报告与历史缺陷归一化 |
| `promote-m1` | `<input> --output <file>` | 生成 blocked 或 bound 的 M0 handoff 信封 |

补充事实：

- `analyze-document-m1` 必须显式传 `--allow-model` 才会把文档与图片附件发给模型提供方，这是隐私闸门，机器人不得默认加。
- `promote-m1` 在缺少 `build_id`、`environment`、`device_alias`、`account_alias`、`initial_state`、`max_wait_seconds` 时输出 BLOCKED 信封；绑定齐全时才输出 `READY_FOR_M0_REVIEW`。
- `report-m1-gaps` 在存在未确认缺陷或未覆盖测试点时输出非空 `blocked_reason`，命令结果标记为 `BLOCKED`。
- 缺陷契约字段：`defect_id`、`category`（`known_bug|environment|tool|requirement_gap|unknown`）、`severity`（`low|medium|high|critical`）、`status`（`unconfirmed|confirmed`）、`public_safe`、`source_anchors[]`（含 `source_id/source_version/section_id/locator/section_sha256`）。锚点字段与 SHA-256 格式由 Python 侧强校验。

### 3.2 飞书机器人侧（`E:\lark-code-agent`）

- Node.js >= 22，零 npm 依赖，`node --test` 为唯一测试入口。
- 轮询主循环在 `src/index.js`；每条未读消息先交给需求协调器（`requirements.handleMessage`），未消费再进入提问/确认流程。
- 卡片回调按 `workflow` 命名空间路由，目前只认 `requirements`；未知命名空间直接丢弃。
- 所有子进程都走 `src/runner.js` 的 `run(cmd, args, { stdin, timeoutMs })`（参数转义、超时、整棵进程树终止）。
- `src/lark.js` 是唯一 `lark-cli` 出口，现有能力：回复、发卡片、更新卡片、拉消息、下载图片、查发送人；**尚无文档创建/更新/检索方法**。
- `src/tapd.js` 已有 `createBug`、`uploadImage`、`bugUrl`、`buildBugPayload`；`src/tapd-stories.js` 已有需求父子单写入。
- 配置由 `src/config.js` 的 `loadConfig` 归一化：`chatId`/`selfOpenId` 必填，`projects`、`tapd`、`requirements` 分别校验；缺省块直接关闭对应能力。
- 状态落在 `state/`，锁走 `src/lock.js`；需求流程已有可复用范式：ledger 持久化、卡片按钮服务端复核、`workflow → action 白名单 → 群 → 卡片 → 身份 → 版本 → 状态` 的校验顺序。

### 3.3 TAPD（上一轮已核实，写入前必须在测试 workspace 复验）

- 测试用例：`POST https://api.tapd.cn/tcases` 创建，返回 `data.Tcase.id`；`GET /tcases` 查询（`workspace_id` 必填，`name` 模糊匹配，分页 `page`/`limit`，`limit` 上限 200）；`GET /tcases/count` 计数；`POST /tcases` 带 `id` 为更新。
- 用例字段：`name`、`steps`、`precondition`、`expectation`、`type`（功能测试/性能测试/安全性测试/其他）、`priority`（高/中/低）、`status`（`normal|updating|abandon`）、`category_id`（用例目录，示例值为 `-1`）、`creator`。
- 缺陷：现有机器人已验证 `POST /bugs`、`GET /bugs`、`POST /files/upload_image` 可用；TAPD 没有删除缺陷接口。
- **已实测（2026-11-12，weapon 59180547）**：Bearer 令牌可创建（`POST /tcases` 返回 ID）、按名称查询（`GET /tcases`）与软废弃（`POST /tcases` + `status=abandon`）；验证用例 1159180547001000002 已置为 abandon。

### 3.4 飞书在线文档（上一轮已核实，需私测群实测）

- `lark-cli docs +create` 支持 Markdown 内容、指定文件夹或 Wiki 节点；`docs +update --command overwrite/append` 可整篇覆盖或追加；`docs +search` 可按关键词检索。
- 当前登录用户为蔡逸鹏，已具备 `docx:document:create`、`docx:document:write_only`、`drive:file:upload`。
- 文档必须以 **user 身份** 创建与更新，不能用 bot 身份，否则文档会落在机器人空间。
- **待实测**：创建 → 覆盖更新 → 检索找回的完整链路，以及创建超时后的重复检查。

## 4. 总体架构

```
飞书群消息 ──┐
卡片回调  ──┴─► src/index.js（轮询 / 事件路由）
                 ├─ requirements（既有，优先）
                 └─ m1（新增，workflow = "m1"）
                       │
                       ├─ src/m1-requests.js   协调器：权限、版本、闸门、工作槽
                       ├─ src/m1-cards.js      卡片与纯函数闸门
                       ├─ src/m1-store.js      分析台账与单分析产物
                       ├─ src/m1-bridge.js     Python CLI 唯一出口
                       ├─ src/m1-tapd-cases.js TAPD 测试用例
                       ├─ src/m1-tapd-defects.js TAPD 缺陷双向联动
                       ├─ src/m1-doc.js        飞书在线文档与项目台账
                       └─ src/m1-capabilities.js 完整性矩阵
                              │
              ┌───────────────┼────────────────┐
              ▼               ▼                ▼
   python -m ai_test_agent  TAPD OpenAPI   lark-cli docs
   （E:\Ai-Test-Agent）      （Bearer）      （user 身份）
```

**分层规则**

- `m1-bridge.js` 是 Node 侧调用 Python 的唯一出口；参数全部走 `runner.run`，禁止 shell 拼接；每次调用有超时，超时杀整棵进程树。
- `m1-requests.js` 是唯一决定「谁能按什么按钮、什么时候允许写」的地方；卡片只负责禁用按钮，服务端每次回调都重新校验。
- `m1-cards.js` 只导出纯函数：构建卡片、计算闸门、计算分页；与协调器共享同一份规则实现，避免按钮状态与写入判定漂移。
- `m1-tapd-*.js` 复用 `src/tapd.js` 的令牌读取、HTTP 出口与 `bugUrl`；不新建第二套 HTTP 客户端。
- `m1-doc.js` 复用 `src/lark.js`；文档调用只在 user 身份下执行。
- 所有重活（抽取、模型分析、TAPD 写、文档写）占用现有 `work-slot`；占用失败要明确回复「正在处理其他任务」，不静默排队。

**触发顺序**

- 文本消息：`requirements` 先判定（现有行为不变），未被消费再交给 `m1`；两者命令词不重叠。
- 卡片回调：`workflow === 'm1'` 时交给 `m1.enqueue(event)`；不认识的 workflow 仍然丢弃并记日志。
- 两条流程共用提问/建单主流程的锁与轮询游标，不新增第二个常驻进程。

## 5. 配置

新增顶层 `m1` 块，缺省即关闭。`loadConfig` 在 `normalizeRequirements` 之后调用 `normalizeM1`，因为 M1 引用已解析的 `projects`、`tapd` 与 `analyze`。

```json
{
  "m1": {
    "enabled": false,
    "allowedSenders": ["ou_xxxxxxxx"],
    "reviewers": ["ou_xxxxxxxx"],
    "python": {
      "executable": "python",
      "packageRoot": "E:/Ai-Test-Agent",
      "providerConfig": "C:/Users/<你>/.checkproblem/m1-provider.json",
      "timeoutSec": 300,
      "extractTimeoutSec": 120
    },
    "model": { "allow": false },
    "storeDir": "state/m1",
    "tapd": {
      "enabled": false,
      "workspaces": {
        "weapon": { "categoryId": -1, "type": "功能测试", "creator": "蔡逸鹏" }
      },
      "defectQuery": { "createdAfterDays": 30, "maxPages": 3 }
    },
    "doc": {
      "enabled": true,
      "folderToken": "",
      "ledgerTitle": "M1 分析台账"
    },
    "limits": {
      "maxDocumentBytes": 20971520,
      "maxCasesPerBatch": 50,
      "tapdCaseTimeoutSec": 15,
      "casePageSize": 5
    }
  }
}
```

**校验规则**

- `enabled=true` 时 `allowedSenders`、`reviewers` 必须是非空 `ou_` 列表；`python.packageRoot` 必须是绝对路径且目录存在；`python.providerConfig` 必须是绝对路径（文件在首次真实模型调用前才校验存在性）。
- `model.allow` 默认 false。为 false 时 `M1分析` 只执行抽取并回复「未授权模型分析，已生成抽取结果」，绝不带 `--allow-model`。
- `tapd.enabled=true` 要求顶层 `tapd.tokenFile` 与对应项目 `workspaceId` 存在；缺失时启动即报配置错误，不允许运行期才失败。
- `tapd.workspaces.<projectId>` 未配置时，该项目不出现用例/缺陷按钮，其他项目不受影响。
- `doc.enabled` 默认 true，但只有 `m1.enabled` 为真才生效；`folderToken` 为空时用 `my_library`（我的空间）。
- 关闭任一开关，相关按钮不渲染，M1 主流程仍可使用；关闭 `m1.enabled` 时模块完全不装配。

## 6. 触发、审核与状态机

### 6.1 触发命令与身份

| 命令 | 附件 | 允许人 | 行为 |
| --- | --- | --- | --- |
| `M1提取` | DOCX/Markdown | `allowedSenders` | 只抽取，不调模型；回复覆盖/缺口摘要与 manifest 线索 |
| `M1分析` | DOCX/Markdown | `allowedSenders`（`model.allow=false` 时降级为仅抽取） | 抽取 + 模型分析，产出 M1 草稿与摘要卡 |
| `M1规则分析` | 已抽取目录或 JSON | `reviewers` | 离线规则基线，不进入群审核主流程 |
| `M1导入` | 严格 M1 JSON | `reviewers` | 校验后进入同一审核队列 |
| `M1绑定 <analysis_id>` | handoff 绑定 JSON | `reviewers` | 重新生成 M0 handoff 信封 |

- 一条消息只处理一个文档；多个附件时要求选择，不默默取第一个。
- 文档支持 `.docx`、`.md`、`.txt`；超过 `limits.maxDocumentBytes` 直接拒绝。
- 飞书文档链接本期明确回复「暂不支持链接，请发原文件」。
- 同一群同一时间只允许一个 M1 分析占用工作槽；重复触发回复「已有 M1 分析在进行」。
- 触发后立即回一张「正在处理」卡，成功/失败都更新同一张卡，不刷屏。

### 6.2 分析流程

1. 下载附件到 `state/m1/<analysis_id>/source/`，计算 SHA-256 指纹；原始文件不离开本机。
2. 调 `extract-document-m1`，产物落在 `state/m1/<analysis_id>/extract/`；失败则 `extract_failed`，卡片显示固定错误码，不回显模型/工具原文。
3. 若 `model.allow=true` 且发起人有权限，调 `analyze-document-m1 --allow-model`；否则停在这里，摘要卡显示「仅抽取」。
4. 校验产出 JSON 可解析，并取出 M1 返回的 `analysis_id` 记入 ledger；该 `analysis_id` 已存在时复用既有分析与文档，不重复建档。
5. 建飞书在线文档（见 §9），回填 `docToken/docUrl`；文档失败不阻塞流程，只在卡片标注「文档未同步」。
6. 发摘要卡：文件、指纹、模型/提供者、耗时、需求/风险/测试点/用例数、覆盖缺口、开放问题、当前状态。

### 6.3 卡片与按钮

| 卡片 | 按钮 | 可用条件 |
| --- | --- | --- |
| 分析摘要 | `[用例列表]` `[审核概况]` `[导出报告]` `[缺口报告]` `[M0交接]` `[打开文档]` | 草稿完成且未被取消 |
| 用例列表（分页，每页 5） | `[上一页]` `[下一页]` `[详情]` `[返回]` | 同上 |
| 单用例详情 | `[通过]` `[打回]` `[拒绝]` `[返回列表]` | 审核人且用例为 `pending` 或 `changes_requested` |
| 结果登记 | 每个断言一个 PASS/FAIL/BLOCKED 选择 + 实际结果输入 + 证据消息 ID + `[提交结果]` | 审核人/发起人，且用例已存在 |
| 缺口报告 | `[同步 TAPD 缺陷]` `[重新生成]` `[导出缺口 JSON]` | 审核/登记有进展 |
| TAPD 用例确认 | `[确认创建 N 条]` `[取消]` | 有用例通过审核且 `tapd.enabled` |
| TAPD 缺陷候选 | 每条 `[确认关联]` `[排除]` | 已拉取候选 |
| 完成态 | `[打开文档]` `[打开 TAPD 用例]` `[打开 TAPD 缺陷]` `[核对]` | 对应写入已完成或 `unknown` |

- 卡片按钮只做禁用与展示；伪造、过期、跨群回调仍在服务端被拒绝。
- 打回/拒绝必须带 comment（非空，≤500 字）；通过可不填。
- 卡片体积沿用现有上限（30KB），列表分页按字节再裁剪。

### 6.4 分析状态机

`analysis.status` 只由协调器写，按以下顺序迁移：

```
created → extracting → extracted → analyzing → drafted
             └→ extract_failed        └→ analysis_failed
drafted → reviewing → review_closed
review_closed → recording → result_recorded
result_recorded → gap_ready | gap_blocked
any → handoff_blocked | handoff_ready（显式按钮，不自动）
```

- 单个用例状态：`pending → approved | changes_requested | rejected`；`changes_requested` 可再次审核。
- 只有 `approved` 用例进入 TAPD 用例创建与缺口统计的「已审核」集合。
- 状态迁移带 `revision` 自增；旧 revision 的按钮回调一律拒绝并刷新卡片。

### 6.5 权限与篡改防护

每次卡片回调按固定顺序校验，任一失败即拒绝：

1. workflow 是否为 `m1`；
2. action 是否在白名单；
3. 事件所在群是否等于分析创建群；
4. 卡片消息 ID 与 `analysis_id` 是否匹配；
5. 操作人是否在 `allowedSenders`/`reviewers`（按动作区分）；
6. `revision` 是否等于当前值；
7. 当前 `analysis.status` 是否允许该动作。

- 身份比较使用 open_id 精确匹配，不依据 open_id 形状或显示名。
- 模型输出、文档内容、TAPD 返回文本都不能决定人、项目、workspace 或权限。

### 6.6 结果登记

- 逐断言登记，不提供「整案通过」的快捷方式。
- 卡片先展示断言清单与填写格式，审核人在卡片线程内回复（不依赖卡片表单回调）：

  ```
  1 PASS 实际表现
  2 FAIL 实际表现
  证据：om_xxx, om_yyy
  ```

  整体阻塞时首行写 `BLOCKED 阻塞原因`，其余断言自动记为 BLOCKED。
- 每条断言必须覆盖且只出现一次；`PASS` 要求全部断言 PASS，`FAIL` 要求至少一条 FAIL，混合 BLOCKED 且无 FAIL 时要求改用 BLOCKED 形式。
- `PASS`/`FAIL` 必须提供飞书证据 message_id（`om_…`），且该用例必须已 `APPROVED`；`BLOCKED` 必须提供原因，可在未通过审核时登记。
- 解析失败只回复固定错误码（`M1_RESULT_*`），保留登记提示，允许重新回复。
- 结果通过 `record-m1-result` 追加到分析的 `result_history`，台账状态记为 `result_recorded`；之后仍可继续审核其他用例。

### 6.7 缺口报告与导出

- `[缺口报告]` 调 `report-m1-gaps`，得到 `status: PASS|BLOCKED` 与 `blocked_reason`；BLOCKED 时卡片逐条列出原因。
- `[导出报告]` 生成 `report.md`、`cases.csv`、`coverage.json`、`gap.json`、`handoff.json` 到分析目录，并作为飞书文件回复；不上传 `source/`、`document-manifest.json`、`model-output.json` 和原图。
- 导出只在群内，不写 TAPD、不写文档正文以外的系统。

### 6.8 M0 handoff

- `[M0交接]` 调 `promote-m1`：当前 CLI 不接收 bindings，因此首版只导出 BLOCKED 信封，并列出 `unresolved_bindings`。
- `READY_FOR_M0_REVIEW` 与 `M1绑定` 命令待 CLI 暴露 `--bindings/--registry` 后再接入；在此之前不伪造绑定。
- 机器人不执行 M0、不下载/安装包、不操作设备；handoff 只是 JSON 信封 + 摘要卡。
- 绑定字段将来只来自 `M1绑定` 的管理员提交，不经模型生成。

## 7. TAPD 测试用例联动

### 7.1 触发与确认

- 审核完成后，摘要卡出现 `[创建 TAPD 用例]`；不自动创建。
- 按下后进入确认卡，逐项展示：目标项目、workspaceId、`category_id`、`type`、待创建用例数、跳过用例数（未通过审核）、批次上限。
- 只有点 `[确认创建 N 条]` 才写入；取消或旧 revision 直接失效。
- 目标项目取自分析创建时选择的项目；workspace 与字段来自配置，文档/模型不能指定。

### 7.2 字段映射

| M1 用例字段 | TAPD 字段 | 规则 |
| --- | --- | --- |
| `title` | `name` | `[项目名] <title>（<case_id>）`，按 TAPD 限制截断到 100 字 |
| `preconditions` | `precondition` | 逐条换行；无前置写「无」 |
| `steps` | `steps` | 首行写幂等标记 `[M1:<analysis_id>:<case_id>]`，其后编号步骤 |
| `assertions[].description` + `expected` | `expectation` | 每条 `描述：预期`，逐行 |
| `priority` P0/P1/P2 | `priority` | P0→高、P1→中、P2→低；可按项目 `priorityMap` 覆盖 |
| `category` normal/boundary/exception | `type` | 默认「功能测试」，可按项目 `typeMap` 覆盖 |
| 固定 | `status` | `normal` |
| 配置 | `category_id` | 项目配置值；未配置则不传，由 TAPD 默认 |
| 配置 | `creator` | 项目配置的测试人员；未配置则不传 |

### 7.3 幂等与失败

> 实现说明：TAPD 测试用例详情页 URL 尚未核实，当前台账与卡片只记录用例 ID；链接待真实环境确认后再补。

- 写入前先 `GET /tcases?workspace_id=<id>&name=<完整 name>`，逐条比对 `name` 与 `steps` 中的标记；命中则复用 ID，不重复创建。
- 本地 ledger 先写 `sending` 再发请求：成功 `done`；明确 `status:0` 拒绝为 `failed`；超时/网络/5xx/非 JSON 为 `unknown`。**`unknown` 不自动重试**，卡片提供 `[核对]` 重新查询。
- 批量逐个创建，单次超时 `limits.tapdCaseTimeoutSec`（默认 15 秒），批次上限 `limits.maxCasesPerBatch`（默认 50）。
- 遇 `unknown` 立即停止，展示已成功/未确认清单；恢复后 `[核对]` 逐条对账，不重发。
- TAPD 用例没有删除接口；自测产生的用例用 `status=abandon` 软废弃，错误内容只能人工在页面处理。
- 只有 `approved` 且 `approved=true` 的用例参与；`changes_requested`/`rejected` 在确认卡中列为跳过。

## 8. TAPD 缺陷联动

### 8.1 M1 FAIL → TAPD 缺陷（显式按钮）

- 只有已登记且最新结果为 `FAIL` 的结果卡出现 `[提交 TAPD 缺陷]`；不自动建单。
- 标题：`[项目名] <用例标题> 失败：<首个失败断言描述>`，≤100 字。
- 描述固定分节：用例、来源章节、需求、风险、测试点、前置、步骤、预期、实际、证据（飞书 message_id + 截图张数）、审核人、`analysis_id`、provenance；全部 HTML 转义。
- 严重度映射：`critical/high/medium/low` → `fatal/serious/normal/prompt`，可按项目覆盖；其余字段复用现有 `tapd.workspaces[].fields`。
- 证据截图：复用 `uploadImage` 上传并嵌入描述；上传失败不阻断建单，描述保留 message_id 与截图张数。
- 幂等：每条结果只允许一张缺陷单。ledger 先写 `submitting`，成功回填 `bugId + url`；超时/网络记 `unknown` 且禁止自动重发，提供 `[核对]`；描述内写 `M1RESULT:<analysis_id>:<case_id>:<result_digest>` 便于人工核对。
- TAPD 没有删除缺陷接口；误提只在页面处理。

### 8.2 TAPD 缺陷 → 缺口报告（人工确认关联）

- 缺口报告前，`[同步 TAPD 缺陷]` 按配置条件拉取：workspace、`createdAfterDays`、`maxPages`；不按模型建议扩大范围。
- 候选统一映射为 M1 缺陷契约：`defect_id=tapd-<workspace>-<bugId>`、`category=unknown`、`status=unconfirmed`、`public_safe=false`、`source_anchors=[]`；严重度按 §8.1 反向映射。
- 预期/实际/复现步骤优先从缺陷描述的【预期结果】【实际结果】【操作步骤】分节解析；缺失时写「未在 TAPD 中单独记录」，不臆造。
- 候选卡逐条 `[确认关联]` / `[排除]`。确认时由人选择：
  - M1 分析中的来源章节；
  - 缺陷类别（默认 `known_bug`，可选 `environment/tool/requirement_gap/unknown`）；
  - 是否公开安全（`public_safe`）。
- 服务端用分析里的 `source_id/source_version/section_id/locator/section_sha256` 生成锚点，调 M1 校验后落盘；锚点无效则拒绝确认。
- 只有 `known_bug + confirmed + public_safe=true + 锚点有效` 才进入 `m0_defect_ids`；未确认候选不传入报告，避免无意义触发 `unconfirmed_defects` 阻塞。
- **程序不得自动把 TAPD 缺陷升级为 `known_bug`**；类别与锚点只能由人决定。

## 9. 飞书在线文档留存

### 9.1 归属与位置

- 以登录用户（蔡逸鹏）身份创建，落在用户本人的飞书 Drive；`m1.doc.folderToken` 指定目标文件夹，未配置时用「我的空间」。
- 每次 M1 分析一篇文档：标题 `M1 需求分析｜<文件名>｜<analysis_id 后 16 位>`，正文顶部写唯一标记 `M1:<analysis_id>`。标题带短 id 是因为 `docs +search` 只匹配标题，便于创建结果未知时找回。
- 另维护一篇《M1 分析台账｜<项目>》索引文档，汇总该项目的 `analysis_id`、状态、用例数、TAPD 链接、详情文档链接。

### 9.2 文档内容（一篇文档随流程更新）

1. 元信息：`analysis_id`、来源文件指纹、模型/提供者/协议版本、耗时、当前状态；
2. 需求、风险、测试点表格；
3. 用例明细：类别、优先级、前置、步骤、断言、未知值、来源锚点、审核状态、审核意见；
4. 覆盖与缺口、开放问题；
5. 人工审核历史（审核人、decision、comment、时间）；
6. 结果登记历史（逐断言 PASS/FAIL/BLOCKED、实际结果、证据消息 ID）；
7. 缺口报告摘要与 `blocked_reason`；
8. TAPD 测试用例表（ID、链接、状态）与缺陷表（ID、链接、状态）；
9. M0 handoff 状态与信封路径；
10. 页脚：provenance、生成时间、「蔡龙 M1 自动维护」。

### 9.3 创建与更新

- 分析草稿完成即创建文档并回填 `docToken/docUrl`，摘要卡出现 `[打开文档]`（open_url）。
- 审核、结果登记、缺口报告、TAPD 建用例/建缺陷每个里程碑后，用最新数据重建 Markdown 并 `docs +update --command overwrite`。
- 文档头注明「自动维护，勿直接编辑正文；批注请用评论」。
- 创建成功但更新失败：保留旧版本，卡片标「文档未同步」，下次里程碑重试，不重复建文档。
- 创建结果未知（超时/网络）：ledger 记 `doc.status=unknown`，不自动重试；用 `docs +search` 按唯一标题/标记找回后接管；找不到则提示人工核对，禁止再建第二篇。
- 文档写入失败不阻塞 M1 主流程，只影响留存并在卡片提示。

### 9.4 权限与隐私

- 只用 user 身份创建/更新，不使用 bot 身份。
- 只上传分析产物（需求/风险/测试点/用例/审核/结果/缺口/TAPD 链接）；`source/`、`document-manifest.json`、`model-output.json`、原文档与原始图片不上传。
- 来源统一用 `section_id/locator/hash` 引用，不贴原文。
- 文档中不留 TAPD 令牌、模型 API Key、本机绝对路径。

## 10. M1 完整性矩阵

代码内维护 `M1_CAPABILITIES` 表（`src/m1-capabilities.js`），每行包含：能力 ID、CLI 子命令、机器人入口、卡片动作、测试文件。测试断言每个 M1 CLI 子命令都有机器人入口，避免「接了但没通」。

| M1 能力 | 机器人入口 | 完整性要求 |
| --- | --- | --- |
| `extract-document-m1` | `M1提取` + 文件 | 只抽取不调模型；返回覆盖/缺口摘要与 manifest 线索 |
| `analyze-document-m1` | `M1分析` + 文件 | 主流程；`--allow-model` 仅在 `model.allow=true` 且授权人触发 |
| `analyze-m1` | 管理命令 `M1规则分析` | 离线对照/诊断，不进入群审核主流程 |
| `import-m1` | 管理命令 `M1导入` + JSON | 严格导入，进入同一审核队列 |
| `review-m1` | 卡片 `[通过]/[打回]/[拒绝]` | 支持 reviewer/decision/comment 与 review history |
| `record-m1-result` | 卡片结果登记 | 逐断言 PASS/FAIL/BLOCKED + 实际结果 + 证据 ID |
| `report-m1-gaps` | 卡片 `[缺口报告]` | 已审核/已登记 + 已确认缺陷；输出摘要与 JSON |
| `promote-m1` | 卡片 `[M0交接]` + 管理命令 `M1绑定` | 默认导出 BLOCKED；绑定齐全时 `READY_FOR_M0_REVIEW`；不执行 M0 |
| 产物导出 | 卡片 `[导出报告]` | `report.md`/`cases.csv`/`coverage.json`/`gap.json`/`handoff.json`；source/manifest/原文不发群 |
| TAPD 测试用例 | `[创建 TAPD 用例]` | 见 §7 |
| TAPD 缺陷 | `[提交 TAPD 缺陷]` / `[同步 TAPD 缺陷]` | 见 §8 |
| 飞书文档留存 | 自动 | 见 §9；创建/更新/找回均幂等 |

## 11. 存储与幂等

### 11.1 目录结构

```
state/m1/
  ledger.json                    # 分析索引，唯一写入口，临时文件 + 重命名
  <run_id>/
    source/                      # 原始附件，仅本机
    extract/                     # extract-document-m1 产物
    analysis.json                # 当前 M1 分析
    review.json                  # 审核历史（追加）
    results.json                 # 结果登记（追加）
    gap-report.json
    handoff.json
    tapd.json                    # 用例/缺陷逐条状态
    doc.json                     # 文档 token/url/状态
    export/                      # 导出产物
```

- `run_id` 是本地 UUID，用于还没有 M1 产物时的目录归属；`analysis_id` **由 M1 计算**，是「来源内容 SHA-256 + 分析器 ID + 分析器版本」的稳定哈希，不是本地流水号。
- 同一份文档用同一分析器版本重复触发，会得到相同 `analysis_id`：ledger 命中时复用既有分析与文档，不重复建档、不重复建 TAPD 用例。
- 分析器版本变化会产生新的 `analysis_id`，旧分析保留，作为不同版本分别审核与留存。
- ledger 只存索引与状态（`run_id`、`analysis_id`、群、消息、发起人、项目、状态、revision、文档链接、TAPD 计数、时间戳），不存正文与模型输出。
- 所有写入原子化：先写临时文件再 rename；并发由单实例锁 + 工作槽串行化。

### 11.2 幂等键

| 写入 | 幂等键 | 冲突处理 |
| --- | --- | --- |
| TAPD 测试用例 | `name` + `steps` 首行 `[M1:<analysis_id>:<case_id>]` | 命中则复用 ID，不重复创建 |
| TAPD 缺陷 | `M1RESULT:<analysis_id>:<case_id>:<result_digest>` | 每条结果只建一张；`unknown` 期间禁止重发 |
| 飞书文档 | 正文顶部 `M1:<analysis_id>` + 固定标题 | 按标题/标记找回，不建第二篇 |
| 台账文档 | 固定标题《M1 分析台账｜<项目>》 | 已存在则更新，不重建 |

`result_digest` 由用例 ID、结果状态、实际结果和断言结果排序后计算 SHA-256，保证同一条结果重复点击不会产生第二张缺陷单。

## 12. 失败与恢复

- **未知即未知**：TAPD 与文档写入的超时/网络/5xx 一律记 `unknown`，不自动重试；只有明确 `status:0` 拒绝才记 `failed`。
- **崩溃恢复**：启动时 `flush()` 一次。`sending` 的用例/缺陷交给只读对账流程重新查询；若请求从未发出（无批开始时间戳、无条目），释放为可重试状态，而不是永久卡死。
- **Python 超时**：`runner.run` 超时后杀整棵进程树，分析标记 `analysis_failed`，保留已抽取产物供重试。
- **模型失败**：只把固定错误码写进 ledger 和卡片，不回显模型/HTTP 原文，避免泄露密钥与远端内容。
- **卡片更新失败**：不重发建单/文档请求；下次刷新卡片时重新读取 ledger 渲染。
- **重复分析**：同一消息重复点击触发只创建一次分析；重复命令回复既有 `analysis_id`。
- **停机**：M1 运行中停机不自动续跑；重启后在原卡片标注「上次分析中断，请重新发起」。

## 13. 安全与隐私

- 子进程只经 `runner.run`，不做 shell 拼接；文件路径与命令参数全部作为独立 argv。
- TAPD 令牌继续从仓库外文件读取，只进 `Authorization` 头；错误只带 HTTP 状态与 TAPD `info`。
- 模型分析是显式闸门：`model.allow` + `--allow-model` 双重条件，缺一不发文档内容。
- 群卡片与导出只含分析产物；原始文档、图片、manifest、模型原始输出不外发。
- 飞书文档只用 user 身份，避免进入机器人空间；文档内容做 Markdown 转义，防止模型输出注入表格结构。
- 人员、项目、workspace、TAPD 字段全部来自服务端配置，模型输出无决定权。

## 14. 验收与测试

### 14.1 Node 单元测试（`node --test`）

| 模块 | 必须覆盖 |
| --- | --- |
| `m1-config` | 缺省关闭；缺字段报错；路径校验；关闭 TAPD 不影响主流程 |
| `m1-bridge` | 参数映射到每个子命令；超时杀进程树；非 JSON 输出归为固定错误码 |
| `m1-store` | 原子写；`run_id` 唯一；revision 递增；同 `analysis_id` 复用；崩溃恢复释放 `sending` |
| `m1-cards` | 按钮闸门与 §6.5 顺序一致；分页字节裁剪；旧 revision 禁用 |
| `m1-requests` | 伪造/跨群/陌生身份/过期卡片全部拒绝；工作槽占用提示；重复命令复用分析 |
| `m1-tapd-cases` | 字段映射；幂等命中复用；`unknown` 停止；批次上限 |
| `m1-tapd-defects` | 标题/描述/严重度映射；同一结果只建一张；`unknown` 禁止重发；候选确认规则 |
| `m1-doc` | Markdown 渲染；创建未知后按标记找回；更新失败不回滚主流程；不重复建文档 |
| `m1-capabilities` | 每个 M1 CLI 子命令都有入口与测试映射 |

### 14.2 Python 与桥接

- 运行 `E:\Ai-Test-Agent` 现有全部测试，不允许修改其断言来适配机器人。
- 新增桥接契约测试：机器人实际调用 `extract-document-m1`/`analyze-m1`/`import-m1`/`review-m1`/`record-m1-result`/`report-m1-gaps`/`promote-m1` 各一次，校验输出可被 Node 解析。

### 14.3 真实环境实测（先在测试 workspace / 私测群）

1. **TAPD Bearer 兼容**：`POST /tcases` 创建 → `GET /tcases` 查询 → `POST /tcases` 置 `abandon`；`GET /bugs` → `POST /bugs` → 页面确认；全程使用真实令牌。失败则不启用 `tapd.enabled`。
2. **飞书文档**：创建 → 覆盖更新 → `docs +search` 找回 → 删除测试文档；确认落在指定文件夹、user 身份、无重复。
3. **卡片表单**：结果登记卡若采用表单组件，先在私测群验证 `form_value` 回调可解析；不通过则退回「逐断言按钮 + 文本回复」方案并在本节记录。
4. **私测群 E2E**：发真实 DOCX → 抽取 → 分析 → 审核 → 登记 → 缺口 → TAPD 用例/缺陷 → 文档同步 → 导出 → handoff。全程只用一个测试项目。

### 14.4 回归与回滚

- 现有 `npm test` 必须全绿，既有「蔡龙提问 → 确认 → 分析 → TAPD 建单」链路逐项手动回归。
- 生产配置不改；M1 只在测试配置下启用。
- 回滚：`m1.enabled=false` 即回到现状；分支不合并零影响。

## 15. 实施顺序

| 步骤 | 内容 | 完成标志 |
| --- | --- | --- |
| 1 | `m1-config` + `m1-store` + `m1-bridge` + `m1-capabilities` | 单测全绿，可手工跑通抽取/分析 CLI |
| 2 | `index.js` 路由 + 触发命令 + 仅抽取卡 | 群里发 DOCX 能收到抽取摘要 |
| 3 | `m1-cards` + `m1-requests` + 审核 + 结果登记 | 逐用例审核与登记闭环 |
| 4 | 缺口报告 + 导出 + M0 handoff | `report-m1-gaps`/`promote-m1` 结果可展示、可导出 |
| 5 | 飞书文档留存 + 台账 | 私测群文档创建/更新/找回通过 |
| 6 | TAPD 测试用例 | 测试 workspace 创建/查询/软废弃通过 |
| 7 | TAPD 缺陷双向联动 | 测试 workspace 建单/查询/候选确认通过 |
| 8 | 私测 E2E + runbook + 文档 | 全链路通过，提交审阅后合并 |

每一步完成后先自检（单测 + 手工验证），再进入下一步；不一次性铺开全部模块。

## 16. 边界与二期

**本轮明确不做**

- M0 真实执行（设备、装包、点击、截图）；
- TAPD 测试计划创建、用例执行记录回写；
- TAPD 缺陷自动状态流转、自动指派、自动关闭；
- 飞书文档链接作为分析输入；
- 多文档批量分析与文档增量同步；
- 每条用例单独建一篇飞书文档（当前为每分析一篇）。

**二期候选**

- 文档链接输入与 Wiki 解析；
- TAPD 用例目录自动创建与测试计划分配；
- 结果登记卡的历史对比视图；
- 按项目模板定制分析提示词。

## 附录 A：实施前必须实测项

| 项 | 方法 | 不通过的处置 |
| --- | --- | --- |
| TAPD Bearer 调 `/tcases` | 测试 workspace 创建→查询→abandon | 不启用 TAPD 用例功能 |
| `docs +create/update/search` | 私测群创建、覆盖、检索 | 关闭 `doc.enabled`，其余功能不受影响 |
| 线程回复识别 | 私测群对卡片回复一次结果/审核意见 | 若 `parent_id` 不匹配，改为按引用消息 id 解析 |
| 缺陷自定义字段 | 测试 workspace 建一张缺陷 | 缺失字段留空，不猜值 |

## 附录 B：术语

- **M1**：设备无关的需求分析与用例生成阶段。
- **M0 handoff**：交给 M0 执行层的信封，本轮只生成、不执行。
- **blocked_reason**：缺口报告判定无法交付的原因；非空即 BLOCKED。
- **unknown**：写入结果未知（超时/网络），必须人工核对，禁止自动重试。
