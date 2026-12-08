# 星伴部署

使用 [Dockerfile](Dockerfile) 构建 RD 控制面镜像。[容器环境模板](env.example) 列出了常规控制面所用的配置项。OIDC 只读工作台可以通过 [Helm Chart](helm/starmeta/Chart.yaml) 部署。

## GitHub App 单仓授权

1. 在组织下注册或选用供星伴使用的 GitHub App。仓库权限只授予 `Contents: Read and write` 和 `Pull requests: Read and write`，并保留 GitHub 自动授予的元数据读取权限。安装时选择 **Only select repositories** 和获准的交付仓库。[GitHub App 安装说明](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app)
2. 在控制面设置 `STARMATE_PUBLISHER=github`、`GITHUB_REPO` 和 `GITHUB_HTTP_REMOTE`。填入 App ID（`GITHUB_APP_ID`），将私钥通过部署 Secret 只读挂载到控制面，并通过 `GITHUB_APP_PRIVATE_KEY_FILE` 指定路径。使用 App 时将 `GITHUB_TOKEN` 留空。
3. 平台管理员在星伴登记同一个仓库的受管检出和 GitHub 仓库标识。项目负责人确认云端检出、指定实际测试命令并绑定员工。发布时，控制面按仓库查找 App 安装，并申请仅限该仓库的短期令牌。工作项仍须通过原有闸门和候选验证，发布器将已验提交推到任务分支并创建 PR。[GitHub App 安装令牌说明](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

### 从星伴接入项目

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

  正式恢复时先停止服务（单副本缩容到 0），把校验过的备份复制为数据目录中的 `starmate.sqlite`，再启动服务。
