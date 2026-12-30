# 星伴部署

使用 [Dockerfile](Dockerfile) 构建 RD 控制面镜像。[容器环境模板](env.example) 列出了常规控制面所用的配置项。OIDC 只读工作台可以通过 [Helm Chart](helm/starmeta/Chart.yaml) 部署。

## 平台统一模型

确认模型网关支持目标推理强度，将默认模型加入 `STARMATE_REASONING_MODELS`，再设置 `STARMATE_MODEL_FIXED_EFFORT`（`low`、`medium`、`high` 或 `max`）。此时私聊、群内回复和新任务统一使用 `STARMATE_MODEL_NAME` 和该强度，保留员工原有输出上限。员工设置页显示生效值并禁止改写。已有任务和继承其配置的子任务继续使用原快照。移除该变量即可恢复员工偏好，须继续保留历史任务所需的模型、网关和推理能力登记。

## 目标中心

企业可写工作台开启真实 DSH 和 `STARMATE_COLLABORATION=1`，项目负责人有项目和员工派活权限时，在 `#/v3/goals` 操作。模拟演练仅用于验证流程。非企业身份仅允许未启用代理用户的本机回环服务。只读预览没有目标接口。主动探索和 Galaxy 分别沿用原有开关与授权。设置 `STARMATE_GOALS=0` 并重启可停用目标入口、接口、规划和调度，保留历史记录。恢复开关后会核对未到期的委托。

目标、里程碑和版本记录随控制面 SQLite 备份，新增表为 `goal_mandates`、`goal_tasks`、`goal_history`，只在启用功能时建表。个人记录按身份和项目授权过滤。任务创建前及实际落库时核对委托人、项目、员工修订和授权。员工停用、撤权或授权版本变化后原委托不能继续派发。服务端约每 30 秒核对一次，遇到调度延迟时在后续轮次补查。连续三次推进异常后暂停。目标截止后不再派发，未完成项可延期并恢复。确认经验仅影响后续授权范围内的输入，撤销后引用失效复盘的探索报告不再展示。

缺陷目标复用原接单绑定和限额。选择仅自动接目标范围内的问题后，开关关闭、目标暂停或没有匹配的有效委托时都不自动接新单。未选择这项限制的既有授权独立运行。停用功能不撤销已经派发的工作项或独立的项目接单授权。若要回退至不识别 `goalOnly` 的旧版本，先在当前版本停用相应接单规则以移除该字段，确认在途任务和持久化记录后备份，再切换程序。需要恢复升级前状态时，使用升级前配套的控制面和对话库备份，先核对升级后的写入，避免丢失。

部署后在专用验收项目确认草稿不建任务，确认后同一里程碑只派发一次。检查当前任务版本、候选提交、验证命令和独立沙箱回执。代码任务的独立验证沙箱须已释放，待审时可保留工作沙箱用于返工，验收后还要核对工作沙箱释放回执。普通目标还需原工作项逐一验收。Galaxy 可提测允许当前版所有条件已有通过依据，存在未核实项时须人工验收。用重开或交付变化复验原结论撤回，再核对历史快照、经验停止复用、只读预览与其他身份隔离。模拟运行不能替代实际候选验证。

## 星伴全局主动探索

可写工作台启用协作、个人助理和真实 DSH 后，在「主动探索」进入 `#/v3/explore`。只有项目负责人的授权范围参与分析。默认只在本人点击「开始探索」后运行一次，关注方向可以留空。也可选择每天或每周复查。每次复查会重新分析公开变化和项目进展，需要模型额度。关闭浏览器不影响服务端调度。暂停会丢弃未完成结果，服务重启也会暂停被中断的推理。连续三轮失败后需手动恢复。设置 `STARMATE_GLOBAL_DISCOVERY=0` 并重启可停用入口与调度。若要防止重新启用时执行到期的周期任务，先在页面暂停。

星伴通过 DSH Agent Teams 管理六个步骤。主智能体提出问题，产品、工程和外部研究并行取证，反方检查候选，主智能体选择建议。模型只接收经过筛选的只读材料。主智能体使用默认模型，按岗位授权核验代码，无需用户为每轮挑选员工。证据包含项目内任务状态、重试和验收、本人有效绑定最近一次的 Galaxy 同步记录、项目订阅收到的 GitHub Issue 和 PR 标题、已有交付回执和启用的失败复盘分类。源码来自控制面本地已授权的 Git 基线，要求员工就绪、具备相应权限，企业项目还须确认云端处理。未读到源码会列明缺口。确认仓库同步状态后再判断线上版本。

公开研究按主智能体选择的主题读取固定目录。联网模式只会请求预设的公开地址，不会把项目名、问题文本或代码拼入外部检索请求。限制出网的环境在联网采集机上清除两个快照环境变量，执行以下命令。

```sh
pnpm exec tsx apps/rd-server/scripts/capture-discovery.ts > discovery.json.tmp &&
  mv discovery.json.tmp discovery.json
```

将目录以只读方式挂载到控制面，设置 `STARMATE_DISCOVERY_SNAPSHOT_FILE` 为容器里的文件路径，另行定期刷新。采集缺项会写入标准错误，超过七天的资料会在报告中提示。配置任一快照变量时，全局探索禁止回退到公网。仅挂载旧版项目快照、快照缺失或损坏时，仍可分析内部证据，报告会提示资料缺口。更新来源目录后需要重采。

本人可查最近五次报告，核对依据与反例，给最新建议标记采纳、观察或否决。采纳可将建议带到个人助理草稿，需另外确认。探索没有接单、发消息、推送或合并权限。项目范围、关键读取授权变化会使先前的跨项目报告失效，重新开启前请核对范围。

## 项目专项探索

仅在启用真实 DSH 和协作的工作台配置。可写企业工作台要求当前项目负责人具有对应员工的派活权限，且项目已确认云端处理。员工须就绪并具备代码读取和报告能力。保持 `STARMATE_EXPLORATION_FEEDS` 为空即可关闭项目专项入口。

`STARMATE_EXPLORATION_FEEDS` 是以项目 ID 为键的 JSON 对象。每个项目配置 3 至 6 条公开 HTTPS 来源，每条包含 `kind`、`title`、`url` 和可选的正文定位短语 `anchor`。至少包括 `competitor`、`research`、`market` 各一份。`project` 仅用于该项目自己的公开信号。只选择经核对的公开来源，不填凭据、查询参数、内网地址或需要重定向的链接。直连时应在网络侧限制服务出站范围。

不能直连公开网站时，在允许访问公开来源的环境设置相同的来源配置，然后运行以下命令。采集过程不需要项目代码、模型或用户凭据。

```sh
pnpm exec tsx apps/rd-server/scripts/capture-exploration.ts > public-sources.json
```

命令成功后，将文件只读挂载给控制面，把 `STARMATE_EXPLORATION_SNAPSHOT_FILE` 指向容器内的文件。每轮重新读取快照并校验项目、链接、顺序、摘录摘要与采集时间。文件缺失或校验失败时会停止本轮检查。更新公开资料时重新采集并原子替换文件。定期检查会使用最近一次挂载的资料，页面保留实际采集时间。

在工作台打开「主动探索」的项目专项，选择员工和检查频率。默认只检查一次。周期检查会额外每 15 分钟查看已授权检出的基线是否更新。依据未变化时跳过模型推理。可暂停，关闭入口前先暂停在用的周期检查。采纳建议后可起草任务，仍需人工确认开工。

## GitHub App 单仓授权

1. 在组织下注册或选用供星伴使用的 GitHub App。仓库权限只授予 `Contents: Read and write` 和 `Pull requests: Read and write`，并保留 GitHub 自动授予的元数据读取权限。安装时选择 **Only select repositories** 和获准的交付仓库。[GitHub App 安装说明](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app)
2. 在控制面设置 `STARMATE_PUBLISHER=github`、`GITHUB_REPO` 和 `GITHUB_HTTP_REMOTE`。填入 App ID（`GITHUB_APP_ID`），将私钥通过部署 Secret 只读挂载到控制面，并通过 `GITHUB_APP_PRIVATE_KEY_FILE` 指定路径。使用 App 时将 `GITHUB_TOKEN` 留空。
3. 平台管理员在星伴登记同一个仓库的受管检出和 GitHub 仓库标识。项目负责人确认云端检出、指定实际测试命令并绑定员工。发布时，控制面按仓库查找 App 安装，并申请仅限该仓库的短期令牌。工作项仍须通过原有闸门和候选验证，发布器将已验提交推到任务分支并创建 PR。[GitHub App 安装令牌说明](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

### 使用本机代理发布单个 GitHub 项目

如果组织在独立进程中保管凭据，可在可写工作台设置 `STARMATE_GITHUB_DELIVERY_FILE`，指向运维只读挂载的 JSON 文件。字段为 `projectId`、`repository`（owner/repo）和 `socketPath`（受保护的 Unix 套接字绝对路径）。仅对指定项目的受管检出生效，项目登记、origin 和仓库必须一致。个人、只读和已有连接保持原有权限。部署方须限制套接字及其父目录的访问，禁止将其挂入员工或验证沙箱。

代理接收 `POST /github`，每个请求都带有上述项目和仓库标识。操作 `api` 带有 `method`、仓库内的相对 `path` 和可选的 JSON `body`，返回 GitHub 的 HTTP 状态和 JSON。只需支持查询任务分支、查询或创建 PR、更新原 PR 描述。操作 `push` 带有 `taskId`、`branch` 和完整的 `sha`，成功返回 2xx。代理须独立核对仓库、任务分支、当前授权及已验证提交，拒绝其余操作。控制面随后向 GitHub 核对分支和 PR 的 SHA。代理不可用时保留失败或待核对状态。停用前先完成在途交付的核对，再移除配置并重启服务。

### 从星伴接入项目

三栏工作台在「工作回放」旁提供项目入口。个人接入默认关闭。可写 OIDC 环境显式设置 `STARMATE_P1_SELF_ENROLLMENT=1` 或 Helm 的 `writable.selfEnrollment=true` 后，个人和管理员默认打开同一个单地址表单。只读预览、本机开发和平台管理权限保持原状。

- 仅接受 GitHub 或已配置的 `STARMATE_EZONE_ORIGIN` 上不含凭证的 HTTPS 克隆地址。按登录身份保存待授权记录，当前账号可查看和移除。它们不会出现在项目或派活列表中。关闭功能可隐藏入口和停用个人接口，已有待授权记录会保留。
- HTTP 入口只保存地址。此地址表单不核验 EzOne 账号，个人令牌请在「我的连接器」单独绑定。个人流程不会使用后台凭证、接受服务器路径或指定他人作为负责人。
- 个人 GitHub 检出要求部署为 HTTPS、已配置下述 GitHub App 用户授权且仓库与配置匹配。用户登录的 OIDC 邮箱和 GitHub 已验证邮箱必须匹配。服务端使用 [GitHub 用户授权](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) 核对[本人已验证邮箱](https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user)、仓库读取权限和[默认分支基线](https://docs.github.com/en/rest/branches/branches#get-a-branch)。条件不足时保留待授权状态。授权绑定当前登录会话和仓库，不调用安装令牌，不保留个人令牌，不开放自动接收和发布。检出完成后仅当前用户成为首任负责人。

#### 平台管理员登记

管理员可选择「平台管理员登记」使用下列流程。拥有已有项目不授予平台登记权限。管理员登记表单使用 HTTP 时不能提供远端访问凭证。请勿通过聊天或工单传递令牌。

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

在三栏工作台左侧打开对应项目，概览会列出检出授权、必需的测试命令和绑定员工的在线状态。普通 EzOne 连接只提供仓库检出。Galaxy 自动修复可以单独授权提交评审。切换输入框下方的项目只影响新会话，历史对话仍按原项目展示工作动态。

## Galaxy 主动接单

[线上部署与验收脚本](galaxy/README.md) 包含已有工作台升级、首次挂载、镜像构建、沙箱验收与回退步骤。

自动模式下，负责人可在「主动接单」关闭自动接单。后台继续同步卡片，保留已接任务和原授权期限。重新开启会检查关闭期间符合规则的新卡。需要同时停止同步和收回在途任务的授权时，使用「撤销授权」。

Pod 沙箱基线包和候选包各限 **200 MiB**（209,715,200 字节，按 Base64 编码前的 Git bundle 计算）。控制面与工作区工具必须配套升级。分块传输不会改变模型的单文件写入、验证检查点和沙箱资源限制。KSADK 原生 E2B 适配器仍使用独立的 32 MiB 上限。

三栏工作台的试点功能，默认关闭。每个星伴项目只绑定一个负责人、一个 Galaxy 项目、一条需求和一个经办账号。启用后，星伴服务在授权期内每分钟核对一次。建议使用后台直连，关掉浏览器也能继续接单。WPS 通知和项目列表本身都不足以核实问题状态。

### 绑定与数据来源

先接入项目并分配具备读取代码和提交报告能力的员工。将 `STARMATE_INTAKE_FILE` 指向服务端的私有 JSON 数组，按实际情况替换下面的示例。配置、快照和凭证文件只允许服务账号读写（模式 `0600`），放在工作仓库之外的私有目录。文件路径用绝对路径，采集器需要对快照所在目录有写权限。初次采集前可以不创建快照。

```json
[
  {
    "projectId": "prj_demo",
    "owner": { "kind": "local" },
    "galaxy": {
      "origin": "https://galaxy.example.test",
      "project": "7",
      "requirement": "91",
      "assignee": "reader",
      "watch": {
        "processorId": 123,
        "api": {
          "spaceId": 9,
          "utcOffsetMinutes": 480,
          "credentialFile": "/srv/starmate/intake/galaxy.json"
        }
      },
      "maxAgeMinutes": 15
    },
    "repairPaths": ["src/client/**", "tests/form.test.mjs"],
    "ezone": {
      "origin": "https://repo.example.test",
      "company": "org",
      "repository": "team/app",
      "base": "main",
      "executable": "/srv/ezone-mcp/.venv/bin/ezone-mcp",
      "credentialFile": "/srv/starmate/intake/ezone.env",
      "allowCreateBranch": false
    }
  }
]
```

- 本机用 `pnpm dev` 从仓库根目录启动。仅支持带独立会话令牌的回环服务，拒绝默认令牌和代理身份。开发模式默认使用模拟运行时。真实模型使用本项目受控的模型配置。
- 可写企业工作台改用 `"owner": {"kind":"user","issuer":"https://login.example.test","subjectId":"user-id"}`。填写已绑定的身份签发方和星伴内部用户 ID，核实该用户拥有项目和派活权限。先确认云端处理。企业 EzOne 接单要求已登记的 EzOne 检出、真实 DSH 和可用的真实沙箱。只读工作台不注册此入口。
- 企业直连或提交修复评审时，在 `owner` 同级配置 `"workbenchOrigin":"https://workbench.example.test"`。填写 OIDC 回调地址的源，不含路径或末尾斜杠。缺失或不匹配时不会启动该绑定。同一服务拒绝在两个项目重复消费同一范围。
- `assignee` 取 Galaxy 经办人显示的账号标识，勿用姓名。列表模式还要填写同一账号在 Galaxy 问题列表中的新版经办人编号 `processorId`，并确认项目编号和需求编号。列表的“仅与我相关”还包括创建人和解决人，只有经办人编号与绑定相符才接单。不要根据同名项目或显示名推断编号。核验项目号、需求号、经办账号、状态和解决结果。快照默认 15 分钟失效，可设 1 至 60 分钟。各卡片按各自的采集时间过期，浏览其他卡片不会续期。页面结构无法识别时不生成新证据。
- [WPS 协作试点](#wps-协作试点每群-2-到-6-人)已接通时，负责人发给机器人的已鉴权私聊或群内提及可以提供线索。也可在「从 WPS 消息提取链接」粘贴。接单记录只保留匹配的对象编号和去重标识，不抓取整群历史，也不根据消息正文判断归属。

### Galaxy 后台直连

1. 使用目标账号的只读令牌，在 Galaxy 设置中核对「项目读取」和「需求读取」。无需写权限。用项目列表和需求详情确认 Galaxy 项目号、空间号、需求号，在问题列表确认新版经办人编号。不要混用关联测试平台的项目号。示例中的时间按 UTC+8 转换。
2. 把凭证文件放在仅服务账号可读写的目录，文件内容为 `{"origin":"https://galaxy.example.test","token":"<只读令牌>"}`。地址须与项目配置完全相符。不要把令牌写入项目配置、浏览器、提示词、日志或命令行参数。宿主集成也可省略 `credentialFile`，通过 `openServer` 的 `intake.galaxyCredential(projectId)` 从自己的秘密存储提供同样的对象。文件和内存来源不会互相回退。
3. 重启服务，进入「主动接单」确认显示「星伴直连 Galaxy」，先以「仅观察」核对问题号、经办人和时间。开启自动接单后，关闭页面即可。需要保持星伴服务运行。暂停、到期、员工失去分配或撤销项目权限后不再派单。相同配置重启会恢复仍有效的授权。

服务使用已验证的 `GET /galaxy-api/issue/list`，发送 Bearer、`currentSpaceId` 和 `X-Issue-User-Id-Contract: user-info-v2`。这是 Galaxy 项目页面使用的接口，不保证所有版本都支持令牌。只按绑定项目和“与我相关”条件分页，由服务重新核对需求和经办人。响应中的链接不会被跟随，图片与原始列表不落盘。单页解压后限 16 MiB，每轮最多 500 条，整轮限 25 秒。缺页、重复、超限、拒绝访问或数据不一致时撤销本轮有效性，下次读取成功后再继续。接入 EzOne 后，在核对基线后再次读取问题，防止转单期间误接。

### 可选的浏览器采集

使用浏览器时，移除 `watch.api`，在 `galaxy` 中添加 `"snapshotFile":"/srv/starmate/intake/issues.json"`，保留 `watch.processorId`。若只需手动详情模式，移除整个 `watch`。切换来源需重新授权。直连模式拒绝同时配置快照文件，也不需要安装扩展。

下面的构建命令只生成文件，不修改日常浏览器。使用独立的浏览器配置，先按[Chrome 原生消息文档](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)确认本机允许安装未打包扩展和注册用户级主机。本例使用 macOS 或 Linux。

```sh
export STARMATE_INTAKE_FILE=/srv/starmate/intake/projects.json
out=/srv/starmate/intake/collector
pnpm galaxy:collector build "$STARMATE_INTAKE_FILE" prj_demo "$out"
```

1. 在扩展管理页加载 `$out/extension`，记录扩展 ID。输出目录须为新目录。
2. 执行 `pnpm galaxy:collector manifest "$STARMATE_INTAKE_FILE" prj_demo "$out" "$EXTENSION_ID"`。将生成的 `$out/com.starmate.galaxy.*.json` 放到该浏览器的用户级 `NativeMessagingHosts` 目录，保留启动器和源码路径。清单只允许该扩展 ID。移动源码或升级 Node 后重新生成。
3. 登录对应账号，装好原生主机后点一次扩展图标。在列表模式下，浏览器启动后和每两分钟会打开一个非活动的项目列表标签，采集完成后关闭该标签。只观察这个标签中网页自身的列表响应，不读取凭证，不打开详情。仅保留指定需求的必要字段，图片和附件不送给模型。要恢复手动详情模式，移除 `watch`，重建扩展并重新授权。手动模式在展开详情后读取可见文本。
4. 服务端与浏览器分开运行时，由部署方把受保护的快照安全同步给服务账号，保留原始时间。不要直接暴露本地文件或转发浏览器会话。

### 浏览器列表覆盖范围

保持专用浏览器处于登录状态，项目列表选用“仅与我相关”。采集只覆盖该页面当前筛选出的记录，不保证覆盖被筛掉的卡片。列表跨页、范围不符或字段无法识别时不会把不完整结果作为全量快照。确认登录和筛选范围后点扩展图标重试。看见扩展徽标 `!` 时请同时检查原生主机和本地文件权限。完整空列表会撤销之前的有效记录。旧快照过期后暂停接单，服务不会用 WPS 消息或旧的卡片副本延长有效期。

### 让员工交付修复补丁

1. 在项目验证设置中登记本机可独立运行的必需测试命令。普通 Node 测试请选择「退出码」，只给会打印 `STARMATE_RESULT` 的命令选择「StarMate 结果行」。本机需要支持执行隔离，企业工作台需要真实沙箱。通过服务端模型配置启动 DSH。不要把 API 密钥写进接单规则、采集器、仓库或网页。
2. 在服务器配置 `repairPaths`，只列可修改的具体文件或形如 `src/client/**` 的目录。选用具备编码与评审能力的全栈员工。省略路径、未接入真实模型或岗位不符时无法授权修复。
3. 在接单设置勾选「分析并生成修复补丁」，核对路径、有效期和额度。分析、改动和验证属于同一任务，允许范围随任务冻结。更改路径须重新授权。默认只读分析，保存规则不会开启自动发布。
4. 在任务内核对根因、实际变更和验证结果。默认只交付差异。测试失败、超时、任务需要澄清或代码越界时，保留任务供处理。暂停规则不删除已有审计记录。

### 生产接单与环境切换

同一个真实范围只由生产工作台接单，采用单实例和持久数据卷。预发不挂载生产凭证和接单文件，演练用独立数据。工作台地址校验能防止误用复制的配置。两个独立数据库没有共享锁，不能在两端分别签发同一范围的有效授权。生产不可用时预发保持停止，生产恢复后再检查列表。

迁移时先停止原服务并禁止自动启动，确认没有在途写入，备份数据库和授权。用受信任的服务端迁移入口 `ProjectIntake.takeOver` 向空绑定传入 `IntakeTransfer`，保留原始授权起点、已接单和忽略轮次。默认只保留历史记录。只有未交付、未推送且工作区干净的模型中断或超时任务可以携带恢复记录。重新读取的卡片内容、经办人、授权和基线都匹配才接续原任务 ID 与时间。工作台内的显示编号可能变化。切换后核对连续两次刷新和重启均未重复建单。回退前先停止新服务并对账，不能同时开启两个实例。

让工作台 Pod 调度到能访问 Galaxy、EzOne 和模型服务的内部出口节点，GitHub 公网连接器独立使用具有公网 NAT 路由的节点。逐个测试可调度节点的 DNS、TLS 和目标服务响应。登记仓库、读取令牌和提交评审均在控制面完成，工作沙箱和验证沙箱不挂载这些凭证。使用支持浅基线的 Pod 沙箱时同步更新控制面和沙箱镜像。工作副本只带固定基线及之后的提交，验证仍检查原始提交号、祖先关系和差异范围。

大仓库在 macOS 上可能超出沙箱规则长度限制。验证器会整目录保护已跟踪的文件。根目录条目仍然过多时，整个检出目录只读。构建过程如需临时写入，优先使用隔离的 `TMPDIR`。平台按提交号重新检出并验证，不复用员工已修改的工作目录作为验证目录。

### 排查列表读取失败

- OpenAPI 要同时看 HTTP 状态和响应中的业务码。若返回无项目或需求读取权限，逐项检查令牌的授权范围。项目列表可读也不能证明缺陷列表可读。
- 直连返回 401 时检查令牌和有效期。403 时检查项目、需求的细分读取权限和账号空间授权。使用浏览器采集的环境只依赖浏览器登录状态。不要把 Cookie 交给服务端。
- 使用官方 MCP 排障时，核对项目编号和需求归属，区分缺陷工具返回错误与查询成功但结果为空。不要用同名项目、待审批列表或历史快照代替本次完整查询。

### 从观察到验收

先用「仅观察」检查范围。已解决、已关闭、经办不匹配和未知状态只作上下文。仅支持未修复的新建或重新打开的问题。「逐条确认」要求负责人选择具体卡片。「自动接单」需要选择员工和授权时长，默认保留启用前的问题给人工确认。授权可选 1 天、7 天、30 天或 6 个自然月。半年授权按本地日历计算，目标月份没有对应日期时取该月最后一天。滚动 24 小时上限默认为 1 单，可设 1 到 30 单。明确勾选「不限接单量」后，星伴不限制单量，仍按实际使用消耗模型额度。暂停、到期、撤权、去重和文件范围检查依然生效。旧问题若在本次授权后的前后两次采集中，从其他经办人转给绑定账号，或从已解决、已关闭转为重新打开，也可以自动接单。只新增评论、仅更新时间变化、首次看到旧卡已重开都不足以判定。暂停后重新授权不沿用之前的转派证据。接单绑定员工版本、任务基线和已授权的处理方式。重复线索、重启或刷新不会重复建单。已接单的问题发生变化时保留原任务，只有明确从终态重新打开才进入下一轮。

不需要 EzOne 时省略 `ezone`。启用时，服务端通过标准输入输出调用指定的 ezone-mcp。单独的凭证文件提供 `EZONE_BASE_URL`、`EZONE_COMPANY_NAME` 和 `EZONE_ACCESS_TOKEN`，前两项须与绑定一致。项目检出必须对应 `公司/仓库路径.git`，基线分支与远端提交须匹配。凭证不进入模型或浏览器。员工不能调用写工具。

- 可写企业工作台如需自动提评审，先确认专用检出、仓库写权限与分支事件规则。设置 `STARMATE_EZONE_ORIGIN` 与 `ezone.origin` 一致，在 `ezone` 中填写 `gitUsername` 和 `"allowRepairReview":true`，并在授权时勾选「独立验证通过后，推送修复分支并提交 EzOne 评审」。该授权与 `allowCreateBranch` 无关。平台重新核对授权、卡片和基线后，通过 Git 推送到 `starmate/T-工作编号`，通过 ezone-mcp 提交评审。只允许正常推送，遇到未知提交或评审冲突时停止。提交结果不明时回读已有评审，不自动重发创建请求。平台不合并、不修改 Galaxy。推送和评审可能触发仓库自身配置的通知或构建。

- 只读分析支持另行申请从原始基线创建验收分支。先核对任务中的源码、提交号和验证边界。需要写入时，在服务端授权范围内启用 `allowCreateBranch`，重启并重新配置接单规则后再接单。核对仓库、目标分支名和完整 SHA，负责人显式确认后才可创建。不会创建评审、合并或直接调用流水线。仓库自身的分支事件规则仍可能触发构建。
- 核对基线、目标不存在和授权后，按固定提交创建分支，独立回读同名分支的 SHA。结果未知时使用「仅回读核对」，不会自动重发。遇到冲突不覆盖远端分支。
- 复验时检查观察阶段没有任务、合格卡片只产生一个任务、重复检查不再派发、过期与撤权后不能接单。服务端可运行 `pnpm exec vitest run apps/rd-server/test/intake` 检查回归。模拟 MCP 和脚本模型不能证明现场权限、模型质量或生产部署。
- 在工作台暂停规则，或从配置移除绑定并重启服务。重新加入后需再次授权。停用采集器时禁用该扩展并移除对应原生主机清单。已有任务、审计记录和远端分支不会自动删除。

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

### 在共享域名下使用 /starmeta

OIDC 只读版和可写版都支持按路径接入。同一个 Web 镜像可用于根路径和子路径。默认部署在根路径，Chart 不创建 Ingress。

以办公网 HTTP 入口为例，将可写版认证 Secret 中的 `STARMATE_P1_PUBLIC_ORIGIN` 设为 `http://office.example.test`，只填协议、主机和可选端口。保留原客户端回调，在身份提供方另加 `http://office.example.test/starmeta/rd-api/api/auth/callback`。入口页 `http://office.example.test/starmeta/#/v3` 不能填到回调栏。

在已有安装参数上增加以下值。域名、Ingress 类和部署实例由环境提供。

```yaml
basePath: /starmeta
allowHttp: true
ingress:
  enabled: true
  host: office.example.test
  className: nginx
```

入口按精确域名和 `Prefix /starmeta` 转发到本服务的 4010 端口，保留 Host、路径和查询参数。已有网关管理路由时，保持 `ingress.enabled=false` 并在网关做相同配置。不要去掉前缀或占用根路径的 `/assets`、`/rd-api`。直接运行容器时设置 `STARMATE_P1_BASE_PATH=/starmeta`，可写 HTTP 入口还需显式设置 `STARMATE_P1_STAGING_ALLOW_HTTP=1`。探针仍直接访问容器的 `/healthz` 和 `/readyz`。

HTTP 入口会明文传输授权码和会话 Cookie，身份提供方和服务端换取令牌仍用 HTTPS。Cookie 仅发送到星伴路径，同源应用之间仍须互信。仅个人连接器可显式开启下述加密提交。使用 HTTPS 时关闭 `allowHttp`，更新 origin 和回调，使用 Chart 管理路由时指定 `ingress.tlsSecret`。

验证时从无尾斜杠的 `/starmeta` 进入，确认跳转到 `/starmeta/`。打开工作项链接，退出再登录，确认返回同一工作项，旁边应用的入口和 Cookie 保持不变。回退时恢复原网关路由、原 origin 及回调配置，清空 `basePath` 并关闭新增的 Ingress。切换路径后需要重新登录。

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
| `STARMATE_MAX_PROJECT_SANDBOXES` | 正整数，默认 6。计入工作、验证、影子试验、创建中与清理未确认的实例，给独立验证预留容量。上限 1 无法同时运行工作与验证实例。 |
| `STARMATE_COLLABORATION` | 模拟控制面可以本地试用。真实控制面须显式设为 1 并启用对话运行时，才处理群聊和会议材料。启用后，任务卡指定的评审员会在平台验证通过后，只读检查本版差异和测试摘要。送审材料限 32,000 字节。若逐行索引重复了大量代码，平台会在完整差异上直接标注新增行编号。材料仍超限、需要脱敏或无法定位证据时，任务群会提示人工核对。交叉检查不向仓库发评论，不代替验收。关闭后已有记录仍保留。 |
| `STARMATE_RESEARCH_ENDPOINTS` | 只填组织核准的 HTTPS 检索代理，多个地址用逗号分隔，使用首个代理。留空禁用。先确认问题文本可发往该代理，由网络策略限制出站目的地。 |
| `STARMATE_ASR_URL`、`STARMATE_ASR_MODEL`、`STARMATE_ASR_API_KEY` | 留空时录音不可用。仅配置批准的 HTTPS 语音服务，密钥由服务端注入。转写前须取得录音与传输音频的许可。音频上限 12 MiB，转写后仍需手动发送。 |
| `STARMATE_GITHUB_MENTIONS`、`STARMATE_GITHUB_MENTION_REPLY` | 默认关闭。前者为 1 时仍需项目单独启用、校验签名并核对账号和派活权限。后者为独立外发开关，启用前必须取得评论写入授权。 |
| `STARMATE_WPS_CARDS`、`STARMATE_WPS_CARD_ADAPTER`、`STARMATE_WPS_CARD_SIGNING_SECRET` | 默认关闭。只有获准的适配器已验上游签名、可以回写卡片、双方配置独立签名密钥并完成双人审批验证后才设为 1。普通消息回调和未验签字段不能用于批准。 |

### 双库升级和恢复

此前直接升级到可写版 v19 时会生成带有 `pre-p1-v19-` 前缀的快照。该批次为经验退回归因增加三态字段，为审阅增加可选的人工补救时长，按主工作项更新历史选入计数，创建冲突查询索引、`p1_learning_reviews` 提案评审表和 `p1_practice_checks` 封存题表。旧的明确同因记录保留，缺少归因的退回查询时按未判定处理。升级不补跑模型。封存题原文随控制库一同备份，备份按受限数据管理。核对员工档案里的项目分组、只读访问限制、冲突替换和提案重新打开后的状态。

可写版 v20 升级前生成 `pre-p1-v20-` 配对快照。控制库新增 `p1_trial_runs`、`p1_trial_actions`、`p1_trial_inputs`、`p1_trial_leases` 和 `p1_trial_receipts` 五张表。已有提案与检查题不自动启动。补充题原文、去重摘要、选入预期和逐轮回执属于受限数据，与备份一起保护。试验不写入对话库、员工文件或派工快照。

影子试验要求可写工作台、已启用的员工成长和通过准入的 Pod 验证提供方。镜像须按摘要固定，支持只读验证容器、工作区写入及 `/usr/local/bin/node`。控制面发送固定程序、特征编号、相关性分数、长度与选入资格，不传题目原文、验收标签、仓库或凭证。各组串行占用一个项目名额，不开放额外出网。缺少提供方时仍可核对公开练习和准备封存题，无法启动试验。模拟或本机执行结果不会进入报告。

发布前除工作项外，检查 `p1_trial_runs` 中 `state='running'` 和 `p1_trial_leases` 中 `released_at IS NULL` 的数量。首次升级没有这些表。先等试验结束或由负责人取消，确认沙箱及网络策略已回收，再切换。服务重启会标记中断，按登记的环境、资源身份和归属重试清理。更换提供方前先清空未确认记录对应的资源并完成回读。不要直接改库标记成功。

设置 `STARMATE_P1_DISABLE_TRIALS=1` 后重启可暂停试验、补充封存和影子观察。已有试验记录和原三道检查题保留，启动时仍会尝试回收。`STARMATE_P1_DISABLE_GROWTH=1` 可随重启关闭整个企业成长入口，数据库版本保持 v20。项目「任务复盘」单独控制模型复盘。需要停止复盘时同时关闭对应项目的开关。回退程序前，按下面的步骤在隔离目录恢复并检查配对快照。

启用协作的可写工作台支持群内开发。组队设置和需求保存在控制库的 `group_teams` 和 `group_works`，服务启动时按需建表，旧群保留为讨论群。切换前检查群内分工请求、交叉检查、子任务和沙箱。旧版本不能解析新群任务的来源字段。需回退时先停止派发并排空相关工作，保留当前双库和证据，用配对快照在独立目录验证恢复。若快照后已有新记录，先核对增量并评估恢复影响，避免用旧快照覆盖新数据。仅需暂停群聊时可关闭协作开关，已有项目任务仍可按权限在任务群跟进。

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

## KStaff 周期报告

### 上岗后启用

星伴整个产品使用一个 KStaff 数字工号。一个控制面汇总自己数据库中所有项目的工作。各项目和子 Agent 无需配置工号，也不持有上报凭证。请只在正式实例启用这个工号，不要在测试环境或其他独立实例同时报送，以免覆盖同周期记录。

默认只预览，预览不会访问 KStaff。企业只读工作台没有报送入口。企业可写工作台由平台管理员在「设置 → 星伴报告」统一操作。仅有项目负责人或员工管理权限的用户不能查看全产品报告。

1. 等星伴在 KStaff 正式上岗，取得数字工号、上岗日期和三个指标 ID。档案编号、申请编号和模型 Key ID 都不能代替工号。
2. 在控制面设置 `STARMATE_P1_MODE=writable`、`STARMATE_RUNTIME=dsh`。用 `STARMATE_P1_PLATFORM_ADMINS` 指定平台管理员，确认至少一人已登录过工作台。将下表三项保存在服务端专用 Secret 中。Helm 部署将 `writable.kstaffSecret` 指向该 Secret，使用可写版镜像。不要把真实配置写进仓库、前端、员工技能、命令参数或日志。
3. 在目标数据卷上执行 `pnpm kstaff:check`。容器内可用 `node --import tsx apps/rd-server/scripts/kstaff-check.ts`。命令只读现有数据库，核对管理员的登录记录、自动上报排期及昨天、上周、上月的报告和本地回执。它不会访问平台，无法验证令牌授权或指标含义。
4. 按既有流程更新控制面并检查就绪状态。平台管理员预览首个已结束且有实际工作的周期，核对星伴工号和平台现有记录，只确认一份工作记录。等回执成功后，在 KStaff 核对日期和内容，再决定是否报送指标和成长记录。

| 变量 | 填写内容 |
| --- | --- |
| `KSTAFF_BASE_URL` | KStaff 服务的 HTTPS 源，与星伴工作台入口分开配置。不带路径、凭据或查询串。服务端不跟随重定向。证书不受信任时先处理证书链 |
| `KSTAFF_REPORT_TOKEN` | 有权为星伴工号报送的专用凭证，不能复用模型密钥或 Key ID |
| `STARMATE_KSTAFF_PRODUCT` | 单个 JSON 对象。只填星伴工号、上岗日期和三个不同的正整数指标 ID。建议填写 `startDate`，首周和首月从上岗日开始取数。省略时统计整个周期 |

下面只演示格式，所有标识和日期均需替换。

```json
{"employeeCode":"demo","startDate":"2026-12-01","metricIds":{"reviewed":11,"accepted":12,"firstPassRate":13}}
```

从旧版升级时，先停用原有报送，保留数据库和回执，再移除 `STARMATE_KSTAFF_BINDINGS`。旧版员工绑定不会自动升级为全产品授权。新旧变量不能同时设置。新配置拒绝数组以及 `employeeId`、`projectId` 字段。

### 取数和报送

按北京时间统计自然日、周一至周日和自然月。当前周期只可预览。工作趋势分别按接单日和本期首次验收通过日统计，可能包含以前接到的工作。图表数据只用于本地查看。

| 指标 | 统计口径 |
| --- | --- |
| `reviewed` | 本期收到通过、退回或部分完成决定的主工作项数，按工作项去重 |
| `accepted` | 上述工作项中本期有人工通过决定的数量，返工后通过也计入。合并与发布另行核实 |
| `firstPassRate` | 汇总所有项目后，用首次审阅就通过的主工作项数除以本期收到审阅结果的主工作项总数，追溯跨周期的首次决定，保留一位小数加百分号。少于 5 项只发前两项，不发零值占位。若本地已有包含比例的成功或未核实记录，会阻止用两项覆盖 |

- 日、周、月工作记录按接单时间统计新工作和子任务，按验证、审阅的发生时间统计结果。子任务仅计协作量，不重复记为主工作项。排除试跑和上岗体检。按实际来源标记列出触发器、WPS 协作和 GitHub 评论派活，各类可能重叠。旧任务卡若未保存 WPS 来源，仍计入工作总数，不推断来源。
- Galaxy 自动接单数只计算同项目、能匹配自动接单事件的主工作项。人工确认、迁移接续和反复同步不会增加自动接单数。卡片标题、链接和内容不会上报。
- 本期首次验收通过的主工作项与同项目子任务，按任务预算中的累计模型费用汇总。单位为毫，归到首次验收周期，不能当作当期账单。任何一项缺少计量都不报总额。
- 周、月成长记录只计本期人工确认、当前版本仍有效的经验，按记忆去重。没有依据时跳过。已报送后如经验撤销，应到平台核对历史记录。
- 上报仅发送工号、周期、指标 ID 和数值或汇总文字。任务标题、代码、聊天、经验原文以及内部员工和项目 ID 不会出站。

### 自动上报

配置工号和凭证后，三种排期仍默认关闭。建议先手动报送一个已结束的周期，确认平台显示正确。平台管理员进入「设置 → 星伴报告 → 自动上报」，选择需要的报告和时间，点「保存排期」并确认开启。之后星伴按排期直接发送，无需逐项确认。可以随时关闭某一项或全部关闭。

| 周期 | 建议时间（北京时间，可改） | 自动发送的内容 |
| --- | --- | --- |
| 日报 | 每天 00:10 | 前一天的工作记录 |
| 周报 | 每周一 09:00 | 上周工作记录、核心指标、有据可查的成长记录 |
| 月报 | 每月 1 日 09:30 | 上月工作记录、核心指标、有据可查的成长记录 |

- 排期从保存后的下一个时间点生效。由星伴服务端执行，关闭浏览器不影响上报。排期、最近执行结果和回执保存在控制面的 SQLite 中。停机恢复后，每类报告只处理最近 24 小时内到期的那一期，错过的更早排期会提示查漏并手动补报。
- 自动和手动上报共用一个工号和一份回执记录。自动上报只提交本地没有报送记录的新内容，明确限流后可重试。已有回执、结果未知、需要更正或旧版员工曾报送的内容均不自动覆盖。本地无法发现其他系统直接写到 KStaff 的记录，请只保留一个报送来源。
- 如果自动上报已拿到回执编号，重启或限流恢复后只续查该回执，最多查到 4 次等待中的结果，仍未确认的交给管理员核对。
- 紧急停用时暂停调度，管理员仍可关闭全部排期。失去管理权限、KStaff 拒绝授权、移除上报配置或更换 KStaff 服务地址、工号、上岗日期、指标映射后，需要平台管理员核实并重新保存。关闭排期不会撤回已发出的请求。
- 在「自动上报」内核对下次时间和上次执行结果。有待核对的记录请回到对应周期查看回执。未核实的报告不会算作成功。

### 回执与补报

提交前服务端重查权限和预览摘要。入队后每两秒查一次回执，最多四次。`pending` 时可继续点「核验回执」，只有 `success` 才表示入库。断网或未取得回执编号时保留「结果未知」，先到平台核实，确认需要覆盖后才能重报。已成功且内容不变的记录不能重复提交。星伴工号每分钟最多 40 次请求，两次提交至少间隔 1.8 秒，同类同周期重报至少间隔 31 秒。

如果更正被拒或回执为 `failed`，预览会提示更正失败并显示更正前的结果。重试间隔从最近一次尝试起算。更正结果未知时仍需先核对平台。如同一工号、周期和报告类型留有旧版员工报送记录，系统会阻止覆盖。请先在 KStaff 核对原记录，其他类型的报告可以单独处理。

在受控终端执行 `pnpm kstaff:missing 2026-11-01 2026-11-30`。容器内可用 `node --import tsx apps/rd-server/scripts/kstaff-missing.ts 2026-11-01 2026-11-30`。按需要替换日期。命令只查漏报，只列出星伴工号匹配的周期和报告类型，不打印原始响应或其他工号。只接受已结束且与查询日期有交集的周期。KStaff 会在截止日当天提前列出缺交项，星伴等到北京时间次日才将其列为漏报。上岗前已结束的周期不列入。遇到未知格式、分页不全、日期不符、已入库或等待回执的记录时停止核对。空结果只表示本次没有匹配明细。核对令牌权限和平台记录后，再按缺交周期从「设置 → 星伴报告」预览补报。

遇到 400 或 `failed` 先核对工号、报文、周期和指标。401 或 403 先核对授权。429 等下一整分钟。控制面将每个工号最近一分钟的请求时间和暂停截止时间保存在本地 SQLite，重启后继续生效。独立查漏命令遇到限流会退出，请等到下一整分钟再查。只读查询遇到 500 间隔三秒重试两次。写入结果未知时不自动重发。回退时先关闭自动上报，再撤下星伴报送配置和凭证并重启控制面。保留本地 SQLite 回执和审计，回退不会删除平台记录。

## WPS 协作试点（每群 2 到 7 人）

仅在一个独立可写项目启用。用现有企业应用的机器人能力订阅长连接事件 `kso.app_chat.message.create`。确认每位试点成员都在应用可见范围内、已有项目权限，每个接入群的真人名单与配置完全一致且群中只有这个机器人。需要应用授权读取用户和群成员、收发消息。建议每个环境使用独立应用。如果平台通知 `connection_replaced`，原长连接会停止，需排除占用后重启并重新实测群内提及。

1. 两端分别挂载专用 CA 签发的双向 TLS 证书目录 `STARMATE_WPS_TLS_DIR`，文件为 `ca.crt`、`tls.crt`、`tls.key`。两端配置相同的 `STARMATE_WPS_COMPANY_ID` 和 `STARMATE_WPS_PILOT`。后者是 JSON 对象，包含 `projectId`、1 到 100 条 `{userId, wpsUserId}` 组成的 `users`（两种 ID 各自唯一） 和最多 100 个、互不重复的群内部 ID 数组 `groups`，例如 `"groups":["group-a","group-b"]`。空数组只启用私聊。真实值通过服务端密钥配置，双方核对配置摘要。
2. 在可访问 WPS 的隔离区以单实例运行 `node --import tsx apps/rd-server/src/wps-gateway-main.ts`。设置 `STARMATE_WPS_APP_ID`、`STARMATE_WPS_APP_SECRET_FILE` 和独立可写的 `STARMATE_WPS_DATA_DIR`。监听地址与端口由 `STARMATE_WPS_GATEWAY_HOST` 和 `STARMATE_WPS_GATEWAY_PORT` 控制，默认回环地址和 8443。只允许控制面访问。收件确认后立即清除正文，未确认正文保留约十分钟。需在 Pod 重建后保留未确认消息时挂载持久卷。
3. 控制面配置 `STARMATE_P1_MODE=writable` 和 `STARMATE_WPS_GATEWAY_URL`（内网 HTTPS 源），不挂载 WPS 应用密钥。首次登记要求项目尚未配置 WPS，所有试点成员的有效账号均能通过企业目录邮箱核验。仅当企业管理的 WPS 外部用户 ID 确实等于已验证邮箱用户名时，可在试点 JSON 中显式指定 `externalIdEmailDomain` 以核验缺少邮箱的成员。已有邮箱冲突时拒绝绑定。停用的连接不会自动重开。
4. 试点成员分别私聊机器人，或在指定群用客户端选择机器人并发送「@星伴 派活 为加法函数补一个测试」。任务草稿发给本人，群里只有查看私聊的提示。在私聊卡片中点「确认启动」或「取消任务」。网关根据收件人向 WPS 查询机器人单聊 ID，按钮通过协作 [sendMsg 协议](https://open.wps.cn/documents/app-integration-dev/wps365/client/deeplink) 发送对应的私聊指令。用户也可回复「确认 八位确认码」或「取消 八位确认码」。无法核实单聊 ID 时只发私聊文字。草稿有效期 30 分钟，卡片修改、成员关系或绑定变更后重新生成。风险审批和验收仍在工作台完成。任务进入待处理或结束状态时，只向有相应权限的成员私发编号、状态和链接，不补发启用前的历史通知。

升级时先部署网关，再部署控制面。原双人配置可直接沿用。仅升级代码不会增加成员。会议默认启用，需暂停时在两端显式设为 0。需要扩容时再同步更新两端试点配置，保留旧版配置以便回退。

- 每群限 2 到 7 人。默认每个群包含所有试点成员，应用名单超过 6 人时必须逐群明确配置成员。若保留原双人群，另开一个全员群，在上述示例中可加 `"groupMembers":{"group-a":["user-a","user-b"]}`。键为已配置的群 ID，值是该群 2 到 7 个不重复的星伴 `userId`，都必须来自 `users`。当应用名单不超过 6 人时，`group-b` 仍可使用全员名单。网关遇到缺员、多员或同人数换人都会拒绝。
- 扩容前先由项目管理员确认新增成员的权限。保留原成员的有效绑定，控制面核验全部账号后才一次性补齐缺少的绑定，不改写已有绑定。已关联群协作任务的群要保留原名单，人员变化时请另建群，避免共享旧群历史。切换前处理待确认的纪要草稿，旧版或群名单变化前的确认码需重新生成。

共用同一个应用时，两个环境的群名单应互不重叠。每个环境的网关和控制面同步设置 `STARMATE_WPS_SHARED_APP`。只有一个环境设置为 `primary` 接收普通私聊，其余设置为 `secondary`，只处理已接入群的提及、本地发出的确认码和会议查询。共享模式下，非本环境、非当前绑定签发的确认码静默跳过。两端均发现会议。主环境自动私信主持人，响应「待确认会议」。预发作为唯一的 secondary，只在本人私聊「预发待确认会议」时返回预发确认码和回链，不重复推送。独立应用留空，未知确认码仍会收到提示。

群名同步沿用网关 mTLS 通道和原有群授权。先升级网关，再升级控制面。启动后和每五分钟，控制面只为试点名单内已有绑定的群查询名称。网关核对 WPS 真人名单和群状态，控制面在读取前后核对项目权限、绑定和内部成员。名称变化不改变群版本、消息顺序或待确认分工。侧栏在窗口回到前台时和可见期间每分钟刷新。网关暂不可用或校验不通过时保留原名。移出名单后不会再读取该群。

验收时核对 WPS 客户端的按钮文字、实际发送的私聊和原卡更新。确认只启动一次，取消和自然过期均不启动。终态去掉按钮及口令。原卡更新失败时，仅重试更新同一条消息；不重新执行指令。更新记录保留一天。部署前等在途消息处理完毕，先更新网关，再更新控制面。

如果长连接只推送群内提及，网关可设置 `STARMATE_WPS_PRIVATE_SYNC=1`。它每轮间隔五秒查询试点成员各自与本应用的单聊，忽略启动前的历史消息，与长连接共用同一个收件箱，按会话和消息 ID 去重。无需订阅群聊全量消息。网关停机期间未推送的私聊需重发。

若已发送的群内提及偶尔没有送达长连接，可以单独在网关设置 `STARMATE_WPS_GROUP_SYNC='{"botId":"sp-example","groups":["group-a"]}'`，默认关闭。先确认应用有权读取指定群的消息，再从该企业内由本应用发出的消息核对 `sender.company_id`、`sender.app_id` 和 `sender.type=sp`，将对应的 `sender.id` 填入 `botId`。群列表只能包含当前环境接入的群，最多 10 个。在另一个环境不要重复配置。

网关每轮间隔五秒，先核对完整群成员，再查询启动后的近期消息。只接收成员对该机器人的结构化提及，投递前再次核对成员，和长连接按同一消息 ID 去重。仅从历史首次收取提及时记录 `wps_group_history_received`，不记录群名、正文或成员 ID。验收时检查同一提及只产生一张草稿卡，非提及和成员不一致的群不触发任务。移除该变量并重启网关可关闭补收。

群成员在已接入的群里 @ 机器人发送「整理纪要」或「整理纪要 最近 4 小时」，网关读取该时间段（最长 24 小时、最近 50 条）的文字消息，预览只私信发起人。本人私聊确认后才保存为个人纪要。未确认的草稿 30 分钟后清除正文。需要应用授权 `kso.chat_message.read`（或已有的 `kso.chat_message.readwrite`）。

在同一群回复原派活消息，发送「@星伴 查看进度」，可查看草稿状态或工作项编号、状态和交付版本。查进度不会创建草稿。已启用群同步时，若长连接缺少引用，网关最多等 12 秒，从同一发送人的同一条历史消息补全引用。其他消息照常处理。仍找不到原派活消息时，星伴在私聊中提示如何重试。

### WPS 会议转个人纪要

已接入 WPS 的可写环境默认开启。控制面每五分钟查询一次试点成员近一天参加的会议，只处理由试点成员主持、启用后结束的会议。先私信主持人会议主题和结束时间，主持人在 24 小时内确认后才读取转写并生成纪要。转写最多取前 32000 字。

1. 与企业管理员和法务确认允许整理会议内容，并告知参会人。企业的会后内容导出策略也需要放行。
2. 为应用申请应用授权 `kso.meeting.read`、`kso.meeting_minutes.read`、`kso.meeting_minutes_content.read`、`kso.meeting_recording.read`、`kso.meeting_recording_content.read`。应用授权的查询范围是全企业，网关按参会人和主持人过滤，不返回其他会议。
3. 先升级网关。两端都省略 `STARMATE_WPS_MEETINGS` 或设为 `1`，其他非 `0` 值启动时报错。可选的 `STARMATE_WPS_MEETING_HOSTS` 是临时灰度用的内部成员 ID 列表，逗号分隔，省略时包含所有已接入的试点账号。工作台可设 `STARMATE_WPS_MEETING_START` 为本次启用时的 ISO 时间，避免补发更早的提醒，已收到的待办继续有效。两端部署后执行 `bash deploy/check-wps-meetings.sh`，显式指定 kubeconfig、两端命名空间和工作负载（用法见脚本），脚本需要 jq，任一端关闭、范围不符或工作台没有在数据目录挂载持久卷、缺少授权表均中止验收。先由两名试点成员各开一场短会，核对只有主持人收到私信、取消后没有纪要、确认后内容正确。

滚动升级时先更新网关，再更新控制面。新转写请求包含确认人的 WPS 身份，网关会重新查询主持人并核对两者一致。升级期间若旧控制面的请求被拒绝，可在两端更新完成后用原确认码重试。提醒投递结果不明时不自动重发，主持人可私聊发送「待确认会议」找回有效确认码。

应用身份优先选择普通纪要，缺少纪要时选择录制。确认时重新核对资源归属，合并同类已就绪资源，最多 8 段、共 32000 字。转写为空时等待重试，超出上限在回执中提示。会议主题和转写在交给整理模型前会过滤可识别的凭据。请勿在会议中展示敏感信息。

### 独立应用的切换与复验

为每个环境使用独立的企业应用和应用密钥。先核对应用的可用范围、通讯录可见范围、会议权限及长连接订阅。确认新机器人已加入目标群，能核验各群完整的真人名单，且目标群与其他环境没有交集。切换时移出原机器人，保留原有群 ID 和成员。不要复制个人授权到新应用。

在工作台和网关同时设置 `STARMATE_WPS_EXPECTED_APP_ID` 为本环境独立核对的应用 ID。应用密钥仍只挂载到网关。网关实际应用不匹配时拒绝启动。启用后两端的应用 ID 和角色都必须一致，否则请求会被拒绝。未设置时兼容原部署。首次启用需安排短暂维护，等收件箱清空后先升级网关，再升级工作台。回退时两端一起恢复原配置。

- 新独立应用移除两端的 `STARMATE_WPS_SHARED_APP`。现有主应用可以保留 `primary`。已有授权的密文与角色绑定，切勿为了统一配置随意改动原角色。
- 用 `deploy/check-wps-meetings.sh` 做部署后检查。在预期人数后传入 `standalone` 或保留的角色，以及本环境预期的应用 ID。两个环境分别核对，确保应用 ID 不同。
- 在新环境用本人账号授权，只读核验身份。再从原环境复查同一账号仍可使用原授权。核验群消息时避免发送测试通知和触发真实任务。

### 共用机器人时的个人授权

同一企业账号在两个环境先后授权同一个 WPS 应用时，先授权的环境可能在两小时后首次刷新时收到 `invalid_grant`。分开存储密文无法避免上游撤销旧凭据。

- 工作台和网关的 `STARMATE_WPS_SHARED_APP` 必须匹配。共用同一应用时，只为线上配置 `primary`。单独部署、不共享应用时仍可省略。
- 预发两端设为 `secondary`，移除 `STARMATE_WPS_WEB_ORIGIN` 和工作台的 `STARMATE_WPS_WEB_APP_ID`，使用 OIDC 工作台。设备授权、网页换码、个人 CLI 与本人转写均不可用，旧密文不再读取或刷新。机器人、群历史、会议发现、应用有权读取的会议和已有纪要仍可用。
- 先更新次环境网关，再更新工作台。执行 `deploy/check-wps-meetings.sh` 时在人数后传入预期角色 `secondary` 或 `primary`，防止两端同时丢失角色。检查预发连接器返回 `primary_only`，并确认预发不能发起个人授权。升级线上时保留原有应用、角色、密钥及工作台卷。已失效的账号须由本人在线上重连。访问令牌过期后查询本人，检查网关脱敏日志 `wps_personal_refresh` 及原总截止日。回退期间禁止恢复次环境的个人授权入口。

在 OIDC 账号的「我的连接器」中，WPS 使用与官方 CLI 相同的设备授权流程。点击后直接打开官方授权链接，受浏览器拦截时手动打开。服务端不会读取或接收本机 CLI 的凭据。用户授权需要 `kso.user_base.read`、`kso.meeting.read`、`kso.meeting_minutes.read`、`kso.meeting_minutes_content.read`、`kso.meeting_recording.read` 和 `kso.meeting_recording_content.read`。网关经已有出口访问 WPS 官方 OAuth 和用户接口。设备请求在网关内存最多保留十分钟。验证企业和本人身份后，授权凭据仅在网关内解密。网关使用应用密钥派生的密钥加密，密文与截止时间通过双向 TLS 交由工作台的持久化对话库保存，最长一年，按环境、企业、应用、登录用户和已核验的 WPS 身份隔离。密钥轮换、撤销、失效时需重新连接。断开会删除本环境保存的凭据，在 WPS 授权管理中可撤销应用授权。网关临时盘重建不会清掉已授权用户。保护对话库卷和备份，禁止记录授权响应。恢复旧备份时需清除其中的 wps_personal_grants 表记录，以免恢复已断开的连接。

主助手在个人对话中按本轮请求调用官方 [wps365-cli v0.3.2](https://github.com/wps365-open/cli/releases/tag/v0.3.2)。在网关镜像中安装与平台匹配的二进制并设置 `STARMATE_WPS_CLI_PATH` 为只读可执行文件绝对路径。Linux amd64 发布包 `wps365-cli-x86_64-unknown-linux-gnu.tar.gz` 的 SHA-256 为 `454e042a9795b78e61aa6178e2103ffb395fde57151709969b3abd0c510288c9`。解压前核验摘要。设置可写的临时目录，允许网关进程创建子进程和本地回环监听。可以在本机指定 `WPS_CLI_TEST_BINARY` 后运行 `pnpm exec vitest run apps/rd-server/test/wps-cli.test.ts` 检查真实 CLI 与测试上游的兼容性。

网关逐次核对用户绑定。每次命令使用临时目录和单次回环凭据，网关固定目标、方法和参数，使用本人授权签名访问 WPS。支持本人姓名、连续 1 至 60 天的会议列表（至多 20 条）、指定会议的转写及本人有权读取的智能文档（需 `kso.airpage.read`）。只把脱敏、限长的资料交给本轮模型。禁止转交任意命令、文件路径、访问令牌或应用身份。群历史不在个人 CLI 授权中。

用「我最近有哪些会议」验证 OIDC 主助手的本人查询。指定时段并要求提炼决定时，核对北京时间起止日期、本人列表中最近 5 场的上限和部分不可读的提示。列表缺少时间时，只用同一本人授权获取会议详情。时间无法核实的会议不读转写。共用应用的次环境应提示前往线上，不得回退到企业应用读取。

两端的 OIDC 主助手都可以按本人身份检索已保存的纪要和接入群的文字消息。前者使用当前项目成员关系和纪要创建人，后者需要已验证的企业绑定、群名单和网关现有的群资料、成员及应用消息读取权限。每次按北京时间拆成单日请求，读取前后校验群成员。无需开放预发个人授权或增加存储。用同项目的两个账号验证本人纪要与群范围，撤销成员或移入回收站后重新查询，确认新请求不再返回内容。回退可切回前一版工作台和网关，保留原有卷与角色配置。

控制面设置 `STARMATE_WPS_MEETING_ENTRY=workbench` 时，单场确认使用当前企业工作台的源和路径，无需跨域登录。未配置独立 WPS 网页应用时也采用此方式。工作台只传项目标识，不把确认码写入链接。为每个环境单独核对公开源与路径。仅在已配置本环境专用 HTTPS 入口时启用下文的 WPS 网页登录，不能复用其他环境的网页源。

验收时用已绑定用户在「会议纪要」确认自己主持的会议。近一年查询按不超过 60 天的时间段和每页 20 条拆分。可指定更早月份，实际可见历史以 WPS 返回为准。检查原文和个人索引隔离、重复确认、错误账号、断开及重连。共享同一应用时只在线上进行个人授权，预发验证隔离和应用权限。查看最近会议与自动通知起点相互独立，不重发通知。

若应用查询资源列表收到 WPS 的 `403000001` 且没有可用的另一类资源，已接入 WPS 工作台登录的试点可以让主持人单场授权。应用管理员须另行开通并发布用户授权 `kso.meeting_minutes.read`、`kso.meeting_minutes_content.read`、`kso.meeting_recording.read` 和 `kso.meeting_recording_content.read`。这条提醒只表示会议结束，资料是否存在、能否导出仍以 WPS 为准。主持人需在工作台用本人账号输入私信确认码并授权，普通登录不会请求会议权限。每次只请求基础身份和所选类别的两项只读权限，核对企业、主持人、项目绑定和会议结束时间，使用后不保存 WPS 令牌。失败时可在有效期内用原确认码重新授权。有待授权提议（`resource: null`）时旧版无法解析，暂停时应保留新版读取路径，直到待办处理或过期。

当 WPS 应用无权列出会后资料且无法打开授权页时，已登录企业工作台的主持人可以在待确认入口选择「导入本人导出的转写」。使用本人获准导出的普通纪要，UTF-8 JSON 只含两个字符串字段 `meetingId`（对应本场 WPS 会议 ID）和 `text`（最多 32000 字转写）。例如，已通过 WPS 用户授权在本机取得本场转写后，可以在本地转换。不要把令牌写入文件。

```python
import json
# meeting_id 和 transcript 分别来自本人主持的会议和该场 /minutes/{id}/transcript 返回的 data
lines = []
for part in transcript["paragraphs"]:
    text = "".join(s["text"] for s in part["sentenses"]).strip()
    name = (part.get("speaker") or {}).get("name")
    if text:
        lines.append((name + "：" if name else "") + text)
with open("meeting.json", "x", encoding="utf-8") as out:
    json.dump({"meetingId": meeting_id, "text": "\n".join(lines)}, out, ensure_ascii=False)
```

选择文件并输入私信确认码。服务端核对企业身份、当前 WPS 绑定、主持人、项目、会议 ID、有效期和未处理状态。文件正文由本人提供，无法验证原文真实性，保存时单独标为「主持人导入」。不得将此项计作 WPS 原生授权成功。

纪要按项目和创建人隔离，包括历史纪要、手工录入、群聊整理和 WPS 会议。主持人确认后，转写、整理结果、行动项和可选的个人索引在同一事务保存。WPS 提问只在本人范围内检索，结果只私信本人。项目群和项目任务不再自动召回个人纪要。已经主动共享、派发的任务及其历史证据无法追溯撤回。

发起人可以单独指派一条行动项给已绑定 WPS 的同事。对方只能看到该项、期限与反馈。负责人认领、改期并提交依据后，由发起人退回或验收。临期和到期分别提醒一次，逾期一天后提醒发起人。操作通知按版本和收件人去重，临期和逾期按本次期限和收件人去重，外发前复查成员身份。验收时核对同项目其他账号不能列出、直链查看、引用或修改纪要。

如果多个环境共用同一个 WPS 应用，工作台默认主页可能指向另一个环境。企业登录的主持人可以在本环境项目概览打开会议纪要，点击待确认入口。服务端根据该环境的 HTTPS 可信域名和已绑定项目生成 [WPS 网页应用链接](https://open.wps.cn/documents/app-integration-dev/wps365/client/deeplink)，无需调整全员应用主页。链接中只带应用和项目路由，进入 WPS 后仍要独立核验本人身份与授权。验收时核实 WPS 客户端显示的项目和服务端实际收到的登录、授权请求。

验收时在合成会议中约定一个唯一编号，分别检查非主持人确认、主持人取消、确认成功和重复确认。核对主持人私信中的回链，复查其他账号和其他项目均不能打开。无转写、权限不足或模型暂不可用时，请按私信提示使用原确认码重试。

行动项的研发回执绑定当前任务交付版本、提交和有效证据。GitHub 需启用项目事件订阅并为已有签名 Webhook 添加 `pull_request` 和 `deployment_status` 事件，按连接的仓库、目标分支和提交核对合入及部署。未收到回执、模拟测试或无法对应版本时保留待核实，不能凭任务状态推断上线。修订、分享和授权表首次启动自动创建。已有会议跟进时，回退前验证旧版个人助理能读取新增字段。

如需紧急关闭会后提醒，明确设置两端 `STARMATE_WPS_MEETINGS=0`，先关控制面，再关网关。设置控制面 `STARMATE_MEETING_KNOWLEDGE=0` 并重启可停用新收录及检索，已保存的纪要、回复和历史证据保留。升级前请成对备份主库和对话库。含会议来源的新工作项快照无法由旧版严格契约解析，已有这类快照时应优先停用功能并保留新版读取逻辑。需要恢复旧版时，先评估升级后的新增数据并验证配对备份，避免直接覆盖。

验收时同步检查连接日志、重复投递、非试点账号、未提及机器人的群消息、群成员变化和撤权。外发结果不明时保留记录，避免自动重复发送。回退前先停止网关，核对在途任务并备份工作库和对话库，再撤下控制面的网关与试点配置、证书挂载，恢复上一版本。保留原有绑定和投递记录供核查。

### WPS 协作桌面端免登

此功能默认关闭，依赖上面的协作试点和企业版 Web。试点成员必须已有公司账号和有效的项目绑定。WPS 登录后按本人在星伴的已有权限访问工作台，包括个人对话和获准访问的其他项目。试点项目用于核对身份，登录不会增加任何项目权限。

1. 准备独立于公司登录入口的 HTTPS 源，例如 `https://work.example.org`。所有试点终端都要能解析并信任其证书。仅允许受管反向代理访问后端，保留 Host，覆盖 X-Forwarded-Proto，关闭登录请求体和 Cookie 日志。保留原入口和 OIDC 回调。
2. 网关和控制面设置相同的 `STARMATE_WPS_WEB_ORIGIN`，取上述 HTTPS 源，不加末尾斜杠。会议授权入口自动附加工作台的 `STARMATE_P1_BASE_PATH`。例如设置为 `/starmeta` 时，WPS 网页应用也需要在同一前缀提供服务。控制面另设公开应用标识 `STARMATE_WPS_WEB_APP_ID`，须与网关应用一致。应用密钥仅挂载在网关。以 `VITE_RD_AUTH_MODE=oidc` 构建 Web。先部署网关，后部署控制面，核对原有机器人和公司登录。
3. 在原应用中核对用户基础信息权限 `kso.user_base.read`，登记 H5 可信域名和换码用的固定回调 `https://work.example.org/`，保留其他回调。仅将桌面端主页改成 `https://work.example.org/?wps=1#/v3`，选客户端内标签页，核对试点成员范围再发布。客户端需支持 [requestAccess](https://open.wps.cn/documents/app-integration-dev/wps365/client/web-jsapi/business/login/requestAccess)，首次使用可能需要本人授权。
4. 成员分别从 WPS 工作台进入，核对本人身份、私聊隔离和项目权限。检查换号、退出、取消授权和成员撤权。登录失败时可重试或回到原工作台。别把授权码放入地址、截图或工单。

每次从专用入口启动都会重新校验当前协作账号。独立的安全会话仅驻留于单实例内存，最长一小时，重启失效。本地绑定和成员版本随请求复查，另每 30 秒复核在职状态，复核失败即失效，超过 60 秒未核验也会失效。回退时先将 WPS 桌面主页恢复为原入口，再移除两端网页配置并按上述流程重启。无需回退账号或聊天数据库。

## AgentKit 项目知识库

工作项启动时，星伴把项目名、任务类型和任务目标组成检索词。请先在 AgentKit 导入一份可供目标项目全体成员使用的文档，等索引完成，并在控制台测试召回。检索词可能包含用户提交的原文，任务目标中请勿填写凭证或其他不允许外发的材料。普通聊天不触发这次检索。

### 选择检索服务

只给 RD 服务注入以下配置。签名凭证或代理令牌由部署方通过专用密钥管理，禁止放入前端构建、模型提示、任务沙箱、请求日志或版本库。对出站目标设置网络白名单。

| 方式 | 服务端配置 |
| --- | --- |
| 金山云开放平台（KOP） | 设置 `STARMATE_KSYUN_KNOWLEDGE=1`。将 `STARMATE_KSYUN_AICP_ENDPOINT` 设为 AICP 的 HTTPS 根地址，不附带用户信息、路径、查询参数或片段。用 `STARMATE_KSYUN_REGION` 指定知识库所在地域，默认 `cn-beijing-6`。仅预发使用 `pre-online`，以 `cn-beijing-6` 签名并指定预发路由。此选项同时影响共用该客户端的记忆和技能服务。 |
| KOP 身份 | 用 `STARMATE_KSYUN_ACCESS_KEY_ID` 和 `STARMATE_KSYUN_SECRET_ACCESS_KEY` 提供有目标库检索权限的专用身份。临时凭证还需设置 `STARMATE_KSYUN_SESSION_TOKEN`。使用内网时通过部署方的 DNS 解析服务域名，保留 HTTPS 和证书校验。 |
| 兼容检索代理 | 关闭 KOP 知识库开关，同时设置 `STARMATE_KNOWLEDGE_SEARCH_URL` 和 `STARMATE_KNOWLEDGE_TOKEN`。代理通过 HTTPS 接收 Bearer 认证的 JSON POST，请求字段为 `knowledgeBaseId`、`query`、`topK`。响应的 `hits` 数组每项至少包含 `documentId`、`chunkId` 和 `text`，可选 `title`、`sourceUri`、`locator`、`score`。 |

KOP 开关开启时仅使用签名的 `RetrieveKnowledge`（版本 `2025-11-14`），知识库 ID 对应 `DatasetId`，实际发送并保存的检索词最多 250 个 Unicode 字符。缺少必需配置会阻止启动，调用失败也不会转发给另一服务。两种方式均未配置时停用检索。`STARMATE_KNOWLEDGE_TIMEOUT_MS` 默认为 3000，允许 100 至 30000 毫秒，KOP 请求另有 10 秒上限。两种方式都拒绝重定向和超过 512 KiB 的响应。

如果部署网络要求通过内网入口访问 KOP，可将 `STARMATE_KSYUN_AICP_CONNECT_HOST` 设为部署方核准的内网 DNS 全名，不含协议、端口、路径或 IP。先确认控制面能将该名称解析到获准的内网地址，再重启 RD 服务。此项作用于使用同一 KOP 客户端的请求，仅替换建连时的 DNS 查询目标。请求的 Host、签名、TLS 服务名和证书校验仍使用 `STARMATE_KSYUN_AICP_ENDPOINT` 的原始服务域名。解析或证书校验失败时不会回退到公网。移除该变量并重启可恢复默认解析。

### 企业项目授权、验证和回退

1. 设置 `STARMATE_KNOWLEDGE_BINDINGS`，用 JSON 将星伴项目 ID 映射到单个获准的知识库 ID，例如 `{"project_demo":"dataset_demo"}`。白名单缺失、格式错误或项目不在其中时，不允许企业项目外发检索。更新部署配置后重启 RD 服务。
2. 项目负责人在「接入的知识」中选择「＋ 接入」，核对只读的知识库 ID，确认外发范围和保存方式，再点「启用接入」。只配置白名单不会自动启用。更换目标库后需重新确认。
3. 用专用验收项目派发一个包含测试文档特有关键词的新工作项。核对会话的 `knowledge.status`、命中的文档及分段 ID 和 `snapshotHash`。`ready` 表示有命中，`empty` 表示检索成功但无结果，`unavailable` 需按 `reason` 检查身份、地域、超时或响应格式。最多保留 6 个片段，每段上限 2000 字，总计上限 8000 字。子任务与重试复用原快照，材料只能作为参考。
4. 回退时在「管理接入」中停用或解除绑定，或撤回项目白名单并重启。新任务不再检索该库，旧任务已保存的证据保留，企业工作台隐藏已撤权的命中片段。切换服务前先停用相关项目，核对新服务的库 ID 和访问权限后再启用。

在仓库根目录运行 `pnpm exec vitest run apps/rd-server/test/knowledge-ksyun.test.ts apps/rd-server/test/knowledge-agentkit.test.ts apps/rd-server/test/knowledge-session.test.ts apps/rd-server/test/p1-knowledge.test.ts` 可离线检查签名、错误处理、快照复用和项目授权。实际服务连通性需用上面的验收项目另行确认。

## AgentKit 项目记忆库

只有明确允许外发已确认经验和工作项目标的项目才可启用。部署方需要先取得对应项目的授权。工作台不会回填旧经验、上传私聊或自动确认候选。云端匹配只影响排序，任务使用本地仍有效且来源可核验的修订正文。检索失败时继续用本地全文索引。

企业工作台可为单个项目选择 AgentEngine Broker。先在服务端配置同一 Agent 的资源地址、运行时凭证、版本、清单摘要、记忆集合和短期资源许可。将 `STARMATE_AGENTENGINE_MEMORY_PROJECT_ID` 设为获批项目，并在下方 `ksmem` 绑定中把该项目的 `collectionId` 设为与 `STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID` 相同的值。旧项目若已绑定裸 UUID，可保留原绑定，仅在 Broker 的集合配置中按 AgentEngine 返回值补上 `mem-` 前缀。UUID 必须完全一致，调用与许可校验均使用完整实例 ID。许可必须由 Gateway 核验原身份后换发。更换身份会切换记忆分区。配置或授权不匹配时禁止改用另一条连接重试。该分区只用于项目约定，员工个人记忆保留在本地。未选择 Broker 的项目沿用已配置的直连服务。

项目负责人或审批人在「管理记忆」中可查看当前版本的提交回执，点击「核验回读」只查询该版本的标记。确认请求成功后显示「已提交云端提取」，只有远端实际返回标记才显示「已从云端回读本版」。未命中可再次核验，无需重复写入。遗忘后本地立即停止使用。当前 Broker 没有删除接口，旧版本的远端移除无法确认。

**在同一项目分区内免重启换发许可**

静态部署可继续使用 `STARMATE_AGENTENGINE_RESOURCE_PERMIT`。若要在服务运行时换票，先用正常签发、已验证可读的许可核对项目、账号、集合和版本。原来手工指定分区的部署需先确认自动推导的分区一致。使用已加载该静态许可和完整 Broker 配置的受信环境，在仓库根目录运行以下命令，只输出绑定摘要。

```bash
node --import tsx --input-type=module -e '
  import { agentEngineBrokerFromEnv } from "./apps/rd-server/src/knowledge/agentengine-broker.ts"
  const broker = agentEngineBrokerFromEnv()
  if (!broker?.memoryConfigured || !process.env.STARMATE_AGENTENGINE_RESOURCE_PERMIT ||
      process.env.STARMATE_AGENTENGINE_MEMORY_USER_ID) process.exit(1)
  console.log(broker.memoryBindingHash)
'
```

1. 将摘要固定到 `STARMATE_AGENTENGINE_MEMORY_BINDING_SHA256`，与短期许可分开管理。清空静态许可和 `STARMATE_AGENTENGINE_MEMORY_USER_ID`。设置 `STARMATE_AGENTENGINE_RESOURCE_PERMIT_FILE` 为只读文件的绝对路径。文件只放许可原文，最多 4096 字节。首次切换配置需要重新部署。
2. 在 Kubernetes 中将专用 Secret 以只读目录挂载给工作台，避免使用固定单个文件的 `subPath`。到期前由原授权方重新签发并验证，再更新该 Secret。工作台按请求读取，无需集群写权限。
3. 等新许可投射到容器，再用原项目核验回读。检查 Pod 未重启、原回执仍对应当前分区。文件不可读、过期或绑定不符时停止远端记忆请求，不回退到旧票或重试写入。知识检索仍需通过自身授权。回退可恢复同分区的有效许可，或改回静态配置并重新部署。

### 星伴后台自动续签

使用独立的 [permit-renewer](helm/permit-renewer/Chart.yaml) 发布单元，每份绑定运行一个副本。它调用现有 Gateway 和 Server，仅支持通过专用 Agent Key 核验的账号身份。要求上文的目录投射已生效、工作台已固定分区、原许可已验证可读。需要用户身份的库不能切换到账号身份续签。

1. 平台管理员在已有 Gateway API 和 Server 的受信命名空间部署。共享路由键的原始权限可能覆盖其他 Agent。仅在已授权该组件使用它、集群网络可信、出站隔离已验证且已限制修改 Pod、进入容器、调试和创建其他工作负载的权限时启用。独立构建并核验镜像摘要。工作台、员工、任务沙箱都不需要路由键、Agent Key 或集群写权限。
2. 工作台命名空间的目标 Secret 必须可更新，数据项只有 `permit`，元数据注解 `starmate.ai/permit-expires-utc` 填与原票一致的 UTC 到期时间。由受信操作员在受信命名空间单独预置不可变输入 Secret。键 `agent` 保存该 Agent 的 API Key，键 `binding.json` 保存下表字段。不要把凭证放入 Helm 参数、Git、构建上下文或终端输出。

| 绑定字段 | 从已验证的原配置取值 |
| --- | --- |
| `namespace`、`secret`、`uid` | 目标 Secret 的命名空间、名称和 UID，前两项与 Chart 相同 |
| `accountId`、`agentId`、`agentHost` | 资源所属账号、专用 Agent ID、该 Agent 的访问主机名 |
| `versionId`、`manifestSha256`、`authorizationSha256` | 固定版本、清单摘要、完整运行时 Authorization 值（包含 Bearer 前缀和空格）的 SHA-256 小写十六进制摘要 |
| `memoryId`、`sceneId`、`agentUserId` | 原许可的集合 ID、工作台场景、已验证的自动推导分区 |
| `subjectDigest`、可选的 `subjectRef` | 原许可的 subject_digest，v2 另填 subject_ref |

3. 在私有配置文件中按 [values.yaml](helm/permit-renewer/values.yaml) 填写镜像摘要、Secret 引用和服务 IP。路由键只引用原 Secret 的单个键。核对本集群内部两个 HTTP 服务和选择器、Kubernetes API 的地址和 HTTPS 端口。组件禁用外部 DNS，不提供入站接口。服务地址变化后重新核对配置。

   先用无凭证探针实测允许的服务可达，范围外的服务和 DNS 不可达。只有集群实际执行 NetworkPolicy 时才可设置 `networkPolicyVerified: true`。其他集群需用 `egressInitImage` 指定经过审核、按摘要固定的镜像，提供 `/bin/sh` 和 `/usr/sbin/{ip6tables,iptables}-nft-restore`。该初始化容器仅在本 Pod 的独立网络命名空间用 UID 0 和 NET_ADMIN 装载规则，未挂载业务密钥和服务账号令牌。它退出后，换票主进程使用 UID 10000，丢弃全部 Linux capabilities。拒绝共享宿主机网络或自动注入其他容器。初始化失败时保留原票并检查集群限制。

```bash
docker build --target permit-renewer -f deploy/Dockerfile -t "$IMAGE" .
# 推送并核验后，将带摘要的镜像引用写入私有配置。
helm upgrade --install "$RELEASE" deploy/helm/permit-renewer \
  -n "$TRUSTED_NAMESPACE" -f "$PRIVATE_VALUES" --atomic --wait
```

4. 最长每 5 分钟检查一次，到期前 15 分钟换票。新票通过身份、版本、清单、集合、分区、有效期和 Broker 只读查询校验后，才按 UID 和资源版本更新目标。发布结果不明确时先重新读取，不盲目重放。验收时记录两次连续的 `renewed`、新旧到期时间和工作台实际回读结果。核对原票到期后仍可读、分区不变且工作台未重启。
5. 将 `renewal_failed` 连续错误、组件不可用和许可将到期接入已有告警。失败后间隔 15、30、60 秒重查，之后每分钟重查。错误日志只含阶段和计数。凭证撤销、版本更新或重建 Secret 时需要人工重新核对权限和绑定。回退时停止该发布单元，保留工作台当前有效许可并恢复人工换票。卸载会同时撤销本组件的 RoleBinding，已有 Secret 独立保留。

### 直连项目记忆配置

1. 将 `STARMATE_KSYUN_MEMORY_PROVIDER` 设为 `mem0` 或 `ksmem`，根据实际实例选择协议。两种实例的 ID 和凭证不能混用。
2. mem0 使用专用服务端凭据 `STARMATE_MEM0_API_KEY`、实例 UUID `STARMATE_MEM0_MEMORY_ID` 和服务根地址 `STARMATE_MEM0_BASE_URL`。优先使用 HTTPS。仅当控制面在受控专网内且服务端只提供 HTTP 时，才启用对应选项。RFC 1918 私网使用 `STARMATE_MEM0_ALLOW_PRIVATE_HTTP=1`，受控 PubService 路由使用 `STARMATE_MEM0_ALLOW_PUBSERVICE_HTTP=1`（仅限 `198.18.0.0/15`）。两者独立，均只接受 IPv4 字面量。部署时核实目标服务、地址和出站限制，地址变化后重新核实并更新。ksmem 使用上文的 KOP 身份和服务地址，授权范围仅限指定集合的检索、写入、列举和删除。
3. 配置 `STARMATE_KSYUN_MEMORY_BINDINGS` 为以下 JSON 映射。命名空间用于隔离不同部署，需保持稳定。mem0 的 `collectionId` 必须与实例 UUID 相同。服务端按项目和员工计算分区，凭证不下发给 DSH。

```json
{
  "<星伴项目 ID>": {
    "namespace": "uat",
    "collectionId": "<实例或集合 UUID>",
    "sendConfirmed": true,
    "sendTaskGoals": true
  }
}
```

4. 在隔离项目确认一条无敏感内容的经验，检查决定回执中的 `agentkit`。用新工作项核对经验修订，再做纠正、遗忘和跨项目隔离验证。任务目标最多发送 512 个字符。远端最多对最近 500 条有效候选补充排序，工作项最多冻结 20 条。仅在指定员工时查询对应员工分区。
5. 本地决定先提交。相同请求键重放不会再次发送。回执 `submitted` 表示已提交提取，`removal_requested` 表示已请求移除能通过分区和修订标识核对的条目。服务端仅尝试查找首批 100 条。提取可能改写或丢失标识。同步中断、服务不支持删除或无法核对旧条目时，回执可能停在 `pending` 或返回 `unverified`。请在云端单独核查留存与清理情况。
6. 回退时移除项目绑定并重启控制面。此后新任务使用本地检索，云端已有记录不会随之删除。已冻结的任务保留原修订。

## AgentKit 工作沙箱

星伴可通过官方 E2B SDK 在 AgentKit 按任务创建断网工作沙箱，按固定提交导入代码，读写文件并导出候选提交。开关作用于整个控制面，建议先用专用验收实例。项目负责人仍需确认云端检出。需要出网白名单或强制只读挂载的命令会被拒绝。企业交付仍需独立的、已准入的 Pod 验证沙箱。普通私聊无需分配任务沙箱。

### 配置和探针

在服务端通过专用密钥配置注入以下变量。现场配置、日志和证据只保存在 Git 忽略的 `.local/deploy/` 中。不要把管理凭据交给模型、浏览器或沙箱内的程序。

| 变量 | 要求 |
| --- | --- |
| `E2B_API_URL` | 管理 API 的 HTTPS 源，不能含用户信息、路径、查询或片段 |
| `E2B_DOMAIN` | 实例域名，不带协议、端口或路径。原生连接必须显式指定 |
| `E2B_API_KEY` | 专用管理凭据，需有创建、查询和回收实例的权限 |
| `KSADK_SANDBOX_TEMPLATE_ID` | Linux 模板，最多 2 核、4096 MiB，需有可写临时目录、Git、GNU coreutils、grep、find 和 Python 3 |
| `KSADK_SANDBOX_ALLOW_INTERNET_ACCESS` | 明确设为 `false`。管理端还需返回断网状态、实例令牌和租约元数据。实例禁用公开访问，不挂载外部卷，到期销毁，不自动恢复 |
| `KSADK_SANDBOX_TIMEOUT` | 可选，单位秒，默认 900，范围 1 至 3600，按任务时限取较小值 |

控制面需能通过 HTTPS 访问管理 API 和实例命令、文件通道。不要设置 `E2B_DEBUG`、`E2B_SANDBOX_URL` 或 `E2B_ACCESS_TOKEN`。原生 SDK 无需 JSON 命令网关。基线与候选的 Git bundle 各限 32 MiB。

1. 在仓库根目录运行 `pnpm exec tsx apps/rd-server/scripts/ksadk-preflight.ts` 检查声明，再运行 `pnpm exec tsx apps/rd-server/scripts/provider-probe/index.ts --provider=ksadk --synthetic` 检查选择和拒绝逻辑。这两步都不创建实例，离线预检允许缺省实例域名。
2. 获准试点后，在隔离的探针进程设置 `STARMATE_PROVIDER_PROBE_AUTHORIZED=1`，运行 `pnpm exec tsx apps/rd-server/scripts/provider-probe/index.ts --provider=ksadk --real`。这会创建一个最多存活 180 秒的实例，可能产生费用。工具只上传临时生成的 Git 仓库，检查基线、访问一个公网 HTTPS 端口的 TCP 连接是否受阻、标准输出与错误流、退出码、文件回读和候选提交传输。单个端口的连通性检查无法证明所有网络路径均已隔离。
3. 查看退出码与 `.local/deploy/provider-probes/` 中的检查项。即使中间步骤失败，工具也会尝试回收已取得句柄的实例。只有管理端明确确认实例不存在才算回收成功。若创建结果不明或清理未确认，先在控制台核对该时段、模板和租约，只处理本次试点创建的实例。保留失败和重试记录。

### 启用和回退

确认没有在途任务，核对上一个可用镜像与配置并备份数据。单独验证 Pod 提供方后，在试点控制面设置 `STARMATE_KSADK_SANDBOX_ENABLED=1` 和 `STARMATE_PROVIDER_PROBE_AUTHORIZED=1`。保持原 Pod 配置供独立验证使用。若部署要求 `STARMATE_K8S_SANDBOX_REQUIRED=1`，工作与验证均继续使用 Pod。重启后检查运行环境与专用项目的工作沙箱、候选 SHA、验证记录和回收状态。仅当这些检查通过时，才能确认实际任务链路已接通。

回退前停止新派活，等工作和验证实例均确认释放后再移除原生开关与专用凭据，恢复原镜像和 Pod 配置。控制面按实例所属提供方对账。若仍有 `release_unconfirmed`，应保留对应连接继续核对，避免提前释放项目写锁。

## 给项目安装 AgentKit 交付证据核对技能

星伴只安装仓库内经过审核的 [SKILL.md](../templates/rd/agentkit/starmate-evidence-review/SKILL.md)。安装时向 AgentKit 核对云端版本，不下载或执行云端包。材料作为任务参考，不能授予工具权限或替代审批。

### 发布并固定版本

1. 审核模板，用 UTF-8 和 LF 换行保存。将这一个文件打包为 ZIP，在指定的 AgentKit 技能空间发布 `starmate-evidence-review`，记下空间、技能和版本信息。保留本次上传的原始 ZIP。
2. 在仓库根目录计算模板摘要。另行核对原始 ZIP 的 SHA-256 与云端 `ContentHash` 相同。重新压缩可能改变 ZIP 摘要。

```sh
node -e "const text = require('node:fs').readFileSync('templates/rd/agentkit/starmate-evidence-review/SKILL.md', 'utf8').replaceAll('\r\n', '\n'); console.log(require('node:crypto').createHash('sha256').update(text).digest('hex'))"
```

3. 在服务端设置 `STARMATE_KSYUN_AICP_ENDPOINT`、`STARMATE_KSYUN_REGION`、`STARMATE_KSYUN_ACCESS_KEY_ID` 和 `STARMATE_KSYUN_SECRET_ACCESS_KEY`，临时凭证另设 `STARMATE_KSYUN_SESSION_TOKEN`。只需读取技能目录的权限。实际配置放在受控环境或 Git 忽略的 `.local/deploy/`，不要写入模板、命令行或提交。
4. 将 `STARMATE_AGENTKIT_SKILL` 设为一个 JSON 对象，使用下列字段。两个摘要均为 64 位小写十六进制。

```json
{
  "projectId": "<星伴项目 ID>",
  "spaceId": "<AgentKit 空间 ID>",
  "skillId": "<SkillId>",
  "versionId": "<VersionId>",
  "version": "<Version>",
  "contentHash": "<上传 ZIP 的 SHA-256>",
  "sha256": "<本地模板按 LF 统一换行后的 SHA-256>"
}
```

### 检查、安装和回退

先运行 `node --import tsx apps/rd-server/scripts/agentkit-skill.ts check`。此命令只核对模板和已签名空间查询返回的名称、技能 ID、版本、版本 ID 与 ZIP 摘要。目录未返回发布状态时会报告 `not_reported`，此时需要用控制台核实发布状态。通过校验后再单独安装。

安装前将 `STARMATE_DATA_DIR` 指向已有的可写工作台数据目录。确认目标项目和授权，等在途任务结束后停服并备份数据目录。企业项目需已有负责人。脚本使用服务端的单实例锁。

```sh
node --import tsx apps/rd-server/scripts/agentkit-skill.ts install
```

看到 `installed` 或 `unchanged` 后重启工作台。在目标项目新建任务，检查技能快照中的名称和版本，并确认另一项目的新任务未继承该技能。可运行 `pnpm exec vitest run apps/rd-server/test/agentkit-skill.test.ts` 验证模拟目录下的校验、隔离、锁和回退。

回退时按相同停服步骤，保留原项目和版本配置，运行 `node --import tsx apps/rd-server/scripts/agentkit-skill.ts remove`，再重启。移除无需连接云端，后续新任务停止使用该技能，旧任务保留已冻结的材料。更新内容时先移除旧绑定，用新版本重新发布、核对和安装。

### 个人连接器配置

可写 OIDC 工作台启用 `STARMATE_P1_SELF_ENROLLMENT=1`，将独立生成的 32 字节随机密钥以无填充 Base64URL 编码放入服务端 Secret `STARMATE_REPOSITORY_CREDENTIAL_KEY`。已有密钥必须保留。只在已配置该密钥的企业环境开放。需要 EzOne 或 Galaxy 时分别配置 `STARMATE_EZONE_ORIGIN` 和 `STARMATE_GALAXY_ORIGIN`，仅接受 HTTPS 源。确认控制面能校验证书并访问这两个源、GitHub API 和 Git HTTPS 服务。GitHub 支持 GitHub App 个人授权和 PAT，原单仓登录检出流程不变。请优先签发限定仓库、权限和有效期的凭据。

**GitHub 个人授权**　将 GitHub App 的客户端 ID 与密钥放在工作台服务端 Secret 中，分别映射到 `STARMATE_GITHUB_USER_CLIENT_ID` 和 `STARMATE_GITHUB_USER_CLIENT_SECRET`。二者须同时配置。个人授权无需配置安装私钥或指定单个仓库。应用须安装到要使用的仓库，授予实际所需的内容、Issue 和 PR 权限。身份与仓库权限受本人和应用的共同限制。

- HTTPS 网页授权在 GitHub App 中登记工作台公开地址（含部署子路径）加 `/rd-api/api/me/connectors/github/callback`。未设置上述独立客户端时，HTTPS 工作台会使用已有完整的 GitHub App 网页配置，此时也要补登记这个回调并保留原单仓回调。校验使用当前登录会话、一次性 state 和 PKCE。
- 无法提供 HTTPS 回调的可信内网可在 GitHub App 开启 Device Flow，配置以上独立客户端并设置 `STARMATE_GITHUB_USER_DEVICE_FLOW=1`。用户需在 GitHub 输入一次短码。不要将短码发给他人。设备授权不需要回调，HTTP 页面和会话仍存在被篡改或截获的风险。
- 两种模式都要求工作台能访问 `github.com` 和 `api.github.com`。应用未配置时可继续用个人 Token。访问令牌与刷新令牌一起加密落库。临时授权请求只在本实例内有效，重启期间未完成的授权须重试。使用时按到期时间续期，刷新令牌失效或更换应用后须重新授权。改动配置或回退前先保留控制库与原加密密钥，旧服务无法使用新增 OAuth 或无范围 Galaxy 记录。

**单 Key 验证**　EzOne 先调用 `GET /v1/base/bpm/user` 确认用户名与企业，再查询仓库列表。Galaxy 用 Bearer 调用只读查询 `POST /galaxy-api/project/getProjectList`，只取第一页一条，不依赖网页登录态。项目委托时仍验证具体范围的问题读取权。原有的完整 EzOne 记录和带范围的 Galaxy 记录可继续使用。

默认仅 HTTPS 开放网页绑定和更换。可信内网 HTTP 可在工作台设置 `STARMATE_CONNECTOR_WEB_ENCRYPTION=1`，允许已登录的用户在「我的连接器」提交新凭据。浏览器使用 NaCl box 加密，服务端按会话签发一次性密钥，120 秒失效。HTTP 仍拒绝明文绑定。旧值不回显，更换成功后关联项目需要重新委托。设回 0 即可关闭内网页面输入。HTTP 无法保护网页和密钥分发免遭主动篡改，且会话 Cookie 仍可被截获，建议切换可信 HTTPS。

仅在需要离线导入时设置 `STARMATE_CONNECTOR_INBOX` 为服务进程私有的绝对目录，建议使用内存卷。通过受信任通道将 `{issuer,sub,expiresAt,secret}` 写入仅服务用户可读的文件。文件名是 `requestHash([issuer, userId, provider])` 加 `.json`，userId 是星伴内部 ID。sub 必须为本人已登录 OIDC 标识。expiresAt 是不超过 15 分钟的 UTC 到期时间。secret 遵循共享契约 ConnectorInput。本人在「我的连接器」点击导入时服务校验身份、读取并删除文件，再向上游验证。导入失败需重新准备。请清理未领取或已过期的文件。

首次启用前备份控制库与对话库，保留密钥的独立备份。控制库新增 personal_connectors、project_connector_grants、connector_task_grants 以及成员撤权触发器。凭据密文绑定用户、平台、站点和修订。备份按敏感资料保护，不把密钥放入数据库、日志、Git 或员工沙箱。手工配置的接单来源优先，不能被用户委托覆盖。停用前先在工作台撤销委托，确认没有在途工作后再回退镜像。回退时保留新增表，避免恢复旧委托，确需恢复双库时先核对升级后写入。


### GitHub 检出与缓存

个人 GitHub 连接器在后台检出，回到「我的连接器」可查看进行中的任务。单实例控制面重启后先检查项目列表，再重试未完成的接入。检出预算为 600 秒，含最多三次 Git 传输尝试。只重试临时网络错误。认证失败、推送和创建 PR 不会自动重试。个人连接器和公开仓库在工作台数据目录的 `github-cache` 保存完整分支历史，按使用者、仓库 ID 和分支隔离。复用时仍要在线核对访问权和基线，缓存不保存 Token。按源码保护该卷。访问时清理超过 24 小时未使用的条目，正常保留最近 12 项。停服后可单独删除该缓存目录，已有项目不依赖缓存。

需要独立出口时可在内网运行 `node deploy/github-egress.mjs`。限制入口仅允许工作台，将 api.github.com 和 github.com 的 443 分别转发到 8443 和 8444。出口使用正常 DNS 解析，避免指回自身。跟踪 DNS 轮换的多个 IPv4 地址。Git 出口最多保留最近五分钟的候选，按匿名 HTTPS 探测耗时选择，DNS 有效期过后每次使用前重新校验证书和 HTTP 响应。Git 地址暂时全部不可用时，等待 DNS 轮换再连接，等待计入检出预算。API 出口只对有效期内的地址测试 TLS 握手。建连失败换地址，已传输的连接不重放。只转发字节流，客户端仍校验 GitHub 证书。空闲上限 660 秒，中间网络设备应同步核对。回退时恢复原出口和工作台部署。
