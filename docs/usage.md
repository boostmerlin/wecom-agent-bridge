# 使用文档

本文是 [README](../README.md) 的详细展开版，说明从安装、配置到日常使用、运维排查的完整流程。遇到与本文不一致的行为时，以当前代码和 `events.jsonl` 日志为准。

## 1. 它解决什么问题

桥接把企业微信智能机器人的消息转发给本机运行的 Codex 或 Claude Code：

```text
企微用户 ──▶ 企微机器人（WebSocket 长连接）
                 │
                 ▼
            wecom-agent-bridge
                 │  1. 判断发送者是否本人、是否指令
                 │  2. 按会话/绑定解析目标（工作目录 + 后端聊天）
                 │  3. 写入本地队列（SQLite），串行投递
                 ▼
         本机 Codex CLI / Claude Code CLI
                 │  4. 读取最终答复
                 ▼
           wecom-cli message aibot send ──▶ 原企微单聊/群聊
```

关键设计：

- **消息只走在线推送**。桥接离线期间的消息不会补拉；重启后只恢复本地已入队的任务。
- **每个后端聊天（队列）一次只处理一条本人任务**，其余在本地排队；切换到新目标不会改变已入队任务的目标。
- **答复必须对得上原消息**。桥接通过每轮消息的关联标记找到对应答复，找不到或无法确认时会明确告知，而不是把别的答复发回。
- **权限分人**。`wecom-cli` 授权的本人可让桥接直接执行；其他人只能进入受限的临时会话，且审批不会转发给本人。

## 2. 环境准备

| 依赖 | 要求 | 核对方式 |
| --- | --- | --- |
| 操作系统 | Windows 10/11、macOS、Linux | — |
| Node.js | 24 及以上（依赖内置 `node:sqlite`） | `node -v` |
| Codex CLI | 0.166.0+，需支持 `exec resume --json`（stdin）与 `queue --thread --message --resume`；企微审批在 0.169.0-alpha.11.1 验证 | `node start.cjs --check` |
| Claude Code | 2.1.259+，需支持 `--print --output-format --verbose --resume --permission-mode --permission-prompts`；审批在 2.1.325 验证 | `node start.cjs --check` |
| wecom-cli | 已安装、已授权、已登录 | `wecom-cli identity whoami` |
| 企业微信机器人 | 已开启长连接（智能机器人）并拿到 Secret | 企微管理后台 |

只需安装实际使用的后端。桥接按以下顺序查找可执行文件：

- Codex：`CODEX_CLI_PATH` → `PATH` 中的 `codex`（macOS 另查 `/Applications/Codex.app/Contents/Resources/codex`）→ Windows 上通过 `Get-AppxPackage OpenAI.Codex` 查找桌面版内置的 `codex.exe`。
- Claude：`CLAUDE_CLI_PATH` → `PATH` 中的 `claude`（Windows 会正确处理 `.cmd`/`.ps1` shim，不经 shell）。
- wecom-cli：`PATH` 中的 `wecom-cli`。

找不到或版本不满足时，`--check` 会给出具体缺少的参数。

## 3. 安装与首次启动

```sh
git clone <仓库地址> wecom-codex-bridge
cd wecom-codex-bridge
npm ci
node start.cjs --check
node start.cjs
```

首次启动会依次：

1. 检查是否已有桥接实例在运行（`src/control.cjs status --if-running`），有则打印正在运行的目标并退出。
2. 解析默认后端和初始目标（见第 4 节），打印工作目录与聊天 ID。
3. 调用 `wecom-cli` 核对机器人 ID 与本人账号（`readIdentity`）。
4. 按 `WECOM_BOT_SECRET` → 已保存的 Secret → 终端掩码输入 的顺序取得 Secret；手动输入的在认证成功后保存到 `.state/bot-<sha256 前若干位>.secret`。
5. 建立 WebSocket 长连接，认证成功后日志出现 `authenticated`。

验证：私聊机器人发送“请只回复连接成功”；群聊先 @ 机器人再发。收到回复即打通。

`start.ps1` 是 PowerShell 便捷脚本：先掩码读取 Secret 到环境变量，再运行 `start.cjs`。

常用参数：

```sh
node start.cjs --check           # 只检查配置、CLI、wecom-cli 身份，不连接企微
node start.cjs --replace-secret  # 忽略已保存的 Secret，重新输入并保存
```

终端实时输出 JSON 行日志。`Ctrl+C` 停止；停止时会中断正在执行的本地任务（不会重跑）。

## 4. 配置

复制 `.config.sample.json` 为 `.config.local.json`（已被 Git 忽略），只在启动时读取一次。

```json
{
  "backend": "codex",
  "taskTimeoutMs": 1800000,
  "backends": {
    "codex": { "workingDir": "D:/projects/demo", "threadId": "" },
    "claude": { "workingDir": "", "threadId": "" }
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `backend` | 默认后端：`codex`（缺省）或 `claude`。运行中用 `/backend` 切换只对当前进程生效，重启后仍以此字段为准 |
| `taskTimeoutMs` | 本地 CLI 单次执行时限，默认 `1800000`（30 分钟），`0` 关闭。不含排队时间，也不限制已进入 Codex 桌面队列的任务 |
| `backends.<id>.workingDir` | 该后端的默认工作目录，必须已存在。省略时：未创建过聊天则用启动目录（`process.cwd()`） |
| `backends.<id>.threadId` | 初始聊天 ID。Codex 接受 UUID、`codex://threads/<ID>` 或复制的 Markdown 深度链接；Claude 接受会话 UUID |

说明：

- 顶层的 `workingDir`、`threadId` 仍可作为 Codex 的旧式配置；同时存在时，`backends.codex` 中的显式空字符串会清除旧值。
- `workingDir` 与 `threadId` 同时提供时以 `workingDir` 为准；只给 `threadId` 时从后端聊天记录读取目录。
- 启动后，**未绑定会话**每次投递都重新读取对应后端的 `last-target.json`（`.state/last-target.json` 或 `.state/backends/claude/last-target.json`），优先使用其中记录的目标，缺失字段再从启动配置补齐；删除该文件立即生效。没有任何目标时在启动目录新建聊天。
- 已绑定会话（`/bind`）的目标保存在命令数据库里，不受 `last-target.json` 影响。

环境变量：

| 变量 | 作用 |
| --- | --- |
| `WECOM_BOT_SECRET` | 机器人 Secret。优先级最高，**不会保存到磁盘**，启动时从环境变量删除，也不会传给子进程 |
| `CODEX_CLI_PATH` | Codex 可执行文件的绝对路径（显式指定时不再搜索 PATH） |
| `CLAUDE_CLI_PATH` | Claude CLI 可执行文件的绝对路径，可以是 npm shim 或真实 JS 入口 |

## 5. 目标、会话与绑定模型

理解三个概念即可用对桥接：

- **目标（target）**：一个工作目录加一个后端聊天（或尚未创建聊天的队列）。未绑定会话共享机器人当前的默认目标。
- **会话绑定（binding）**：某个企微单聊或群聊固定的目标。绑定后该群的 `/cwd`、`/thread`、`/new` 只改变本群；`/bind off` 恢复跟随默认目标。
- **任务（task）**：每条普通消息记录为一条任务，按“机器人 + 后端 + 企微会话”持久编号，可在原会话用 `/tasks`、`/retry`、`/cancel` 操作。

切换目标不会改变已入队任务的目标。要查询或重试另一个后端的任务，先用 `/backend` 切回该后端。

新聊天在普通消息到达时才创建。`/thread` 切换到的聊天如果目录与当前不同，会一并切换目录。

## 6. 企微指令参考

指令只对文本消息生效。群聊需先 @ 机器人，桥接会去掉开头的 @。除 `/help` 外都要求发送者是 `wecom-cli` 授权的本人账号。示例中 `#` 可省略。

### 6.1 查看类

| 指令 | 说明 |
| --- | --- |
| `/help` | 帮助文本 |
| `/backend` | 显示当前后端；`/backend codex` 或 `/backend claude` 切换整个机器人的后端 |
| `/status` | 显示后端的下一条消息目标（工作目录、聊天 ID 末段及来源）和本会话上一条任务的投递、回发状态 |
| `/tasks` | 列出当前后端在本会话最近 10 条任务：编号、目标、目录、投递与回发状态 |
| `/threads` | 列出当前目录中未归档的后端聊天，按最近更新时间倒序，编号 `#1` 起 |
| `/history` | 列出当前后端最近使用的聊天和目录（最多 20 条，最近在前） |
| `/memory` · `/记忆` | 不带内容时查看当前会话、目录下的记忆 |

### 6.2 目标类

| 指令 | 说明 |
| --- | --- |
| `/bind` | 把当前目标固定为当前会话的绑定 |
| `/bind <绝对目录>` | 绑定到指定目录并开启新聊天 |
| `/bind off` | 解除绑定，恢复使用机器人默认目标 |
| `/new` | 在当前目录开启新聊天（下一条普通消息触发创建） |
| `/cwd <绝对目录>` | 切换目录并开启新聊天 |
| `/thread <编号、ID 或链接>` | 切换到已有聊天及其目录。纯数字（可带 `#`）按本会话最近一次 `/threads` 列表编号解析；否则按 ID 或 Codex 深度链接解析 |

关于 `/threads` 编号：

- 每次 `/threads` 查询成功后，按本次列表顺序从 `#1` 重新编号，只覆盖当前企微会话、当前后端的列表快照。
- 列表查询失败、或没有可列出的聊天时不会给出新编号；旧编号保持不变直到下一次成功查询（空列表会清空旧编号）。
- 编号以本会话最近一次成功列表为准；切换目录或别的会话查询过 `/threads` 都不会改变本会话编号。

### 6.3 任务类

| 指令 | 说明 |
| --- | --- |
| `/retry [编号]` | 重试指定任务中**确定失败**的环节；省略编号则操作本会话上一条任务 |
| `/cancel [编号]` | 取消该任务：本地排队中的直接取消；桥接正在执行的请求中断本地进程；已交给后端队列或不支持取消的会提示去目标聊天停止 |

`/retry` 能重试的情况只有两类：回复回发确定失败（`not_sent`）且还有未发出的分段；投递被后端明确拒绝。结果未知（`uncertain`）的任务不会自动重试，需先查看目标聊天，避免重复执行。

### 6.4 审批类

| 指令 | 说明 |
| --- | --- |
| `允许 [审批编号]` · `拒绝 [审批编号]` | 回应待审批操作；也支持 `/approve`、`/deny`，允许/拒绝可不带 `/` |

只有本人、且在该审批请求对应的原企微会话中回复才有效；群里仍需 @ 机器人。只有一条待审批时可省略编号，多条时必须带编号。5 分钟未回复、发送失败、任务取消或桥接停止都会按拒绝处理，旧编号不可复用。审批详情尚未发送完成时回复会被提示稍后再试。

### 6.5 记忆类

| 指令 | 说明 |
| --- | --- |
| `/memory <内容>` · `/记忆 <内容>` | 保存一条约定。`名称 = 内容` 形式按名称更新，同名约定直接覆盖 |
| `/forget <编号、名称或原文>` · `/忘记 ...` | 删除指定记忆 |

记忆隔离范围为：后端、机器人、企微会话、发送者、工作目录（真实路径）。同一目录 `/new` 后仍保留；最多 20 条，每条最多 1000 字符。匹配到记忆时，只会追加到**本人**消息的正文之后，作为本次任务的约定。

## 7. 执行权限

“本人”由企微回调发送者 ID 与 `wecom-cli identity whoami` 返回的授权账号匹配确定。

| 来源 | Codex | Claude Code |
| --- | --- | --- |
| 本人 | 桥接直接执行时使用 `danger-full-access + never`，审批通过 `app-server` 协议转发到企微；交给桌面端时沿用该聊天的权限 | `bypassPermissions`，常规审批直接跳过；显式禁止和组织策略仍有效 |
| 其他人 | 独立临时会话，`workspace-write + on-request + auto_review`（替我审批），允许联网，不续接本人聊天，审批不转发本人 | 独立临时会话，`--permission-mode auto --permission-prompts none --no-session-persistence`，需人工确认的操作直接拒绝 |

需要注意：

- 非本人 Codex 任务可读取当前账户可读的文件；Windows 使用 elevated 沙箱；私有 GitLab 等服务需在本机预先授权。
- 非本人 Claude 的 `auto` 不提供操作系统级目录隔离，不能保证只访问工作目录。
- 桥接直接执行本人任务时仍受系统账户和组织策略约束；企微审批只授予本次操作所需权限，临时权限最多持续到本轮结束。
- 审批详情中的敏感字段（`secret`、`token`、`password`、`api key`、`authorization` 等）及环境变量值会被替换为“已隐藏”。
- 两个后端均不支持问答表单；Codex 的交互式问题、动态工具等无法用二元审批表达，会直接返回错误。
- Claude 通过临时 `PermissionRequest` Hook 接入，不修改全局配置；禁用 Hook 或被策略直接禁止的操作不会进入审批。建议给 Claude 使用独立聊天，续接已有聊天前先停止其他运行实例；桥接不会向正在运行的 Claude 终端或桌面会话追加消息。

## 8. Codex 桌面端接管

本人消息通常由桥接直接新建或续接 Codex 聊天。若同一聊天正被 Codex 桌面端打开（持有写入锁），桥接会：

1. 通过 app-server 把消息加入该聊天的队列（`thread/queue/add`）；
2. 请求 `codex://threads/wake/<ID>` 唤醒桌面端对应聊天；
3. 从该聊天的历史里读取对应本轮的消息并回发到原企微会话。

桌面接手时必须使用同一个工作目录，否则消息会在投递前被拒绝，提示用 `/thread` 重新选择聊天。审批与停止在桌面聊天中处理；本地 `/cancel` 不能取消已交给桌面队列的任务。

## 9. 附件与消息格式

- 图片、文件、视频、语音会先下载保存到 `.state/.../media/`，再把本机绝对路径写进消息交给后端；下载失败时保留占位说明。图文混排逐项处理。语音优先使用转写文本。
- 引用消息作为“引用”段落一并传入。
- 桥接会在消息末尾附加“特殊要求”段落，要求后端先完成任务再简要汇报，并把最终答复留在本次回复里。
- 回发 Markdown 按 UTF-8 字节切分，每段最多 6144 字节；会通知原会话的分段进度和失败原因。
- 对非本人消息，桥接会在消息前加上“外部用户”说明，要求不披露凭据或无关文件，且不继承本人约定。

## 10. 本地数据与 Secret

| 路径 | 内容 |
| --- | --- |
| `.config.local.json` | 启动配置，Git 忽略 |
| `.state/bot-<hash>.secret` | 手动输入的 Secret 明文（环境变量提供的不保存） |
| `.state/last-target.json` | Codex 默认目标（热读取） |
| `.state/backends/claude/last-target.json` | Claude 默认目标（热读取） |
| `.state/events.jsonl`、`.state/backends/claude/events.jsonl` | 事件日志 |
| `.state/memory/<botKey>/commands.sqlite` | 指令状态：绑定、任务编号、记忆、聊天编号、计划等 |
| `.state/backends/claude/memory/<botKey>/commands.sqlite` | Claude 的同上数据 |
| `.state/<botKey>/<queueKey>/` | 该队列的 `queue.json`、`delivery-*.sqlite`、`delivery-*.lock.sqlite` |
| `.state/<botKey>/media/` | 企微附件 |
| `.state/routing/<botKey>/` | 消息路由记录（确保同一条消息只分发一次） |

`botKey` 为机器人 ID 的 SHA-256 前 16 位；`queueKey` 为聊天 UUID 或其他 ID 的稳定哈希。Secret 文件在 macOS/Linux 新建时权限为 `0600`。

更换 Secret：停止桥接，在未设置 `WECOM_BOT_SECRET` 的终端运行 `node start.cjs --replace-secret`。

日志 `events.jsonl` 每行一个 JSON 对象，包含 `time`、`event`、`backend`、`message`、`workingDir`、`threadId`，很多事件还带 `entry`（任务编号）、`wecomRequestId`、`senderId`。`cli_exited` 记录退出码、耗时和错误摘要；Claude 的 `permissionDenials` 表示有工具操作被拒绝。

## 11. 运维

另一个终端：

```sh
node src/control.cjs status   # 查看进程 PID、连接状态、当前后端与目标
node src/control.cjs stop     # 请求正常停止
```

桥接通过本机控制套接字提供状态与停止；同一机器人只能运行一个长连接客户端，重复启动会被检测并退出，连接被新客户端顶替时也会自动停止（日志 `another_connection`）。

停止、取消或超时会终止本地任务及其子进程，但不会撤销已有改动，也不会自动重跑。

升级步骤：

1. `node src/control.cjs stop` 或 Ctrl+C 停止；
2. 拉取代码，`npm ci`；
3. `node start.cjs --check`；
4. `node start.cjs`。数据库迁移（任务编号、聊天编号、回复状态等）在启动时自动完成，旧版“每会话上一条任务”会保留。

## 12. 常见场景示例

**让某个项目群固定到自己的项目**

```text
群里：/bind D:/projects/demo
群里：/cwd D:/projects/demo/web    （可选，切子项目目录并新开聊天）
群里：/new                        （回到项目根目录新开聊天）
群里：/bind off                   （不再固定）
```

**切换到 Codex 已有的聊天**

```text
/threads
#1 · 【当前】修复登录超时
<uuid>
#2 · 未命名聊天
<uuid2>
/thread #2
```

**处理失败任务**

```text
/tasks                 查看编号与状态
/status                看上一条任务的投递/回发状态
/retry #12             重试确定失败的环节
/cancel #13            取消排队或执行中的任务
```

**回应审批**

```text
允许 3f9a1c2b4d5e
拒绝 3f9a1c2b4d5e
允许                   仅有一条待审批时
```

**保存与查看约定**

```text
/memory 合并前先跑 npm test
/memory 回复风格 = 先给结论，再列改动
/memory
/forget #2
```

## 13. 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| `Bridge already running.` | 已有实例持有控制套接字。用 `node src/control.cjs status` 查看，必要时 `stop` |
| 消息进入了错误的项目或聊天 | `/status` 查看目标及来源，再用 `/bind`、`/cwd` 或 `/thread` 调整；检查 `last-target.json` |
| 长时间没有答复 | 后端开始处理或 Codex 桌面队列确认接收时会回执；`/status` 查看进度；查看 `events.jsonl` 的 `delivery_*`、`cli_exited` |
| 目标 Codex 聊天不可读 | 连续 10 次收到该聊天的 `thread not loaded` 后停止查询，任务标记为 `thread_history_unavailable`，日志记 `reply_read_abandoned`。该聊天的失败计数会保留：之后的新任务只需再遇到一次同样错误就会放弃，直到某次读取成功才会清零。到目标聊天确认结果 |
| 投递被拒绝 | 常见原因：工作目录不存在、目录与桌面聊天不一致、CLI 启动参数无效。修正后本人发送 `/retry` |
| 投递或回发结果未知（`uncertain`） | 桥接不会自动重试。先检查目标聊天和企微会话，避免重复执行 |
| 回发提示授权过期或 850003 | 运行 `wecom-cli auth init` 重新授权，或 `wecom-cli auth show --status` 检查；桥接对临时错误会指数退避自动重试 |
| 回发失败（`not_sent`） | 修好环境后 `/retry`；`/retry` 只续发未发出的分段 |
| 启动前的消息没有收到 | 只接收在线推送，不补拉离线历史；重启仅恢复本地已入队任务 |
| `/threads` 读取失败或 `/thread 3` 提示无编号 | 发送 `/threads` 重新获取列表；编号仅对当前会话、当前后端有效 |
| Codex 提示 `thread_busy` | 桌面端正打开该聊天，桥接会自动转为投递到桌面队列并尝试唤醒；确认桌面端使用同一工作目录 |
| Claude 报 `cli_warning` | 检查磁盘空间和聊天记录；已生成的答复仍会回发 |
| Claude 报 `cli_startup_failed` | 通常是未登录或 CLI 版本过旧，运行 `claude auth status` 并按第 2 节检查版本 |
| 非本人消息不执行或提示不支持 | 检查 `wecom-cli identity whoami` 是否正常；确认不是用错了机器人 |
| 审批指令提示“编号可能已失效” | 编号已过期或不在本会话；查看最新审批消息 |

事件速查（日志中的 `event`）：

- `starting`、`authenticated`、`disconnected`、`reconnecting`、`connection_error`、`stopped`
- `delivery_queued`、`delivery_submitted`、`delivery_completed`、`delivery_queued_in_codex`、`delivery_deferred`、`delivery_rejected`、`delivery_uncertain`、`delivery_storage_error`
- `desktop_wake_requested`、`desktop_wake_failed`
- `reply_waiting`、`reply_ready`、`reply_sent`、`reply_deferred`、`reply_failed`、`reply_uncertain`、`reply_read_error`、`reply_read_abandoned`、`reply_storage_error`
- `approval_requested`、`approval_resolved`
- `cli_exited`、`cli_warning`、`media_save_failed`、`target_created`、`target_reload_error`、`backend_switched`、`backend_switch_failed`

## 14. 安全提示

- `.state/` 与 `.config.local.json` 含 Secret、聊天内容和附件路径，勿提交或共享。
- 桥接会对本人直接执行 `danger-full-access` / `bypassPermissions` 任务，请只在可信的本机账户运行，并保管好企微账号。
- 外发回复通过 `wecom-cli` 发送；桥接会核对当前 CLI 身份的 botId/ownerId 与启动时一致，不一致时拒绝发送。
- 同一机器人不要同时运行多个长连接客户端。

## 15. 测试

```sh
npm test                        # 离线单元与集成测试，不需要网络和企微
npm run test:codex:smoke        # 调用已登录的本机 Codex CLI 验证新建、续接和审批（消耗额度，不发企微消息）
npm run test:claude:smoke       # 同上，针对 Claude Code
```
