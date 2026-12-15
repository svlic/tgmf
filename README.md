# Telegram 消息迁移系统

这是一个用于管理 Telegram 频道消息迁移任务的后台系统，用来在不同频道之间按消息 ID 区间执行转发或复制。项目提供一个 Web 管理后台和一个独立 Worker，并通过 Docker Compose 进行单机部署。

## 项目功能

- 无需登录密码的管理后台
- 支持管理多个 Telegram 用户账号，并保存登录会话
- 支持手机号登录、验证码校验和两步验证密码流程
- 支持刷新 Telegram 会话列表和频道列表
- 支持创建消息同步任务，在频道之间转发或复制指定范围的消息
- 记录 Worker 心跳状态与逐条消息处理结果

## 使用限制

- 本项目不会绕过 Telegram 的权限体系。
- 私有频道只有在当前登录账号本身已有访问权限时才能访问。
- 对于受保护内容或禁止转发的内容，系统不会绕过 Telegram 限制。
- 管理后台不提供身份验证；任何能够访问服务的人都可以管理账号和任务，请仅在可信网络中开放，或在反向代理层限制访问。
- `APP_ENCRYPTION_KEY`、Telegram API 凭据、登录会话、验证码和两步验证密码等敏感信息必须始终保留在服务端。

## Docker 部署

GitHub Actions 在推送到 `main` 后构建镜像并发布到 GHCR，服务器只拉取镜像，不运行 `npm ci` 或 `npm run build`。镜像同时支持 `linux/amd64` 和 `linux/arm64`，Docker 会自动选择对应架构。Web 和 Worker 共用同一个镜像：

- `web`：管理后台，容器监听 `3000`，默认映射到服务器的 `54001` 端口
- `worker`：后台任务执行进程，负责轮询并处理同步任务

### 1. 首次发布镜像（仓库维护者）

1. 将 `.github/workflows/docker-publish.yml` 提交并推送到 `main`。GitHub 会自动识别工作流，在仓库 **Actions** 页面检查构建结果。也可在该页面选择 `main` 手动运行；其他分支不会发布镜像。
2. 工作流使用 GitHub 托管 runner 和内置 `GITHUB_TOKEN`，不需要配置个人发布 Token、服务器 SSH 密钥或 Telegram 凭据。如果仓库或组织限制了 Actions，需要在 **Settings → Actions → General** 中允许该工作流使用的 Actions。
3. 首次发布成功后，在 GitHub 个人主页 **Packages → tgmf → Package settings** 中检查可见性。新包默认私有；如果希望服务器免登录拉取，可改为 Public。公开镜像中的程序文件可被任何人下载。

每次成功构建会发布 `ghcr.io/svlic/tgmf:latest` 和以完整 Git 提交 ID 为标签的版本。两个标签均支持上述两种架构。构建使用缓存；ARM64 在 AMD64 runner 上通过 QEMU 构建，首次构建可能较慢。Actions 用量与镜像存储配额以 GitHub 套餐为准。

**发布镜像不会自动更新服务器。**服务器更新需要执行下文的拉取和启动命令。

### 2. 准备服务器文件与环境变量

服务器只需安装 Docker Engine 和 Compose 插件，不需要安装 Node.js、npm 或完整克隆源码。在任意部署目录（例如 `/opt/tgmf`）放置仓库中的 `docker-compose.yml` 和 `.env.example`：

```text
/opt/tgmf/
├── docker-compose.yml
├── .env
└── data/
```

首次部署时，从模板创建配置：

```bash
cp .env.example .env
mkdir -p data
```

然后编辑部署目录中的 `.env`，至少填写这些配置。已有部署请保留原 `.env` 和 `data/`，不要用模板覆盖：

```env
DATABASE_URL=data/app.db
TELEGRAM_API_ID=
TELEGRAM_API_HASH=
```

说明：

- `TELEGRAM_API_ID` 和 `TELEGRAM_API_HASH`：你的 Telegram API 配置
- `APP_ENCRYPTION_KEY`：可选的服务端加密密钥覆盖值，长度至少 32 个字符。未设置或留空时，首次加解密会自动生成密钥并保存到数据库同目录的 `app-encryption.key`，无需手动配置。Web 和 Worker 必须共享这个目录；使用 `:memory:` 数据库时密钥保存在 `data/app-encryption.key`
- **已有部署如果设置过 `APP_ENCRYPTION_KEY`，升级时必须保留原值**，不会自动迁移到密钥文件。删除或更换原值无法解密旧数据，自动生成的新密钥也无法恢复旧会话
- `DATABASE_URL`：SQLite 文件路径，默认会落在挂载出来的 `data/` 目录里

`.env` 通过 Compose 的 `env_file` 在运行时注入 Web 和 Worker，不应提交到 GitHub、打包进镜像或作为构建凭据上传到 Actions。修改运行配置不需要重建镜像，执行 `docker compose up -d --no-build` 应用即可。模板复制完成后可删除 `.env.example`。

`docker-compose.yml` 会把宿主机的 `./data` 挂载到容器内的 `/app/data`，因此 Web 和 Worker 会共享同一份数据库文件。

默认密钥文件也保存在这个持久化目录中，权限为仅文件所有者可读写。请将数据库和密钥文件一起备份、一起恢复，不要删除密钥文件；容器重建不应清空该目录。若使用环境变量覆盖密钥，应另外安全备份原值。加密可保护单独泄露的数据库文件，但不能防止数据库和密钥一起泄露。

### 3. 启动服务

先确认首次镜像构建已成功。如果镜像保持私有，在服务器执行以下命令，并在密码提示中输入具有 `read:packages` 权限且能访问该包的 Personal Access Token（classic）。公开镜像无需此步骤：

```bash
docker login ghcr.io -u svlic
```

不要把 Token 写进 Compose、提交到仓库或直接写入命令历史。

在部署目录执行：

```bash
docker compose pull
docker compose up -d --no-build
```

首次启动会下载预构建镜像，然后启动 Web 和 Worker，服务器不进行镜像编译。

### 4. 检查运行状态

建议查看日志确认两个服务都已正常运行：

```bash
docker compose ps
docker compose logs -f web worker
```

如果启动成功，就可以通过 `http://服务器IP:54001` 或反向代理后的域名访问，无需输入后台密码。请仅在可信网络开放，或通过防火墙、反向代理限制访问。

### 任务卡住时如何排查

Web 的任务控制动作和 Worker 的执行诊断输出为单行 JSON。日志只包含内部账号／任务／消息 ID、阶段、耗时、计数和安全错误码，不记录手机号、频道引用、消息内容、搜索词、API 凭据或会话。页面和应用日志统一显示北京时间（UTC+8），JSON 时间戳带 `+08:00`。Docker 额外添加的时间戳可能仍为 UTC。

先导出现场，尤其要在重新创建容器或升级前导出；Docker 日志随容器删除而消失：

```bash copy Copy Diagnostics
docker compose ps -a
docker inspect "$(docker compose ps -aq worker)" --format '{{json .State}}' > worker-container-state.json
docker compose logs --since=30m --timestamps --no-color web worker > tgmf-diagnostics.log
```

用任务详情 URL 中的任务 ID 关联 Web 和 Worker 日志，同时保留进程级诊断（没有当前任务时这些日志不带任务 ID）：

```bash copy Copy Job Log Filter
grep -E '"jobId":"job_替换为实际ID"|"event":"worker_' tgmf-diagnostics.log
```

| 日志事件／阶段 | 含义与排查方向 |
| --- | --- |
| `worker_health` | 独立诊断线程约每 30 秒报告进程健康；`mainThreadSilentMs` 是距离主线程最后一次报到的时间，区别于 Telegram 操作的 `progressIdleMs`；包含进程 CPU、RSS 和主线程最近采样的堆内存 |
| `worker_main_thread_unresponsive` | 主线程超过 10 秒未报到，独立线程每 5 秒继续报告；即使任务定时器停了也能留下现场。`mainStage` 是最后进入的边界，`phase` 是当时的任务阶段 |
| `worker_main_thread_responsive_again` | 主线程重新报到；`eventLoopLagMsMaxSinceLastReport` 给出本轮采样到的最大事件循环延迟，而不是把卡住期间的旧内存样本当作实时样本 |
| `worker_synchronous_stage_slow` | 某个同步边界返回时耗时超过 1 秒；`control_read` 为任务控制状态读取，`heartbeat_write` 为心跳落库，`claim_next` 为调度领取，`failure_write` 为失败状态落库，`log_write` 为任务日志输出 |
| `job_control_worker_snapshot` | Web 接受 Pause／Resume 后记录任务状态、Worker 当前任务与阶段、`workerHeartbeatAgeMs` 和账号冷却截止时间；与 Worker 的 `job_control_detected`、`job_control_observed`、`job_released` 对照，区分“请求已接受”和“旧执行已停” |
| `job_control_detected` | Worker 实际读到了控制／归属变化，记录它读到的状态、归属、取消标记和任务更新时间距今多久；不是 Web 单方面宣称操作成功 |
| `job_resume_requested` 后没有 `job_claimed` | 尚未被 Worker 领取；检查容器是否运行、前一个任务是否仍占用 Worker，以及账号是否处于限流冷却 |
| `operation_waiting` | 每 10 秒报告一次长操作；`phase` 区分 `connect`、`search`、`fetch_messages`、`fetch_album`、`forward`、`download_media`、`upload_media`、`rate_limit`；看 `elapsedMs`、`idleMs` 和 `nextMessageId` |
| `rate_limit` | 主动限速等待，不等于 Telegram 请求卡住；自适应间隔最高可达 300 秒 |
| `operation_failed` / `message_failed` | 前者表示一次操作失败，仍可能重试；后者表示消息按失败处理。按 `phase` 和 `sourceMessageId` 定位，结合 `errorName`、`errorCode`、`rpcCode` 和 `rpcMethod` 排查。无法安全提取的字段会省略。 |
| `operation_flood_wait` | 操作收到限流，`kind` 区分 `flood_wait` 和 `slow_mode`。相册逐条复制时，`sourceMessageId` 指向触发限流的成员。统计任务冷却次数只看 `job_flood_wait` 的累计值 `floodWaitEvents`，避免重复计数。 |
| `job_flood_wait` | Telegram 明确限流，账号按 `waitSeconds` 加 2 秒冷却至 `floodWaitUntil`。`pacingScope` 标明读取或发送，`adaptiveIntervalMs` 是该类操作的退避间隔。读取间隔至少 1 秒，限流后升至 3–30 秒，冷却结束后每隔至少 30 分钟成功读取时才缩短 10%；发送成功不会加快读取。 |
| `copy_progress` | 媒体下载／上传进度，可区分大文件慢与完全没有进展 |
| `operation_timeout` | 网络操作连续 120 秒无进展，或断开连接超过 10 秒；停止本次执行，避免永久占用 Worker |
| `delivery_unknown` | 发送超时，远端可能已经成功；相关消息保存为终态 `warn`，继续任务也不会自动重发，必须先人工核对目标频道 |
| `job_control_observed` / `job_released` | 旧执行已观察到暂停／恢复／取消或归属变化并释放；Pending 仅表示已排队，不表示旧网络请求已经结束 |
| `worker_restart_required` / `worker_started` | 超时或清理异常后，仅对应帐号的子进程退出以释放 SDK 遗留请求。该帐号有可执行任务时，调度器会重新启动子进程 |

**针对“卡住且 Pause→Resume 无效”的判断顺序：**

1. `worker_health` 仍持续、`mainThreadSilentMs` 很小，但 `phase=fetch_album`、`operationElapsedMs` 持续增长：主事件循环还在运行，停留在异步读取／SDK 等待路径；仅凭这一点不能区分网络、Telegram 或 SDK 重连。
2. 出现 `worker_main_thread_unresponsive`：主线程连控制检查和超时定时器都无法正常调度。`mainStage=control_read/heartbeat_write/...` 表示最后停留的同步边界；`mainStage=operation` 表示当时在操作调用中。边界和 CPU／内存是定位线索，不是自动断言 SQLite、网络或 GC 就是根因。
3. Web 显示已排队，但快照中 Worker 心跳很旧，且没有 Worker 的 `job_control_detected`：没有证据表明旧执行已经处理控制变化；不要把 Pending 误认为已经恢复执行。若 `workerCurrentJobId` 是另一个任务，唯一 Worker 还占用在那个任务上。
4. 连独立诊断都停止：检查 `worker-container-state.json` 的 `Running`、`OOMKilled`、`ExitCode` 和退出时间。诊断线程无法在整个进程／容器被杀、宿主机停止调度或日志管道阻塞时保证输出；不能把“没有日志”直接断定成某一种原因。`worker_diagnostics_failed` 表示诊断线程自身出错，这时也不能用缺失的诊断推断任务状态。

独立线程直接写标准错误文件描述符，不经过主事件循环转发，也不读取 SQLite、会话或消息正文。它只负责观察，不会自动杀进程、改变任务状态或重发消息。

暂停后不再开始下一次 RPC。普通读取／限速等待会检查控制状态；已发出的发送、媒体传输和连接不能可靠撤回，会等待返回或无进展超时，期间仍有心跳和等待日志。媒体有进度时会续期，长时间主动限速不计入网络超时。

仍由当前 Worker 持有的 running 任务在超时后会变成 failed；不会自动重试结果不明的发送，也没有新增 failed 任务的 Resume 入口。若期间已暂停或恢复排队，则保留该控制状态。这里修复的是无限等待和旧执行继续推进的问题，不代表所有崩溃恢复／部分相册恢复问题都已解决。

Compose 为每个服务配置 10 MB × 5 的日志轮转，Worker 使用 `restart: unless-stopped`。这些设置需部署更新后的 Compose 文件才生效；日志保留时长取决于任务量，不保证固定天数。没有等待日志且心跳也停止时，应进一步检查进程退出、OOM、磁盘／SQLite 和宿主机负载；不要仅因没有新发送就断定网络请求卡住。

### 5. 升级、指定版本与迁移现有部署

每次推送到 `main` 后，先等待 Actions 构建成功，再在服务器的部署目录执行：

```bash
docker compose pull
docker compose up -d --no-build
docker compose logs --tail=100 web worker
```

不再使用 `docker compose up -d --build`。镜像拉取不会替换运行中的容器，`up` 才会应用更新，更新时服务可能短暂中断。

默认使用 `latest`。如需固定版本，在服务器 `.env` 中增加 `IMAGE_TAG=完整Git提交ID`，再执行相同更新命令。此后部署保持该版本；恢复跟随最新镜像时，将其改为 `IMAGE_TAG=latest`。Web 和 Worker 始终使用同一标签。

从源码构建方式迁移时，先等待首次镜像发布成功，再在**原部署目录**替换 `docker-compose.yml` 并执行更新命令，保留原 `.env`、`data/` 和 Compose 项目名。如果必须移动部署目录，应先停止旧 Web 和 Worker，再完整迁移数据及配置，避免新旧 Worker 同时运行。

升级前请备份数据库和对应密钥；需要一致的文件备份时先停止 Web 和 Worker。指定旧镜像可以回退程序，但不保证旧版本兼容升级后的数据库，必要时需恢复配套的数据备份。

## 基本使用流程

1. 打开管理后台。
2. 创建一个 Telegram 账号记录。
3. 使用手机号发起 Telegram 登录。
4. 完成验证码校验，如有需要再完成两步验证。
5. 刷新该账号的会话或频道列表。
6. 创建同步任务，设置源频道、目标频道、执行模式、顺序和消息 ID 范围。
7. 保持 Worker 运行，并在后台查看任务进度与心跳状态。

## 当前限制

- 单机只启动一个 Worker 服务。调度器为每个有可执行任务的帐号启动一个子进程，不同帐号并行，同一帐号一次只执行一个任务。暂停后旧连接清理完毕才会领取该帐号的下一项任务。队列清空后子进程退出，内存用量随并行帐号数增加。
- `forward` 模式：相册会按 `groupedId` 拉取同组消息并整组转发（受任务 ID 区间与媒体/文本过滤约束）。
- `copy` 模式：支持纯文本与单条媒体复制；**相册整组复制**尚未实现，`copy` 下遇到相册时仍按单条消息处理，可能无法完整还原整组相册。
- 相册策略（仅作用于**相册/媒体组**内的消息选择，不影响非相册单条消息）：
  - `full_group`：以完整相册为单位决定通过或跳过，不按过滤结果拆组。组内 caption 按消息 ID 顺序用换行合并后做文本过滤：命中黑名单则整组跳过，设置白名单时需整组文本命中才通过。任一成员不符合媒体类型过滤，或相册跨越任务 ID 范围边界，也整组跳过；仅为范围内成员记录跳过，不发送范围外消息。全部通过后，`forward` 一次转发完整相册；`copy` 仍逐条复制。
  - `captioned_only`：组内只处理带说明文字的那一条，同组其余条目记为跳过。
- Telegram 登录流程中，等待验证码或两步验证确认时使用的临时 `phoneCodeHash` 和 Telegram 会话字符串会加密持久化到 SQLite；手机号仍按账号元数据保存，整体仍只适合当前单机部署模型。

## 本地开发

```bash
npm install
npm run dev          # Web
npm run worker:dev   # Worker（读取 .env.local）
npm run lint
npm run typecheck
npm test
```

## 架构与维护记录

- [架构决策记录（ADR）](docs/adr/README.md)：根据 Git 历史重建，区分代码事实、分析、待确认事项和维护者补充背景。
- [技术债务与待决事项](docs/technical-debt.md)：按当前单机使用目标整理的风险、建议及验收条件，不代表已发生事故或已完成修复。
- [恢复正确性分阶段计划](docs/recovery-plan.md)：先修结果、计数和停止协议，再开放失败任务继续；目前仅计划，未实施代码改动。
