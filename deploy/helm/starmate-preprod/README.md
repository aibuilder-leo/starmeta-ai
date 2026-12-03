# 星伴预发 Helm Chart

公司 OIDC 只读预览和内部 Redis 可以放在同一 release，分别用 `preview.enabled` 和 `redis.enabled` 启用。使用 `starmeta` 作为 release 名时，集群内保留 `starmeta-rd-p1-preview` 和 `starmeta-redis` 两个客户端 Service 名。

真实地址、镜像仓库、Secret 名、存储类和现场 values 保存在 Git 忽略的 `.local/deploy/`。模板从现有 Secret 引用凭证。两个镜像均使用 `repository@sha256:digest`。

## 内部 Redis

Redis 采用单副本 StatefulSet、PVC、AOF 和 ACL。客户端连接 `<release>-redis:6379`。StatefulSet 通过配套的 headless Service 获取稳定地址。两项 Service 都使用集群内 DNS。

`redis.existingSecret` 引用同命名空间的 Secret。`users.acl` 包含客户端 ACL 和只用于探针的 `health` 用户，`probe-password` 提供该用户的密码。连接应用从其自身的 Secret 接收 `REDIS_URL`。

`redis.ingressPeers` 填入实际调用方的 namespace 和 Pod 选择器。若同命名空间的调用方已有出站限制，可用 `redis.clientEgressPodSelector` 给这些 Pod 补充到 Redis 的 TCP 6379 出站许可。外部命名空间的调用方沿用各自的出站策略。

## OIDC 只读预览

从 [公开源码仓库](https://github.com/aibuilder-leo/starmeta-ai) 的目标发布提交构建只读预览镜像。在该提交的干净检出目录运行以下命令。

```sh
docker build --file deploy/Dockerfile \
  --build-arg STARMATE_P1_PREVIEW_BUILD=1 \
  --label org.opencontainers.image.source=https://github.com/aibuilder-leo/starmeta-ai \
  --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
  --tag starmate-rd-preview:local .
```

发布后，将镜像仓库地址和注册表返回的镜像清单摘要分别填入 `preview.image.repository` 和 `preview.image.digest`。

使用同一源码版本中的 `apps/rd-server/scripts/p1-preview-prepare.ts`，从一致的 SQLite v9/v10 备份和试点 viewer 清单准备影子库，再将独立 PVC 填入 `preview.snapshotClaim`。影子库放在卷的 `data/` 子目录，UID/GID 10000 需要读写该目录。预览使用影子库保存登录挑战和会话。

| 配置 | 内容 |
| --- | --- |
| `preview.publicOrigin` | 现有 TLS Ingress 路由到预览 Service 的 HTTPS 源，格式为 `https://<host>` |
| `preview.oidc.issuer` | 公司身份源的 HTTPS 地址 |
| `preview.oidc.clientSecretName` | 含 `client-id`、`client-secret` 的 Secret |
| `preview.oidc.sessionSecretName` | 含 `challenge-key`、`csrf-key` 的 Secret |

挑战和 CSRF 密钥各使用独立的 32 字节随机值，以无填充 base64url 编码。现有 HTTPS 入口将 Web 根路径和 `/rd-api/` 交给 `<release>-rd-p1-preview:80`，保留路径前缀、查询参数、Cookie 和重定向。应用从 `preview.publicOrigin` 派生回调地址。在身份提供方将 `https://<host>/rd-api/api/auth/callback` 登记到该客户端，并核对 `<host>` 与现行 Ingress 一致。

## 渲染与接管

在仓库根目录使用部署值渲染清单，将 `<namespace>` 换成部署命名空间。

```sh
helm lint deploy/helm/starmate-preprod --strict -f .local/deploy/preprod-values.yaml
helm template starmeta deploy/helm/starmate-preprod --namespace '<namespace>' \
  -f .local/deploy/preprod-values.yaml
```

如集群已存在同名资源，先核对对象归属、Service 名、StatefulSet 的卷模板和现有 PVC。Helm 模板保留这些名称，接管存量对象需要按集群发布流程另行操作。

预发验收分别核对 Redis 的 Pod 和端点、实际调用方的连接、公司账号登录、项目可见性及业务写请求的 403 响应。
