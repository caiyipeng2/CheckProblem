# CheckProblem 运行手册

本手册写给需要让服务持续运行的人。服务以登录用户本人的飞书身份（`lark-cli api … --as user`）默认每 15 秒轮询一个群：消息正文含「蔡龙」或被 @蔡龙 时，服务回复该消息请群成员确认；任意成员在确认窗口（默认 10 分钟）内回复「确认」后，服务对 `repo.dir` 做一次 `git fetch`、按问题关键词本地检索、再交给模型分析，把五段式诊断（【结论】【复现】【定位】【依据】【建议】）回复到原消息；回复「取消」则放弃。落款为 `—— 蔡龙自动分析 · <分支>@<sha>[+未提交数] · 由 <确认人> 确认`，例如 `feature/Medal-Challenge@b7540c6+22`。同一时间只处理一个任务。查询完成的卡片上还可以一键提交 TAPD 缺陷单，见「提 TAPD 缺陷单」。

## 前置检查

逐项确认后再启动：

- `node -v`：输出应为 `v22` 或更高。服务是 ESM、无 npm 第三方依赖，但 `package.json` 要求 Node >= 22。
- `lark-cli auth status`：当前身份应为 `user`，且该账号是目标群成员、能读消息和发消息。服务所有飞书调用都固定 `--as user`；只有 app/bot 身份不够（app 也不在群里）。
- `codex --version`：能打印版本即可。再确认 `codex exec` 在该 Windows 用户下可用（登录态、网络、模型配额）。
- `git --version`：服务直接调用系统 `git` 做 fetch（`copy` 模式）或 clone / fetch / reset / clean（`clone` 模式）。
- `repo.dir`：当前部署是服务专用副本 `repo/Idle_Outpost`（`repo.mode` = `clone`），每轮分析前 `fetch` → `reset --hard origin/master` → `clean -fd`，**一律基于最新远端代码**；本地改动不会被保留。目录不存在时会从 `repo.url` clone（约 4 GB，30 分钟预算）。若要让服务改读某个工作副本，把 `repo.mode` 改成 `copy`（只 fetch，不动工作区）。
- `config.json`：`chatId`、`selfOpenId` 必填；首次 clone 还需要 `repo.url`；`repo.dir` 必须可写。缺 `chatId` / `selfOpenId` 时进程加载配置就会报错，不会启动。
- 首次启动（还没有状态文件时）只处理启动之后的新消息：游标在启动时播种为当前时间，启动前的群历史不会被分析。

## 启动与停止

以下命令默认在 `E:\lark-code-agent` 下执行；用绝对路径启动也可以。默认配置始终是仓库根目录的 `config.json`（由脚本位置决定，不受当前工作目录影响）。启动后应看到 `starting (once=false, dryRun=false, chat=oc_...)`，随后约每 15 秒轮询一次，正常轮询不写日志。

常驻运行：

```bash
node bin/checkproblem.js
```

单轮运行：

```bash
node bin/checkproblem.js --once
```

只跑一轮就退出。正常退出码为 0——注意**单轮内的 tick 失败（网络、超时等）也只写日志，退出码仍是 0**，要确认这一轮是否真的成功得看日志；缺 scope 或启动期致命错误才是 1。若这一轮发现了触发消息，服务会发出确认提示并把 `awaiting` 任务写进 `state/state.json` 后退出——要完成「确认 → 分析」，需要常驻进程继续处理，或在成员回复「确认」后再执行一次 `--once`。

试运行：

```bash
node bin/checkproblem.js --once --dry-run
```

会真实调用飞书读取当前页消息，但所有回复和发消息都被拦下，只在日志里写 `[dry-run] reply …` / `[dry-run] send …`，不会发到群里。注意它仍有副作用：会推进 `state/state.json` 的游标；如果这一轮遇到触发词，还会留下一个 `awaiting` 任务。用它验证完连通性后，正式启动前建议停服并删除 `state/state.json`，否则这些消息会被当成已处理；那个残留任务在正式启动后还可能补发超时通知，或被群里的「确认」直接触发。

指定另一份配置：

```bash
node bin/checkproblem.js --config D:\path\config.local.json
```

`--config` 的相对路径按当前工作目录解析。`state/`、`logs/` 以及相对的 `repo.dir` 都相对于**配置文件所在目录**解析，不跟代码目录走。

停止：

- 前台运行时按 Ctrl+C，或直接关闭终端窗口；也可以在任务管理器里结束对应的 `node.exe`（先确认命令行是 `bin/checkproblem.js`，不要误杀其他 node 进程）。
- 分析进行中被停掉，下次启动会向原消息回复 `上次分析中断，请重新发起`，不会自动重试。
- 同一时间只允许一个实例：启动时会在 `state/checkproblem.lock` 写自己的 pid，已有一个存活实例时新进程直接报 `another instance is already running (pid N)` 并以退出码 1 结束。异常退出留下的锁会按 pid 自动接管，不需要手工删除。

## 状态与日志

运行文件默认在 `config.json` 所在目录下，不存在会自动创建：

- `logs/app-YYYY-MM-DD.log`：每个事件一行，格式为 `ISO 时间 [级别] [模块] 消息`，同时回显到控制台。文件名日期取 **UTC**，北京时间为早上 08:00 切换文件。正常轮询不写日志，只记录启动、克隆/同步、等待确认、确认人、分析送达、超时、取消、失败、崩溃恢复等事件。启动时会自动删除 14 天前的 `app-*.log`；`logs/jobs/` 下的文件不会自动清理，需要人工归档。
- `logs/jobs/<message_id>.md`：只有在回复超过 `maxReplyChars` 被裁剪时才写，内容是未裁剪的完整分析（含落款）。文件名是被触发的那条消息的 `message_id`。回复本身没被裁剪时不会有这个文件。
- `state/state.json`：轮询游标 `lastSeen`（`createTimeMs` + `messageId`）和当前任务 `job`（`null`，或 `awaiting` / `running`，含触发消息、问题、上下文、过期时间、确认人）。写入采用临时文件 + 重命名。文件缺失或损坏时会在启动时重新播种为「当前时间」，即忽略历史消息。

内置的时间预算和固定上限：

| 项目 | 值 | 说明 |
|---|---|---|
| 轮询间隔 | 15 秒 | `pollIntervalSec`；主循环是串行的（`await` 上一轮再睡 15 秒），轮询不会重叠。分析进行期间不轮询，直到该轮结束 |
| 确认窗口 | 600 秒 | `confirmTimeoutSec`；超时后回复 `查询请求已超时，如需分析请重新发起。` |
| 子进程默认超时 | 120 秒 | 未单独指定预算的调用：lark-cli 读写、git reset/clean/rev-parse、通讯录查询 |
| git clone / fetch | 1800 秒 | 网络操作，超时按失败处理 |
| 本地预检索 | 60 秒 | 单遍 `git grep`，命中文件取前 8 个、摘要 ≤6000 字符；失败不影响分析 |
| chat 引擎 | 120 秒 | `analyze.attempts[0]`（`deepseek-flash`，公司网关）；单轮请求，实测约 8 秒。取不到 key 时直接跳过 |
| codex 快档 | 240 秒 | `analyze.attempts[1]`（`codex-fast`，low 推理）；与 chat 引擎竞争首选，实测在本仓库上不稳定，失败时不会拖累已胜出的引擎 |
| codex 深档 | 600 秒 | `analyze.attempts[2]`（`codex-deep`）；两个快引擎都失败才启动 |
| 消息页大小 | 50 条 | 固定值，不翻页 |
| 回复长度 | 4000 字符 | `maxReplyChars`，包含落款 |

## 常见故障

先看 `logs/app-*.log` 最后几行。分析失败时，失败卡片与「分析失败：…」提示都会在发送后立即撤回；完整原因只在日志的 `analysis failed for <message_id>: …` 一行。下表按这条日志定位。

| 现象 | 原因 | 处理 |
|---|---|---|
| 进程退出，退出码 1；日志出现 `missing scopes: … — run lark-cli auth login --scope "<scope>"` | 用户身份缺少某个 API scope（首次部署、换租户、授权被撤销）。缺 scope 无法靠重试恢复，服务会主动退出而不是空转 | 按日志列出的 scope 逐个补授权：`lark-cli auth login --scope "<scope>"`，然后重启服务 |
| 日志持续出现 `tick failed (N in a row): …`，错误信息为 token 无效/过期、鉴权失败一类 | 用户 access token 过期或被撤销。服务不会自己重新登录，只会每轮记一条失败；连续 5 次会额外打一行告警 | 重新执行 `lark-cli auth login`（必要时带上原有 scope），观察下一轮日志；仍失败再重启服务 |
| 群里有新消息但服务毫无反应，日志只有启动行或没有新事件 | `config.json` 的 `chatId` 不是目标群；`triggerKeyword` 与消息里的写法不一致；或游标已经越过这条消息（服务停机期间收到的、且仍在新一页里的消息会在重启后被处理；超出最新 50 条的旧消息则看不到） | 核对 `chatId` 和 `triggerKeyword`；把消息时间与 `state/state.json` 的 `lastSeen.createTimeMs` 对比；停服删除 `state/state.json` 后重启（游标重置为启动时刻），再发一条含触发词的新消息 |
| 群回复 `分析失败：not a git repository: …` | `repo.dir` 指错了，或该目录还初始化 git | 核对 `config.json` 的 `repo.dir`；`copy` 模式只接受已存在的 git 工作副本 |
| 群回复 `分析失败：git fetch failed: …`（`clone` 模式） | 访问仓库失败、磁盘不足或凭据失效 | 检查网络、磁盘、`repo.url` 与 git 凭据；仓库约 4 GB，预算 30 分钟 |
| 群回复 `分析失败：所有分析引擎都失败：codex-fast: 超时（240 秒）；codex-deep: …` | 所有引擎都没能在各自预算内给出答案 | 原任务已结束，重新发起即可。频繁失败可调大 `analyze.attempts` 里的 `timeoutSec`，或换更快的模型；同时检查 codex 登录态、网络与模型配额。分析是只读的，重跑没有副作用 |
| 日志出现 `search failed: …`，但分析照常返回 | 本地 `git grep` 失败（仓库损坏、路径不对等） | 不必处理：模型会在没有线索的情况下自行检索，只是更慢、定位精度更低。反复出现且分析变慢时再查 |
| 群回复其它 `分析失败：…` | git reset/clean 失败、codex 非零退出或空输出、回复消息失败等 | 按日志中 `analysis failed for <message_id>: …` 的完整错误处理；修好后重新发触发消息（原触发消息已标记为已读，不会自动重来） |
| 任务卡住：`state/state.json` 里的 `job` 一直不为 `null`，或需要强制复位 | 进程被强杀/崩溃留下 `running` 任务；或状态文件被外部异常修改 | 先停服。普通崩溃残留直接重启即可：首轮会向原消息回复 `上次分析中断，请重新发起` 并清空 `running`。若仍卡住，删除 `state/state.json` 再启动。删除会重置游标到启动时刻：历史消息和停机期间的消息都不会重放，也不会补发中断提示，需要处理就重新发一条触发消息 |

## 修改监听群与触发词

配置在启动时读取一次，改完必须重启。`config.json` 各项及真实默认值：

| 键 | 默认值 | 说明 |
|---|---|---|
| `chatId` | 无默认，必填 | 监听群 ID（`oc_…`） |
| `selfOpenId` | 无默认，必填 | 服务账号的 open_id（`ou_…`）；该账号自己发的消息不参与触发。必须与 `lark-cli` 登录账号一致，否则服务可能把自己带「蔡龙」的回复当成新提问 |
| `triggerKeyword` | `"蔡龙"` | 正文包含该词，或 @ 提及的显示名包含该词即触发；空字符串等于关闭触发 |
| `confirmTimeoutSec` | `600` | 确认窗口，秒 |
| `pollIntervalSec` | `15` | 轮询间隔，秒 |
| `contextMessages` | `5` | 随问题一起交给 codex 的前置消息条数（同一页内，每条截 200 字） |
| `maxReplyChars` | `4000` | 回复总长上限（含落款）；超出时截断正文，完整版存 `logs/jobs/` |
| `repo.mode` | `"clone"` | `clone` = 服务专用副本，每轮 reset --hard / clean -fd 到最新远端；`copy` = 只 fetch 并读工作副本，不动工作区 |
| `repo.dir` | 无默认；当前为 `repo/Idle_Outpost` | 被分析的目录；相对路径按配置文件目录解析 |
| `repo.url` | 无默认 | 仓库地址，`clone` 模式首次使用 |
| `repo.branch` | `"master"` | `clone` 模式的同步分支；`copy` 模式取工作副本当前分支 |
| `analyze.strategy` | `"fallback"` | `fallback` = 按 `attempts` 顺序尝试；`adaptive` = 上次胜出的快引擎优先，两个快引擎耗时相近时同时跑并按完整度取优。当前生产配置用 `adaptive` |
| `analyze.attempts` | 见下 | 分析引擎列表，每个有自己的预算；前两个参与 `adaptive` 优选，后面的只兜底 |
| `tapd` | 关闭 | TAPD 缺陷单接入；删除整个块即关闭，详见「提 TAPD 缺陷单」 |

`analyze.strategy` 默认 `"fallback"`，当前生产配置为 `"adaptive"`。`analyze.attempts` 的默认值：

```json
[
  { "label": "deepseek-flash", "kind": "chat", "baseUrl": "http://192.168.11.66:8080", "model": "deepseek-flash", "apiKeyFile": "C:/Users/EDY/.checkproblem/deepseek.key", "timeoutSec": 120 },
  { "label": "codex-fast", "command": "codex", "model": "gpt-5.6-luna", "reasoningEffort": "low", "timeoutSec": 240 },
  { "label": "codex-deep", "command": "codex", "timeoutSec": 600 }
]
```

每个引擎两项必填：`label` 和 `timeoutSec`。`kind` 缺省是 `codex`（走 `codex exec`，可用 `command` / `model` / `reasoningEffort` / `extraArgs` 调参）；`kind: "chat"` 走单轮 `POST {baseUrl}/chat/completions`，用 `baseUrl`、`model`、以及凭据二选一：`apiKeyEnv`（环境变量名，默认 `DEEPSEEK_API_KEY`）或 `apiKeyFile`（一行纯文本的 key 文件路径，环境变量优先）。推荐用 key 文件：`mkdir -p ~/.checkproblem` 后把 key 写进 `~/.checkproblem/deepseek.key`（一行；若写成 `key：xxx` 形式，前缀会被自动去掉）。key 不会进仓库，也不会出现在日志里。

**数据外发**：`kind: "chat"` 会把「问题 + 检索命中的代码片段」发到你配置的接口。配置的是公网服务时，等于把这段源码发出去——请确认可接受，或改指向公司内部网关。

`adaptive` 的优选规则（生产配置）：

- 上次胜出的引擎（`state/state.json` 的 `engineStats.champion`）优先单独调用；只有它超时或失败，才调用另一个快引擎，成功者接替为新的优先引擎。
- 两个快引擎最近一次成功耗时相近（差值 ≤ max(10 秒, 较慢者的 25%)）时，同时启动两者；先返回者等另一个最多 15 秒，两边都返回后按五段完整度打分取更全面的一份，同分取更快者，胜者成为下次的优先引擎。
- 仍有一个快引擎没有成功耗时时，不发起对比，直接优先上次胜者；失败不会被记成“很快”，避免每次重跑一个已经失败的引擎。
- 两个快引擎都失败后，才按顺序启动后面的引擎（`codex-deep`）；兜底成功不会夺走快引擎的优先权。
- 日志会记录实际使用的引擎；发生对比时还会有一行 `分析对比：<引擎> <分数>分/<耗时>ms … → <胜者>`。

`fallback` 模式（代码默认）则始终按 `attempts` 顺序尝试，前一个失败才启动下一个；回复里不区分来源，日志会记录实际使用的引擎。

`kind: "chat"` 对瞬时故障有界重试：HTTP 502/503/504 和网络错误最多尝试 5 次（退避 2/4/8/15 秒），超时与 4xx 不重试。网关偶发 `502 upstream_error` 属于上游模型短暂不可用，重试仍失败时错误原因会写进日志和卡片。
| `dryRun` | `false` | 为 `true` 时等价于命令行加 `--dry-run` |

几点注意：

- 确认提示里的「10 分钟内」是固定文案：改 `confirmTimeoutSec` 只改实际超时窗口，提示语仍写 10 分钟。落款中的分支与提交来自实际分析的对象，不需要也不应该手改。
- 触发词按子串匹配；@ 触发的依据是消息 `mentions` 里的显示名，正文此时是 `@_user_xxx` 占位符。
- 更换 `chatId` 前先停服并处理 `state/state.json`（删除，或手工把 `job` 置为 `null`），避免旧群的待确认任务跟到新群。
- `chatId` 或 `selfOpenId` 缺失/为空时，加载配置直接报错（如 `config: chatId is required`），进程不会启动。
- 用 `--config` 指向另一份文件时，`state/`、`logs/` 和相对的 `repo.dir` 都会跟着那份文件所在目录走。

## 提 TAPD 缺陷单

分析完成后，机器人会另发一张「查询完成」卡：卡内包含项目/分支、原问题、分析全文和「提交 TAPD 缺陷单」按钮；原确认卡更新为「查询完成，分析结果与提单入口见下方完成卡」并移除按钮。只有 `tapd.workspaces` 里配了该项目的 workspace 才会出现提单按钮。按钮不会自动建单；提交时会把聊天截图上传到 TAPD，上传失败只保留张数说明。提单按钮下方还有「非bug，可忽略」按钮（无 TAPD 映射的项目也会显示）：点击后卡片更新为「非bug，已忽略」，两个按钮一并移除，之后这张卡的提单/忽略点击都会被拒绝，流程到此结束。

配置在 `config.json` 的 `tapd` 块（与 `chatId` 同级，完整示例见 `config.example.json`）：

```jsonc
"tapd": {
  "tokenFile": "C:/Users/EDY/.checkproblem/tapd.token",
  "device": "线上安卓",
  "fields": {
    "versionReport": "每周迭代版本",
    "te": "蔡逸鹏;",
    "currentOwner": "小鱼;",
    "cc": "南柯;",
    "severity": "normal",
    "priority": "medium",
    "frequency": "必现"
  },
  "workspaces": {
    "weapon": { "workspaceId": "59180547" },
    "digit": { "workspaceId": "52360842", "fields": { "versionReport": "每周迭代版本" } },
    "gear": {
      "workspaceId": "47943302",
      "tokenFile": "C:/Users/EDY/.checkproblem/tapd-gear.token",
      "fields": { "te": "刘学;", "currentOwner": "周俊;", "cc": "彭佩;" }
    }
  }
}
```

| 键 | 说明 |
|---|---|
| `tapd.tokenFile` | 个人访问令牌文件的默认路径，一行纯文本；缺失或为空时启动日志会 warn，按钮仍在但每次提交都会失败 |
| `tapd.fields` | 所有项目共用的模板字段；键名用 UI 名（`versionReport` / `te` / `currentOwner` / `cc` / `severity` / `priority` / `frequency`），未知键会在启动时直接报错 |
| `tapd.device` | 可选，「使用机型」一行的内容。TAPD 没有这个字段（`os` 的真实标签是「操作系统」且候选值为空），所以它只作为描述正文首行输出，不进请求参数 |
| `tapd.workspaces.<项目id>` | 该项目对应的 TAPD workspace，`workspaceId` 必填；key 必须是已配置的项目 id |
| `...workspaces.<id>.tokenFile` | 可选，覆盖默认令牌文件：齿轮这类项目用的是另一份令牌 |
| `...workspaces.<id>.device` | 可选，覆盖该项目的「使用机型」 |
| `...workspaces.<id>.fields` | 可选，按项目覆盖 `tapd.fields`（发现版本这类候选值各项目不同，先查 `get_fields_info` 再填） |
| `tapd.baseUrl` | 可选，只允许 `https://api.tapd.cn`，一般不写 |

令牌文件按项目读取：先看 workspace 的 `tokenFile`，没有才用 `tapd.tokenFile`。服务每次提单时现读，换令牌不用重启。**令牌文件只放在仓库外，绝不提交**；路径可以出现在配置和日志里，令牌本身不会进日志、错误消息、卡片或进程参数。

第一次真实提单后，必须在 TAPD 页面上逐项核对这几项（它们决定测试同学会不会漏看这张单）：

- 发现版本
- 使用机型（描述正文首行）
- 测试人
- 处理人
- 抄送人
- 严重度

提单规则与故障处理：

- **一次点击只建一单。** 按钮回调带着卡片的 `revision`，按下即作废；同一张卡片连点两次也只会建一张单。完成态报告存在 `state/state.json` 的 `reports` 里（最近 20 条），卡片靠它找回这次分析。
- 卡片显示「TAPD 提单失败：…提交结果可能未知…」→ 先看日志和 TAPD 列表确认没有已建的单，再按「重试提交」。超时或 5xx 之后 TAPD 可能已经建单，盲目重按会重复。
- 卡片显示「未提交：…（没有向 TAPD 发出请求，可直接重试）」→ 请求根本没发出，重试不会重复；常见原因是令牌文件缺失/为空，或分析内容不符合五段格式（后者重试也会同样失败，需要重新发起查询）。
- 卡片停在「提交中…」且服务重启过 → **先查 TAPD**，不要直接重按或手工补发；服务不会自动补发，按钮保持禁用。
- 误提的单只能人工在 TAPD 页面删除：TAPD 没有删除缺陷接口。

关闭功能：删除 `config.json` 里整个 `tapd` 块并重启。启动日志不再出现 `tapd enabled`，卡片不再有提单按钮，行为与接入前一致。

## 仓库安全

两种模式的行为差别必须分清：

- `copy`（备用模式）：只执行 `git -C <dir> fetch --prune origin`，随后 `rev-parse` 与 `status --porcelain` 只读查询。**不 reset、不 clean、不 checkout、不切换分支**，工作副本里的未提交改动不会被碰到，并且会参与分析、在落款里记为 `+<数量>`。fetch 失败只记一条 warn，分析照常进行（读的是磁盘上的文件）。
- `clone`（当前部署）：服务专用的副本，每轮 `fetch` → `reset --hard origin/<branch>` → `clean -fd`。`reset --hard` 会丢弃该副本上的本地提交与未提交修改，`clean -fd` 会删除未跟踪文件（不加 `-x`，被忽略的构建产物保留）。**绝不能把 `clone` 模式的 `repo.dir` 指向开发工作副本。**

通用约束：

- 卡片模式的项目目录（`<配置目录>/repo/cards/<项目id>`）只能由服务派生，配置里写 `dir`/`mode` 会直接报错。首次接入大仓库（Unity 项目对象库可达 2G+）时，可以先借本机已有的克隆做对象库，只从远端补增量：

  ```bash
  git clone --reference <开发机上的同一仓库路径> --branch <分支> <项目 url> <配置目录>/repo/cards/<项目id>
  ```

  这样服务侧仍是标准 `clone` 模式（照常 `fetch` + `reset --hard`，仍强制对齐最新远端），`.git` 只存借来的对象之外的一小层。代价是这份克隆依赖被引用仓库的对象库：如果那边 `gc`/删除或挪走，服务会在同步时报 git 对象缺失（不会静默读旧代码），恢复办法是删掉该目录重新克隆。
- 服务从不 push，也不会碰 `repo.dir` 之外的项目目录（运行时另写 `logs/` 和 `state/`）。
- 分析引擎本身不写仓库：`codex` 以 `-s read-only` 运行，`kind: chat` 的引擎只收到检索出的代码片段文本。
- `repo.dir` 必须是一个 git 仓库；不是时启动后第一次分析会报 `not a git repository: …`。
- 想让服务改看某个工作副本（含未提交改动），把 `repo.mode` 改成 `copy` 并把 `repo.dir` 指向它；那样落款会带 `+<未提交数>`。

## 开机自启

**只有在负责人明确同意后才能安装。** 未经同意不要执行下面的 `schtasks` 命令。

在 cmd.exe 中执行（PowerShell 的引号转义规则不同，不要直接粘贴）：

```bat
schtasks /Create /TN "CheckProblem" /TR "node \"E:\lark-code-agent\bin\checkproblem.js\"" /SC ONLOGON /RL LIMITED /F
```

查询/验证：

```bat
schtasks /Query /TN "CheckProblem" /V /FO LIST
```

删除：

```bat
schtasks /Delete /TN "CheckProblem" /F
```

注意：

- 触发器是登录时（`ONLOGON`），任务运行在当前用户的登录会话里。机器必须有人登录，服务才会起来；锁屏不影响，注销或重启后需要重新登录。服务器重启后如果没人登录，服务不会运行。
- `lark-cli` 的凭据存放在用户配置目录（`%USERPROFILE%`）里。必须用执行过 `lark-cli auth login` 的同一个 Windows 账号安装和运行；换账号会读不到凭据。
- `/TR` 里写的是 `node`，没有绝对路径，所以 `node` 必须在计划任务用户的 `PATH` 中。
- 计划任务只负责拉起，没有配置失败重启；进程异常退出后不会自动恢复，需要手动启动或重新登录。
- 不要再手动启动一个实例，避免双实例共用状态文件。

## 已知限制

- 机器人无法加入该群，`im +…` 快捷命令所需的 `im:message.reactions:read` 在本租户也无法授予。服务只能用个人身份调原始 API，确认只能靠群成员文字回复（`确认` / `取消`，另接受 `同意`、`开始`、`1` / `忽略`、`不用` 等少量同义词），没有卡片按钮。
- 服务账号自己发的消息不会触发（否则它自己的分析回复里含「蔡龙」，会自问自答）。所以**你自己在群里发「蔡龙 …」不会生效**，需要另一位群成员发这条提问。
- 同一时间只处理一个任务：等待确认期间，新的「蔡龙」提问会收到「已有查询待确认，请先确认或取消。」的提示，不会排队；分析进行中到达的提问会在本轮结束后由下一次轮询处理（同理只处理最新一页）。
- 两次轮询之间如果冒出超过约 50 条消息，触发消息可能已经不在最新一页（固定 50 条、不翻页）；游标会推进到已读到的最新消息，这条提问就被漏掉。轮询是串行的：一次分析期间（最长为主引擎 + 备用引擎的预算之和）完全不轮询，所以真正的「漏消息窗口」是这次分析加上前后各一个轮询间隔，而不是 15 秒。
- 预检索靠问句里的 ASCII 标识符（如 `reward_1001`）和中文二元组。中文没有分词，问题描述越笼统（「奖励没到」），线索越散；把出问题的接口名、配置键、报错文本写进提问，命中率会明显提高。
- 分析是只读的：`copy` 模式只 fetch，`clone` 模式只有 git 同步会写仓库；模型本身拿不到写权限。
- 游标跨重启保留：服务停机期间群里的消息不会丢，重启后凡是仍在最新 50 条内的，会照常触发（可能补发一次确认提示）。要避免这种补发，停服删除 `state/state.json`，重启后只处理启动之后的消息。

## 需求拆分与 TAPD 父子需求

把一份策划文档拆成「功能闭环」子需求，经人工审核后在 TAPD 建子需求单。**自动分析不等于自动建单**：机器人只出草稿，建单必须由审核人在卡片上逐张确认并提交。

### 配置从哪来

配置在 `requirements` 段，全部由服务端提供，文档与模型都不能改目标：

| 键 | 作用 |
|---|---|
| `requirements.allowedSenders` | 允许发起拆分的 open_id 列表（非空） |
| `requirements.reviewers` | 额外审核人；发起人默认也是审核人 |
| `requirements.botOpenId` | 命令里被 @ 的机器人 open_id（`ou_…`，必填）。消息由服务账号身份轮询，@ 的是机器人，两个 open_id 不同；缺了会在启动时报错，而不是命令静默不触发 |
| `requirements.documentHosts` | 允许读取的文档域名（裸域名，如 `hellowd.feishu.cn`） |
| `requirements.modelAttempt` | 指向 `analyze.attempts` 的下标；必须是 `kind:"chat"` 且带 `apiKeyFile`、`apiKeyEnv:""` 的项，凭据只从文件读 |
| `requirements.projects.<项目id>` | 必须与 `tapd.workspaces` 有同名映射。字段：`parentTypeId`、`childTypeId`、`templateId`、`owners`、`iterationIds`，可选 `parentStoryId`、`parentOwner`、`parentIterationId`、`titlePrefix` |
| `requirements.projects.<id>.parentStoryId` | 该文档已有关联父单时填这里。每个请求创建时就带着它，提交前会重新读取核对 workspace、`parent_id=0` 与正文里的文档 id；不一致则以 `PARENT_MISMATCH` 暂停，不会写到别的父单下。不填则提交时新建父单 |
| `requirements.projects.<id>.parentOwner` / `.parentIterationId` | 可选。新建父单时的负责人与迭代，与子单默认值互相独立；不填则父单不写这两项。绑定已有父单时以绑定单为准 |
| `requirements.projects.<id>.titlePrefix` | 可选。新建父单与子单时统一加在标题最前面（例如自测填「实验自测」），计入 100 字标题上限，审核卡会显示此前缀。设置后按标题查重也用带前缀的标题，历史上无前缀的父单不会被自动找到，请改用 `parentStoryId` 绑定 |

`state`/`assets` 路径由 `requirements.paths` 推导（`<root>/state/requirements.json`、`<root>/state/requirement-assets`），不需要手写。

### 显式触发与修改

- 触发：在群里 `@机器人 拆分需求 <文档链接>`。必须在允许的群里、由 `allowedSenders` 中的人发出，且链接域名在 `documentHosts` 内。卡片模式下机器人以应用身份回复，服务账号本人发的命令照常生效；只有无卡片的老模式才会过滤服务账号自己的回声。
- 修改：在卡片所在话题里回复 `修改拆分 <说明>`（必要时带请求号）。修改会递增草稿版本，旧的卡片按钮随之失效。
- 「拆分需求/修改拆分」永远不会落到故障排查流程；运行中的查询会占用共享执行槽，新的重操作会收到忙提示。

### 素材与排除

- 文档里的图片、表格、白板、附件会按类型读取；**视频没有可用的自动读取能力，标记为待人工确认**，不会静默丢掉。
- 读取失败的素材会记录原因并保留在来源清单里；审核卡上能看到素材状态。
- 首版不把飞书附件复制上传到 TAPD，子单正文只写来源与追踪标识。

### 审核与提交

1. 草稿生成后机器人发出审核卡，按子单分页展示。
2. 审核人逐张「查看详情」→「确认页」→ 对每张「批准 / 延期 / 排除」；每次决定都会让之前看到的版本作废，需要重新查看。
3. 「提交」只把**已批准**的子单放进本批；延期的不建单，排除的不再提示。
4. 已有父单必须绑定，绝不重复创建；同一批最多 50 张子单（另加 1 张父单，合计 51 项），超过时提交前门禁会以 `BATCH_LIMIT` 拒绝（服务端另有 `BATCH_TOO_LARGE` 兜底）。
5. 只有审核人可以操作；其他人点击不会改变任何状态。
6. 「取消拆分」只适用于**尚未写入**的需求：台账里已有父单/子单、或有 `unknown` 项时按钮置灰并写明原因。取消后同一文档再发起会重新建立请求，已经写入的内容不会被重建，但审核决定需要重来，所以已写入后请继续完成或核对，不要取消。

### 未知状态如何核对

TAPD 没有幂等键，网络超时或 5xx 之后无法判断单子是否已建。台账会把该项记为 `unknown`，**不会自动重试**。处理方式：

1. 先在 TAPD 里按标题搜一遍，确认是否已存在；
2. 回到卡片点「核对」（reconcile），让它去读远端并把结果写回台账；
3. **首版没有「核对确认未创建后自动重试」的路径**：只要台账里还有 `unknown` 项，同一请求的提交会被门禁拒绝，恢复流程也会跳过它。确认远端确实没有之后，需要人工处理台账（或另起一次拆分）。另起请求会重新创建该子单，务必先确认远端不存在，否则就是重复单。

与 `unknown` 不同，TAPD **明确拒绝**（`rejected`）说明这一项没有写入：审核人修好载荷后可以直接「再提交剩余子单」，系统会把未创建（含被拒绝）的项组成新批次，已创建的子单与父单不会重建。批次因依赖阻塞等可重试原因暂停、且台账没有 `unknown` 项时同样允许再提交；只要存在 `unknown`，提交与取消都会被门禁挡住，必须先核对。

进程重启时，`submitting` 状态但批次里没有任何已发项的请求会被释放回 `needs_review`（`BATCH_NOT_STARTED`），可重新提交；其余中断的读取/分析会记为 `READ_INTERRUPTED`/`ANALYZE_INTERRUPTED`，原因会显示在审核卡上。

### 非工作时段与强制启用（Qoder 桥接）

故障分析走 `analyze.qoderBridge`。非工作时段（默认周一至周五 10:00–21:00 之外，周末全天；可用 `officeHours` 调整）点击「开始查询」不会启动分析：卡片直接关闭为「非工作时段」并提示上班后重新发起，避免请求排到 45 分钟桥接超时。Qoder 桥接 worker 只在工作日的该时段每分钟轮询；工作日 22:00 / 04:00 各跑一次；周末每天 12:00 只做一次只读连通检查（不建会话、不写结果）。

临时在非工作时段强制启用：创建 `state/qoder-bridge.force`，并把「蔡龙 Qoder 桥接」任务（`9a22f926-…`）的 schedule 临时改为 `* * * * *`（每分钟）；用完后删除该文件并恢复 `* 10-20 * * *`。服务端每次「开始查询」都会读取该文件，不需要重启。

### 停止与重启自测实例

自测实例只认命令行里带 `--config state/card-test/config.json` 的那个进程：

```
node bin/checkproblem.js --config state/card-test/config.json
```

- 停止：先确认该 PID 的命令行确实包含上面的 `--config`，再终止；不要按进程名批量杀。
- **停止前先确认没有 M1 分析在进行**：`state/m1/ledger.json` 里不能有 `analyzing` / `reading` / `submitting` 的 run，日志也不能有最近的 `work slot held by m1-link`。`Stop-Process` / `taskkill /F` 是硬杀，会绕过优雅收尾，把进行中的 M1 标成 `M1_INTERRUPTED` 并在群里显示分析失败；等它出草稿或失败后再重启。
- 重启：配置只在启动时读取，改完配置必须重启才生效。Windows 下用 `Start-Process` 脱离当前 shell 启动，日志见 `state/card-test/logs/app-<日期>.log`。
- 正常关闭会先停止收新事件、在有界时间内等待已发起操作结束并持久化，最后释放进程锁；`SIGKILL` 无法等待，只能靠下次启动的未知结果恢复。硬杀不会等待 M1，重启前的人工空闲检查不能省。

### 回滚代码时台账必须保留

`state/requirements.json` 是唯一的防重与恢复依据：删掉它，重启后就无法判断哪些子单已经建过，可能重复建单。回滚代码、换分支、重装依赖都不要删这个文件；卡片与报告可以清理，台账不行。
