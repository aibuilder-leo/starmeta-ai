# 在生产工作台部署 Galaxy 主动接单

适用于 Linux/amd64 的可写星伴工作台。已有接单配置的升级只需第 1、3、4 步。首次挂载还需第 2 步。交接包附有两张镜像的摘要和源码版本，无需在个人电脑上长期运行任何服务。仅在有权使用这两张镜像的环境内分发。请单独申请项目、模型和仓库权限。

**同一批卡片只开一个生产入口。** 预发和本机不要挂载这份接单配置或生产令牌。若要换机器，先停旧实例并核对任务、分支与评审，迁移原数据或按[生产接单与环境切换](../README.md#生产接单与环境切换)交接。不同数据库没有共享锁。预发不会在生产故障时接管。

## 1. 准备工作台和发布版本

使用 Bash、Python 3.10+ 和 kubectl。部署账号需要读取和更新目标 Deployment、查看 Pod、在 workbench 容器执行检查。仅首次安装或轮换凭证需要创建 Secret。以下命令在同一 Bash 会话执行，替换示例值。准备好短暂的重启窗口。

```bash
set -eo pipefail
# 在交接包的 galaxy 目录执行。使用源码时进入 deploy/galaxy，先按文末步骤取得 release.json。
KIT=$PWD
RELEASE="$KIT/release.json"
if [[ -f SHA256SUMS ]]; then shasum -a 256 -c SHA256SUMS; fi
python3 -B "$KIT/test_manage.py"
CTX=team-production
NS=workbench
APP=starmeta
ORIGIN=https://workbench.example.test
K=(kubectl --context "$CTX" -n "$NS")
extra=()
```

- 还没有工作台时，先按[可写工作台部署说明](../README.md)准备 OIDC、路由、运行时 Secret、数据卷和沙箱 RBAC。用 [Helm 配置](../helm/starmeta/values.yaml)设置 `mode: writable`、`image`（取 release.json 的 image）、`writable.authSecret`、`writable.runtimeSecret`、`writable.dataClaim` 和 `writable.serviceAccountName`。可用 `helm install "$APP" "$KIT/../helm/starmeta" --kube-context "$CTX" -n "$NS" -f /private/team-values.yaml --wait` 安装新实例。已有实例跳过此命令。后续用脚本升级时，避免 Helm 或 GitOps 同时覆盖这个 Deployment 的镜像及挂载。
- 工作台用 `writable.nodeSelector` 落在能经 EIP 访问 Galaxy、EzOne 和模型的节点。可选 GitHub 连接器用自己的 `githubConnector.nodeSelector` 选择公网 NAT 子网。逐节点确认 DNS、TLS 和目标 API 可达。不要把仓库或模型凭证交给沙箱。
- 工作台须为单个就绪的 workbench 容器、单副本 Recreate、镜像按摘要固定、`/data` 独占可写 PVC、两库齐全且主库为 v18、v19 或 v20。`pin` 从指定提交读取目标版本。允许升级到受支持的更高版本或重新发布相同版本，不允许直接降级。旧发布清单没有 `schema` 字段时按 v18 处理，不能用于已升级至 v19 或 v20 的数据库。升级或重发前先核对影子试验和沙箱回收状态。保留旧镜像、旧 Secret 和独立备份。检查 PVC 有备份、副本恢复演练和检出所需空间。应用入口的 `ORIGIN` 须等于 `STARMATE_P1_PUBLIC_ORIGIN`，只含协议、主机和可选端口，忽略路由前缀。
- 按 [env.example](../env.example) 配好真实 DSH、模型地址、密钥与名称。要求最高思考强度时，先核实网关支持，设置 `STARMATE_REASONING_MODELS` 为包含该模型名称的 JSON 数组，`STARMATE_MODEL_FIXED_EFFORT=max`。脚本只设置自动修复执行阶段的超时，默认 45 分钟。
- 配好 `STARMATE_K8S_*` 的 API 地址、令牌文件、沙箱命名空间、账号、节点选择器和镜像。新环境用 release.json 的 sandbox，设置 `STARMATE_K8S_SANDBOX_REQUIRED=1`。先单独验证 Pod 提供方，获准后启用 `STARMATE_PROVIDER_PROBE_AUTHORIZED=1`。平台若另外保存了沙箱镜像，先核对并更新为同一摘要。
- 由项目负责人在可写工作台接入 EzOne 仓库，登记能在独立沙箱执行的必需测试，分配有编码和评审能力的员工。先确认项目检出、基线分支和测试成功。

## 2. 首次挂载或轮换

在仓库外仅本人可访问的目录准备以下三个普通文件，权限均为 0600。使用本地安全编辑器或凭证管理器。不要把令牌放进命令行、版本库、聊天或交接包。

| 文件 | 填写内容 |
| --- | --- |
| `projects.json` | 复制 [projects.example.json](projects.example.json)。填写星伴项目 ID、工作台源、负责人签发方和星伴内部用户 ID。核对 Galaxy 空间、项目、需求、新版经办人编号与账号。收窄 `repairPaths`。填写 EzOne 源、公司、仓库路径、目标分支和 Git 用户名，保留容器路径。 |
| `galaxy.json` | JSON 对象只含 `origin` 和 `token`。使用项目、需求可读且能读取问题列表的只读 Key。 |
| `ezone.env` | 四行无引号的 `名称=值`，依次为 `EZONE_BASE_URL`、`EZONE_COMPANY_NAME`、`EZONE_REPOSITORY`、`EZONE_ACCESS_TOKEN`。前三项匹配配置，令牌需能读仓库、推任务分支和建评审。核对分支保护及 CI 触发规则。 |

```bash
PRIVATE=/private/team-intake
SECRET=galaxy-team-v1
EZ_ORIGIN=https://ezone.example.test
bash "$KIT/secret.sh" "$CTX" "$NS" "$SECRET" "$PRIVATE"
# 核对服务端预检的对象名，再创建不可变 Secret。
bash "$KIT/secret.sh" "$CTX" "$NS" "$SECRET" "$PRIVATE" --apply
extra=(--install-secret "$SECRET" --ezone-origin "$EZ_ORIGIN")
```

只有初始化容器读取原始 Secret，主容器以只读方式使用内存卷中的私有文件。轮换时换新名称，留旧版本供回退。已有 PVC 登记的工作台直接沿用原挂载，不传 `--install-secret`，该参数不会覆盖 PVC 登记。

## 3. 预检和部署

先关闭「自动接单」，等已接任务、模型会话和消息处理结束，通知使用者暂停发起新任务。若有在途工作，脚本会拒绝发布。记录上一个版本号和本次输出的备份目录。

```bash
GEN=$("${K[@]}" get deploy "$APP" -o jsonpath='{.metadata.generation}')
PREV=$("${K[@]}" get deploy "$APP" -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}')
printf 'generation %s, previous rollout %s\n' "$GEN" "$PREV"
deploy=(python3 -B "$KIT/manage.py" rollout --context "$CTX" --namespace "$NS"
  --deployment "$APP" --origin "$ORIGIN" --generation "$GEN" --release "$RELEASE" "${extra[@]}")
"${deploy[@]}"
# 核对目标、版本和备份目录后才执行下一行。
"${deploy[@]}" --apply
```

预检会读取运行状态，向 API Server 提交 dry-run。正式部署会再次检查空闲状态、Deployment 身份、版本和旧镜像。旧实例停止后，初始化容器核对新镜像源码，使用旧镜像成对备份主库和聊天库，演练恢复，再准备接单文件。工作台启动后检查镜像、源码、备份回执及 `/readyz`。如检测到并发更新，重新核对现场再生成命令。

## 4. 验收、开关和回退

1. 登录目标工作台，进入项目的「主动接单」。首次先选「仅观察」，确认显示「星伴直连 Galaxy」，检查至少两轮同步、问题号、经办人和授权范围。同步约每分钟一次。
2. 选「自动接单」、员工、期限和滚动额度。需要修复才勾选「分析并生成修复补丁」。获准创建真实评审后再勾选「独立验证通过后，推送修复分支并提交 EzOne 评审」，点击「授权自动接单」。已有授权只需恢复原开关。不会回写 Galaxy 或合入目标分支。
3. 用授权后符合条件的新卡验收。核对只建一个任务，独立验证通过后只有一个任务分支、一条待审记录，目标分支未动。重启后检查同一任务 ID 和开关。若提交响应不确定，先查 EzOne 的分支和评审，避免重复提交。
4. 关闭「自动接单」会保留同步、已接任务和原授权期限。重开时复查关闭期间符合条件的卡片。要停止同步并收回在途授权，用「撤销授权」。已推送的分支或评审需要单独处理。
5. 部署未就绪时用 `"${K[@]}" get pods` 和初始化容器状态定位。确认没有后续变更、在途任务或不兼容的数据迁移，核对上一步保存的 PREV 和旧版授权行为，再用 `"${K[@]}" rollout undo "deployment/$APP" --to-revision="$PREV"` 并等待 `"${K[@]}" rollout status "deployment/$APP"`。**回退代码不会回退数据库或外部评审。** v19 不能直接切回 v18 镜像，先按[双库恢复说明](../README.md#双库升级和恢复)在隔离目录核验备份与新增记录。若旧版不认识自动开关，先撤销授权。需要恢复数据时先停写并对账，按备份记录成对恢复两库，禁止覆盖运行中的 PVC。

## 可选验收和构建

在获准的空闲环境执行大包测试。控制面临时目录建议预留至少 2 GiB。会创建并回收真实工作和验证 Pod，使用随机数据与本地 Git 仓库，不调用模型或推送代码。

```bash
"${K[@]}" exec -i "deploy/$APP" -c workbench -- node --input-type=module --import tsx - < "$KIT/probe.mjs"
```

查看两个 released 和 PASS 事件。工作与候选包按 Git bundle 编码前的字节数计，各限 200 MiB（209,715,200 字节）。探针同时检查超限 1 字节被拒绝，`exactBoundary` 表示此次生成的有效包是否恰好命中上限。检查点、单文件和原生 E2B 仍保留各自限制。

若无法拉取交接包中的镜像，在 StarMate Git 仓库的 `deploy/galaxy` 目录从已审阅的提交构建。使用 Git、uv、Docker Buildx 和已登录的目标镜像仓库。选用含 `uv.lock` 和 `src/ezone_mcp` 的 ezone-mcp 版本。构建上下文从 Git 提取，不包含本机运行配置。准备模式不会推镜像。

项目的测试如需额外的纯 JS 依赖，可以在构建时设置下列两个可选变量。将目标仓库固定在审阅过的提交，单独准备只含获准公开分发的原始 npm 压缩包的目录。例如测试使用 `yaml` 时，提供与锁文件一致的 `yaml-2.9.1.tgz`。只支持项目直接固定版本、无运行时依赖、无作用域的平台无关包。构建时核对 pnpm 锁文件的 SHA-512，镜像只增加包文件及两份清单的摘要。所有使用该镜像的沙箱都能看到这些包，勿放私有材料。

工作及验证 Pod 都在导入时核对 `package.json` 和 `pnpm-lock.yaml`。两者内容完全匹配且 Git 忽略 `node_modules/`、目录尚不存在时才复制依赖。沙箱不联网安装也不运行安装脚本。清单有变需重新构建，部署前先用批准的命令验证所需依赖齐全。

```bash
export EZ_MCP_DIR=/private/src/ezone-mcp
export EZ_MCP_REV=$(git -C "$EZ_MCP_DIR" rev-parse HEAD)
export CONTROL_REPO=registry.example.test/team/workbench
export SANDBOX_REPO=registry.example.test/team/workspace
export RELEASE_FILE=/private/releases/team-release.json  # 新文件，父目录需已存在
# 需要离线包时一起设置
# export SANDBOX_PROJECT=/private/src/target
# export SANDBOX_NPM_PACKS=/private/reviewed-packages
bash ./build.sh --prepare
# 核对两个提交和目标仓库，再构建并推送。
bash ./build.sh
RELEASE=$RELEASE_FILE
```

已有配套镜像时也可在源码仓库运行 `python3 -B manage.py pin --revision HEAD --image "$CONTROL_DIGEST" --sandbox "$SANDBOX_DIGEST" > "$RELEASE"`。两个参数均使用完整的 `仓库地址@sha256:摘要`。打包前核对目标集群有拉取权限。
