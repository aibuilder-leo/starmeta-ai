# 星伴部署

使用 [Dockerfile](Dockerfile) 构建 RD 控制面镜像。[容器环境模板](env.example) 列出了常规控制面所用的配置项。OIDC 只读工作台可以通过 [Helm Chart](helm/starmeta/Chart.yaml) 部署。

## GitHub App 单仓授权

1. 在组织下注册或选用供星伴使用的 GitHub App。仓库权限只授予 `Contents: Read and write` 和 `Pull requests: Read and write`，并保留 GitHub 自动授予的元数据读取权限。安装时选择 **Only select repositories** 和获准的交付仓库。[GitHub App 安装说明](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app)
2. 在控制面设置 `STARMATE_PUBLISHER=github`、`GITHUB_REPO` 和 `GITHUB_HTTP_REMOTE`。填入 App ID（`GITHUB_APP_ID`），将私钥通过部署 Secret 只读挂载到控制面，并通过 `GITHUB_APP_PRIVATE_KEY_FILE` 指定路径。使用 App 时将 `GITHUB_TOKEN` 留空。
3. 平台管理员在星伴登记同一个仓库的受管检出和 GitHub 仓库标识。项目负责人确认云端检出、指定实际测试命令并绑定员工。发布时，控制面按仓库查找 App 安装，并申请仅限该仓库的短期令牌。工作项仍须通过原有闸门和候选验证，发布器将已验提交推到任务分支并创建 PR。[GitHub App 安装令牌说明](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

### 从星伴接入项目

三栏工作台在「工作回放」旁提供项目入口。个人接入默认关闭。可写 OIDC 环境显式设置 `STARMATE_P1_SELF_ENROLLMENT=1` 或 Helm 的 `writable.selfEnrollment=true` 后，个人和管理员默认打开同一个单地址表单。只读预览、本机开发和平台管理权限保持原状。

- 仅接受 GitHub 或已配置的 `STARMATE_EZONE_ORIGIN` 上不含凭证的 HTTPS 克隆地址。按登录身份保存待授权记录，当前账号可查看和移除。它们不会出现在项目或派活列表中。关闭功能可隐藏入口和停用个人接口，已有待授权记录会保留。
- HTTP 入口只保存地址。Ezone 尚未提供个人权限核验。个人流程不会使用后台凭证、接受服务器路径或指定他人作为负责人。
- 个人 GitHub 检出要求部署为 HTTPS、已配置下述 GitHub App 用户授权且仓库与配置匹配。用户登录的 OIDC 邮箱和 GitHub 已验证邮箱必须匹配。服务端使用 [GitHub 用户授权](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) 核对[本人已验证邮箱](https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user)、仓库读取权限和[默认分支基线](https://docs.github.com/en/rest/branches/branches#get-a-branch)。条件不足时保留待授权状态。授权绑定当前登录会话和仓库，不调用安装令牌，不保留个人令牌，不开放自动接收和发布。检出完成后仅当前用户成为首任负责人。

#### 平台管理员登记

管理员可选择「平台管理员登记」使用下列流程。拥有已有项目不授予平台登记权限。企业工作台使用 HTTP 时不能在页面提供远端访问凭证。请勿通过聊天或工单传递令牌。

- GitHub 一键授权在以上 App 配置基础上填写 `GITHUB_APP_SLUG`、`GITHUB_APP_CLIENT_ID`、`GITHUB_APP_CLIENT_SECRET`。在 App 管理页启用 **Request user authorization (OAuth) during installation**，登记工作台的 HTTPS 地址加 `/rd-api/api/repository-connections/github/callback` 为 Callback URL。星伴校验登录者对同一个安装和仓库的权限后检出仓库。
- 有 GitHub Token 的管理员可在「接入项目 → GitHub」选择 Token。企业部署配置独立的 `STARMATE_REPOSITORY_CREDENTIAL_KEY` 后，星伴按项目加密保存 Token，发布时使用该项目的连接。
- Ezone 管理员设置 `STARMATE_EZONE_ORIGIN` 后，可在「接入项目 → Ezone」使用用户名与具有仓库读取权限的 Git Token 进行 HTTPS 检出。令牌仅用于本次检出。Ezone 评审发布需要独立验证。
- 在项目运行页打开「自动接收 GitHub Issue 和 PR」后，星伴从启用时间开始增量检查并去重。轮询需要仓库 Issues 和 Pull requests 读取权限。GitHub App 的事件令牌另申请这两项读取权限。需要实时接收时，可以在 GitHub 配置 Issues 和 Pull requests Webhook，将 Payload URL 指向公网可访问的 HTTPS 地址加 `/rd-api/hooks/github`，并设置 `STARMATE_GITHUB_WEBHOOK_SECRET`。已接收事件显示在项目的 GitHub 来源，派活仍由有项目权限的人确认。

### 在公网节点池接收 GitHub 事件

可写工作台可通过 Helm 的 `githubConnector.enabled` 启用独立连接器。使用 `githubConnector.nodeSelector` 和 `githubConnector.tolerations` 选择可以访问 `github.com` 和 `api.github.com` 的节点池。连接器使用 HTTPS 访问 GitHub，只提供同命名空间的 ClusterIP 服务。工作台入口可以继续使用已登记的内网 HTTP OIDC 回调。

- `githubConnector.repository` 配置已授权的 `owner/repo`。GitHub App 安装仅选该仓库，并具备 Contents、Issues 和 Pull requests 读取权限。
- `githubConnector.appSecret` 引用含 `app-id`、`app.pem` 的 Secret。私钥只挂载给连接器。`githubConnector.tokenSecret` 引用独立的 Secret，其中 `token` 为 32 个随机字节的十六进制表示，用于工作台访问连接器。
- `githubConnector.ownerProject` 指定 `STARMATE_P1_PROJECT_OWNERS` 已登记的项目 ID。工作台启动后在后台检出 GitHub 仓库，检出成功后创建项目、登记该 OIDC 项目负责人并开启收件。检出失败会自动重试，日志事件为 `github_connector_enrollment_failed`。之后工作台每分钟检查一次新 Issue 和 PR，项目负责人可以关闭收件。
- 连接器使用单仓只读安装令牌检出基线和接收事件。该连接支持查看来源与人工确认派活。推送分支和创建 PR 需要独立的 GitHub 发布接线。

## 由服务端接入 Ezone

可写工作台可以从受控的部署配置接入一个 Ezone 仓库。控制面通过 HTTPS 读取仓库，工作台可使用已登记的内网 HTTP 入口。

| 环境变量 | 配置 |
| --- | --- |
| `STARMATE_EZONE_ORIGIN` | Ezone 实例的 HTTPS origin |
| `STARMATE_EZONE_ENROLLMENT_REPOSITORY` | 获准接入的 HTTPS Git 仓库地址 |
| `STARMATE_EZONE_ENROLLMENT_USERNAME` | Git 认证用户名 |
| `STARMATE_EZONE_ENROLLMENT_TOKEN_FILE` | 控制面只读挂载的 Git 读取凭证文件的绝对路径 |
| `STARMATE_EZONE_ENROLLMENT_OWNER_PROJECT` | 已在 `STARMATE_P1_PROJECT_OWNERS` 登记的项目 ID |

工作台在后台检出仓库，成功后登记目标项目和指定的 OIDC 负责人。失败时后台重试，可查看 `ezone_enrollment_failed` 日志。相同仓库重复启动时复用已登记的项目。凭证仅用于初次检出，项目数据库和 Git 配置不保存凭证。

在三栏工作台左侧打开对应项目，概览会列出检出授权、必需的测试命令和绑定员工的在线状态。Ezone 连接当前只完成仓库检出，评审发布尚未接入。切换输入框下方的项目只影响新会话，历史对话仍按原项目展示工作动态。

## 准备只读工作台

1. 使用 `--build-arg STARMATE_P1_PREVIEW_BUILD=1` 构建镜像，将其发布到集群能拉取的镜像仓库。部署时使用 `registry.example.invalid/starmeta@sha256:<digest>` 形式的镜像引用。
2. 在部署命名空间准备一个可由 UID/GID 10000 写入的 PVC。用工具准备独立的业务快照与查看者名单，再把生成的 `starmate-p1-preview.sqlite` 放在卷根目录。工作台使用 SQLite 保存登录状态，卷须可写。

   ```sh
   pnpm exec tsx apps/rd-server/scripts/p1-preview-prepare.ts \
     --source "$SOURCE_DB" --shadow-dir "$SNAPSHOT_DIR" --viewers-file "$VIEWERS_FILE"
   ```

   `SOURCE_DB` 是获准用于预览的源数据库，`SNAPSHOT_DIR` 是输出目录，`VIEWERS_FILE` 是部署方维护的 [项目查看者清单](../apps/rd-server/src/p1/preview-snapshot.ts)。
3. 在同一命名空间准备 OIDC Secret，填入下列环境变量键对应的值。两个会话保护密钥使用独立的 32 字节随机值，并以无填充 Base64URL 编码。

   | Secret 键 | 内容 |
   | --- | --- |
   | `STARMATE_P1_PREVIEW_PUBLIC_ORIGIN` | 浏览器访问工作台的 origin，默认使用 HTTPS |
   | `STARMATE_P1_PREVIEW_OIDC_ISSUER` | 身份提供方的 HTTPS issuer |
   | `STARMATE_P1_PREVIEW_OIDC_CLIENT_ID` | OIDC 客户端 ID |
   | `STARMATE_P1_PREVIEW_OIDC_CLIENT_SECRET` | OIDC 客户端凭证 |
   | `STARMATE_P1_PREVIEW_CHALLENGE_KEY` | 登录挑战保护密钥 |
   | `STARMATE_P1_PREVIEW_CSRF_KEY` | CSRF 保护密钥 |

4. 为浏览器入口配置路由，将请求转给本 Chart 的 ClusterIP Service 端口 `4010`。在身份提供方登记该 origin 下的 `/rd-api/api/auth/callback`。默认使用 HTTPS。

内网只读工作台可通过 `--set allowHttp=true` 开启 HTTP 模式。Secret 中的工作台 origin、入口路由和登记的回调地址都使用 HTTP。身份提供方和服务端令牌交换继续走 HTTPS。授权码和会话 Cookie 在浏览器到工作台之间明文传输。

## 安装

```sh
helm upgrade --install starmeta deploy/helm/starmeta \
  --namespace "$NAMESPACE" \
  --set-string image="$IMAGE_REF" \
  --set-string oidcSecret="$OIDC_SECRET_NAME" \
  --set-string snapshotClaim="$SNAPSHOT_CLAIM_NAME" \
  --wait
```

`NAMESPACE` 为已有部署命名空间。私有镜像可以通过 `imagePullSecret` 引用同一命名空间中的拉取凭证。升级使用单副本重建策略，避免两个控制面同时打开同一 SQLite 卷。

通过配置的入口用 OIDC 账号登录，并验证账号只能查看已分配的项目。实际部署配置、数据库、身份信息和凭证保存在部署环境或 Git 忽略的 `.local/deploy/` 目录。Chart 在同一命名空间引用现有的快照 PVC 和 OIDC Secret。

## 可写企业工作台

1. 使用 `--build-arg STARMATE_P1_WRITABLE_BUILD=1` 构建镜像并按摘要固定引用。
2. 准备 UID/GID 10000 可写的数据 PVC。建议再准备一块位于其他存储上的 PVC 作为备份异地副本。
3. 准备认证 Secret，键名即环境变量名：`STARMATE_P1_PUBLIC_ORIGIN`、`STARMATE_P1_OIDC_ISSUER`、`STARMATE_P1_OIDC_CLIENT_ID`、`STARMATE_P1_OIDC_CLIENT_SECRET`、`STARMATE_P1_CHALLENGE_KEY`、`STARMATE_P1_CSRF_KEY`，以及可选的 `STARMATE_P1_PLATFORM_ADMINS`、`STARMATE_P1_PROJECT_OWNERS`。模型、代码托管与沙箱配置放在另一个 Secret，键名见 [容器环境模板](env.example)。
4. 安装：

   ```sh
   helm upgrade --install starmeta deploy/helm/starmeta \
     --namespace "$NAMESPACE" \
     --set mode=writable \
     --set-string image="$IMAGE_REF" \
     --set-string writable.authSecret="$AUTH_SECRET_NAME" \
     --set-string writable.runtimeSecret="$RUNTIME_SECRET_NAME" \
     --set-string writable.dataClaim="$DATA_CLAIM_NAME" \
     --set-string writable.backupMirrorClaim="$MIRROR_CLAIM_NAME" \
     --wait
   ```

   使用 Pod 沙箱时，用 `writable.serviceAccountName` 指定有权在沙箱命名空间创建 Pod 的服务账号。

平台管理员可以在“设置 → 紧急停用”中停止全部工作项。员工所属全部项目的负责人或平台管理员可以暂停员工。两种操作都会以操作人身份写入项目审计。

## 探针、日志与备份

- `/healthz` 只表示进程存活。`/readyz` 检查数据库可读、启动完成和调度器近期成功运行，失败时返回 503。可写模式的就绪探针使用 `/readyz`。
- 服务向标准输出写一行一个 JSON 的日志（错误写标准错误），包括 `http_request`、`scheduler_tick_failed`、`backup_completed`、`backup_mirror_failed` 等事件。错误只输出类型、错误码和脱敏后的摘要。用 `STARMATE_LOG_LEVEL`（`debug`、`info`、`warn`、`error`、`silent`）调整级别。
- 每日备份写入数据目录的 `backups/`，保留 7 份。设置 `STARMATE_BACKUP_MIRROR_DIR` 后，每份备份复制到该目录并校验摘要。复制失败时本机备份仍然保留，同时写审计 `backup.mirror_failed` 和错误日志。
- 定期做恢复演练。下面的命令校验最新备份，恢复到临时文件后检查完整性和关键表行数，不改动在线数据库。退出码 0 表示通过。

  ```sh
  pnpm exec tsx apps/rd-server/scripts/backup-drill.ts --dir /backup-mirror
  ```

  正式恢复时先停止服务（单副本缩容到 0），按下方双库恢复步骤还原同一份清单中的全部文件，再启动服务。

## 三栏界面和受控能力

前端从服务端返回的静态 HTML 读取配置。前后端分离的开发服务器使用浏览器选择。部署时通过环境配置控制，重启后重新载入页面。

| 配置 | 效果和回退 |
| --- | --- |
| `STARMATE_SHELL_DEFAULT` | 未设置时保留原入口，原工作台首页提供「试用三栏工作台」链接，`#/v3?shell=3` 可试用。记住选择后会移除地址中的切换参数，保留原路径及其他参数。设为 `on` 后新浏览器进入三栏，`shell=0` 可记住个人退出选择。设为 `off` 强制旧界面，优先于已存选择和地址参数。Helm 的 `writable.shellDefault` 初始为 `off`。切换界面不降级数据库。 |
| `STARMATE_V3_DESIGN_ROLE` | 设为 1 后开放方案岗位。只读方案需人工确认，转交前再校验派活权限和负责员工可用性。 |
| `STARMATE_MAX_PROJECT_SANDBOXES` | 正整数，默认 6。计入工作、验证、创建中与清理未确认的实例，给独立验证预留容量。上限 1 无法同时运行工作与验证实例。 |
| `STARMATE_COLLABORATION` | 模拟控制面可以本地试用。真实控制面须显式设为 1 并启用对话运行时，才处理群聊和会议材料。启用后，任务卡指定的评审员会在平台验证通过后，只读检查本版差异和测试摘要。送审材料限 32,000 字节。若逐行索引重复了大量代码，平台会在完整差异上直接标注新增行编号。材料仍超限、需要脱敏或无法定位证据时，任务群会提示人工核对。交叉检查不向仓库发评论，不代替验收。关闭后已有记录仍保留。 |
| `STARMATE_RESEARCH_ENDPOINTS` | 只填组织核准的 HTTPS 检索代理，多个地址用逗号分隔，使用首个代理。留空禁用。先确认问题文本可发往该代理，由网络策略限制出站目的地。 |
| `STARMATE_ASR_URL`、`STARMATE_ASR_MODEL`、`STARMATE_ASR_API_KEY` | 留空时录音不可用。仅配置批准的 HTTPS 语音服务，密钥由服务端注入。转写前须取得录音与传输音频的许可。音频上限 12 MiB，转写后仍需手动发送。 |
| `STARMATE_GITHUB_MENTIONS`、`STARMATE_GITHUB_MENTION_REPLY` | 默认关闭。前者为 1 时仍需项目单独启用、校验签名并核对账号和派活权限。后者为独立外发开关，启用前必须取得评论写入授权。 |
| `STARMATE_WPS_CARDS`、`STARMATE_WPS_CARD_ADAPTER`、`STARMATE_WPS_CARD_SIGNING_SECRET` | 默认关闭。只有获准的适配器已验上游签名、可以回写卡片、双方配置独立签名密钥并完成双人审批验证后才设为 1。普通消息回调和未验签字段不能用于批准。 |

### 双库升级和恢复

1. 可写服务只运行一个副本。控制库 `starmate.sqlite` 与对话库 `starmate-chats.sqlite` 共用数据卷。Helm 的 `writable.chatDatabasePath` 固定为 `/data/starmate-chats.sqlite`。切换前停止写入，保存旧镜像摘要、配置和同一时刻的两库备份。预览使用只读快照。
2. 每次备份以主文件命名，清单包含大小和 SHA-256。存在对话库时必须同时有同名的 `.chats.sqlite` 和对应摘要。用 `pnpm exec tsx apps/rd-server/scripts/backup-drill.ts --dir <备份目录>` 在临时目录校验两库。升级失败保持停机，查看启动错误和备份清单，避免用旧版本打开新结构。
3. 恢复时先停掉所有进程并保留故障现场，在空目录恢复同一份清单的主库与对话库，用上述运行文件名。不要混入旧的 WAL、SHM 或另一时刻的对话库。历史清单没有对话库时先确认当时是否已有对话数据。恢复与备份匹配的应用版本，核对完整性、项目和对话行数、只读访问、待交接和未确认清理任务，再恢复流量。

### 观测与告警

全局管理员通过未按项目或员工过滤的 `GET /api/metrics` 查看 `operations`。模型统计取本进程最近 5 分钟的调用，重启会清空。无样本时比率和 P95 为空。

- 当 `modelSamples` 大于 0 且 `modelFailureRate` 超过 20% 时，核查 `modelP95Ms`、用途和错误类别，不记录提示词或回复。
- `pausedHandoffs` 持续 30 分钟大于 0 时按暂停原因排查。恢复员工或权限后由有权限的成员重新转交。观察 `taskCardPauseRate`、`handoffPauseRate`、`parallelConflictRate` 及 `backlog`。
- 每分钟检查 `/readyz`。首轮宽限 2 分钟，调度、任务卡或方案交接超过 5 分钟没有心跳时告警。隔离提供方不可用时保持失败状态。
- 在获准的环境中用 `pnpm exec tsx apps/rd-server/scripts/import-evaluations.ts <CSV或JSON文件> <服务地址>` 导入外部评测。使用短期 `STARMATE_SESSION_TOKEN` 或配对的 `STARMATE_SESSION_COOKIE` 和 `STARMATE_CSRF_TOKEN`。从失败行号定位问题，不把会话或评语复制到共享日志。

`pnpm eval:replay` 评估真实模型对合成用例的表现。现场闭环命令 `pnpm test:real` 会启动可写企业实例，可能创建分支和 PR，仅在获准的独立环境使用。它只读取本地忽略目录中的 `real-loop.env`，要求 `STARMATE_REAL_LOOP_AUTHORIZED=1`、两个已登录的独立账号、指定仓库和专用沙箱。任一条件缺失都应先停止，保留失败或未验证状态。

## WPS 协作双人试点

仅在一个独立可写项目启用。用现有企业应用的机器人能力订阅长连接事件 `kso.app_chat.message.create`。确认应用可见范围、项目成员、群成员为同两人且群中只有这个机器人。需要应用授权读取用户和群成员、收发消息。停用其他同应用的长连接消费者，避免连接互相替换。

1. 两端分别挂载专用 CA 签发的双向 TLS 证书目录 `STARMATE_WPS_TLS_DIR`，文件为 `ca.crt`、`tls.crt`、`tls.key`。两端配置相同的 `STARMATE_WPS_COMPANY_ID` 和 `STARMATE_WPS_PILOT`。后者是 JSON 对象，包含 `projectId`、两条 `{userId, wpsUserId}` 组成的 `users` 和群内部 ID 数组 `groups`。空数组只启用私聊。真实值通过服务端密钥配置，双方核对配置摘要。
2. 在可访问 WPS 的隔离区以单实例运行 `node --import tsx apps/rd-server/src/wps-gateway-main.ts`。设置 `STARMATE_WPS_APP_ID`、`STARMATE_WPS_APP_SECRET_FILE` 和独立可写的 `STARMATE_WPS_DATA_DIR`。监听地址与端口由 `STARMATE_WPS_GATEWAY_HOST` 和 `STARMATE_WPS_GATEWAY_PORT` 控制，默认回环地址和 8443。只允许控制面访问。收件确认后立即清除正文，未确认正文保留约十分钟。需在 Pod 重建后保留未确认消息时挂载持久卷。
3. 控制面配置 `STARMATE_P1_MODE=writable` 和 `STARMATE_WPS_GATEWAY_URL`（内网 HTTPS 源），不挂载 WPS 应用密钥。首次登记要求项目尚未配置 WPS，两位成员的有效账号均能通过企业目录邮箱核验。仅当企业管理的 WPS 外部用户 ID 确实等于已验证邮箱用户名时，可在试点 JSON 中显式指定 `externalIdEmailDomain` 以核验缺少邮箱的成员。已有邮箱冲突时拒绝绑定。停用的连接不会自动重开。
4. 两位成员分别私聊机器人，或在指定群用客户端选择机器人并发送「@星伴 派活 为加法函数补一个测试」。任务草稿发给本人，群里只有查看私聊的提示。私聊回复「确认 八位确认码」或「取消 八位确认码」。有效期 30 分钟，卡片修改、成员关系或绑定变更后重新生成。风险审批和验收仍在工作台完成。任务进入待处理或结束状态时，只向有相应权限的成员私发编号、状态和链接，不补发启用前的历史通知。

如果长连接只推送群内提及，网关可设置 `STARMATE_WPS_PRIVATE_SYNC=1`。它每轮间隔五秒查询这两人各自与本应用的单聊，忽略启动前的历史消息，与长连接共用同一个收件箱，按会话和消息 ID 去重。无需订阅群聊全量消息。网关停机期间未推送的私聊需重发。

验收时同步检查连接日志、重复投递、非试点账号、未提及机器人的群消息、群成员变化和撤权。外发结果不明时保留记录，避免自动重复发送。回退前先停止网关，核对在途任务并备份工作库和对话库，再撤下控制面的网关与试点配置、证书挂载，恢复上一版本。保留原有绑定和投递记录供核查。

### WPS 协作桌面端免登

此功能默认关闭，依赖上面的双人试点和企业版 Web。两名成员必须已有公司账号和有效的项目绑定。WPS 登录后按本人在星伴的已有权限访问工作台，包括个人对话和获准访问的其他项目。试点项目用于核对身份，登录不会增加任何项目权限。

1. 准备独立于公司登录入口的 HTTPS 源，例如 `https://work.example.org`。两台试点终端都要能解析并信任其证书。仅允许受管反向代理访问后端，保留 Host，覆盖 X-Forwarded-Proto，关闭登录请求体和 Cookie 日志。保留原入口和 OIDC 回调。
2. 网关和控制面设置相同的 `STARMATE_WPS_WEB_ORIGIN`，取上述 HTTPS 源，不加末尾斜杠。控制面另设公开应用标识 `STARMATE_WPS_WEB_APP_ID`，须与网关应用一致。应用密钥仅挂载在网关。以 `VITE_RD_AUTH_MODE=oidc` 构建 Web。先部署网关，后部署控制面，核对原有机器人和公司登录。
3. 在原应用中核对用户基础信息权限 `kso.user_base.read`，登记 H5 可信域名和换码用的固定回调 `https://work.example.org/`，保留其他回调。仅将桌面端主页改成 `https://work.example.org/?wps=1#/v3`，选客户端内标签页，核对两人范围再发布。客户端需支持 [requestAccess](https://open.wps.cn/documents/app-integration-dev/wps365/client/web-jsapi/business/login/requestAccess)，首次使用可能需要本人授权。
4. 两人分别从 WPS 工作台进入，核对本人身份、私聊隔离和项目权限。检查换号、退出、取消授权和成员撤权。登录失败时可重试或回到原工作台。别把授权码放入地址、截图或工单。

每次从专用入口启动都会重新校验当前协作账号。独立的安全会话仅驻留于单实例内存，最长一小时，重启失效。本地绑定和成员版本随请求复查，另每 30 秒复核在职状态，复核失败即失效，超过 60 秒未核验也会失效。回退时先将 WPS 桌面主页恢复为原入口，再移除两端网页配置并按上述流程重启。无需回退账号或聊天数据库。
