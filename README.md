# 星伴 StarMate

星伴是研发工作台。它把任务、执行记录、交付成果和人工审阅放在同一个界面，支持按项目查看工作项和指标。

## 本地运行

需要 Node.js 24.9+、Git 和 pnpm 10.28.0。

```sh
git clone https://github.com/aibuilder-leo/starmeta-ai.git
cd starmeta-ai
pnpm install --frozen-lockfile
pnpm dev
```

默认开发地址为 `http://127.0.0.1:5173/`，只提供 v3 常驻员工工作台；旧的 v2-lite、`/#/v2` 与 `/#/studio` 入口已移除，访问时会转到 v3。默认开发环境使用模拟运行时和合成数据。使用真实提供方时，由部署方配置各自的服务连接和权限。

开发分支从最新的 `main` 创建，PR 的目标分支为 `main`。

## V3 对话

从工作台侧栏打开「对话」。可写工作台沿用公司登录，本地开发使用模拟回复。配置 `STARMATE_RUNTIME=dsh` 和模型地址后，服务通过同域 `/rd-api` 提供 DSH 原生对话。对话本身只处理文本。从对话选择「转为工作项」可预填派活输入，确认发送后进入现有执行流程。

可写工作台中，有分派权限的项目负责人可以从原工作项打开「交接给同事」，在对话里整理草稿，并在 DSH 右侧栏预览。确认发起后，指定同事会在工作台的「等你处理」看到交接。对方确认接手时更新原工作项的负责人，并记录交接结果。发送前的对话仅发起人可见，发送时共享确认的交接说明。

对话历史保存于数据目录的 `starmate-chats.sqlite`，按账号隔离。只读预览使用项目快照。可从个人对话列表删除会话，确认后会清除数据库消息和对应的 DSH 会话记录。

## OIDC 只读工作台

可使用 `deploy/Dockerfile`，传入构建参数 `STARMATE_P1_PREVIEW_BUILD=1`。部署方通过环境变量提供 OIDC issuer、client ID、client Secret、公开 HTTPS 地址及会话保护密钥。将公开 HTTPS 地址加上 `/rd-api/api/auth/callback` 后登记到身份提供方。项目访问由服务端按账号和项目权限校验。

使用 Kubernetes 时，见[部署目录](deploy/README.md)中的通用 Helm Chart 和准备步骤。

内网只读预览可以显式设置 `STARMATE_P1_PREVIEW_ALLOW_HTTP=1`，将 `STARMATE_P1_PREVIEW_PUBLIC_ORIGIN` 设置为 HTTP 地址，并在身份提供方登记对应的 HTTP 回调。OIDC 提供方和令牌请求仍使用 HTTPS，浏览器到应用的授权码和会话 Cookie 经 HTTP 明文传输。

## 可写工作台的项目授权与返工

在本地将 `STARMATE_P1_MODE=writable` 传给 RD 服务，将 `VITE_RD_AUTH_MODE=oidc` 传给 Web 构建。容器可使用 `--build-arg STARMATE_P1_WRITABLE_BUILD=1` 构建对应镜像。通过服务端环境设置 `STARMATE_P1_PUBLIC_ORIGIN`、`STARMATE_P1_OIDC_ISSUER`、`STARMATE_P1_OIDC_CLIENT_ID`、`STARMATE_P1_OIDC_CLIENT_SECRET`、`STARMATE_P1_CHALLENGE_KEY` 和 `STARMATE_P1_CSRF_KEY`。最后两项分别使用独立的 32 字节随机值，以无填充 Base64URL 编码。OIDC 回调使用同一公开地址下的 `/rd-api/api/auth/callback`。

`STARMATE_P1_PLATFORM_ADMINS` 接受由部署方维护的 JSON 数组，每项包含稳定的 `issuer` 和 `sub`。管理员登录后可在项目接入表单指定首任负责人。服务在首次 v11 迁移前向数据目录的 `backups/` 写入 SQLite 快照。已有授权项目的成员可以查看团队和沙箱实况，有审阅权限的成员可对已交付版本提交退回理由，刷新后在原交付下查看决定和返工进度。只读预览使用独立快照和原有预览启动参数。

迁移已有项目时，可通过服务端的 `STARMATE_P1_PROJECT_OWNERS` 指定首任负责人。填写 JSON 数组，每项含 `projectId`、与当前 OIDC 配置一致的 `issuer` 和负责人的 `sub`。服务启动时为尚无负责人的项目登记一次；负责人后续移交由项目成员管理接口维护。

在 `/#/v3` 中，管理员接入测试仓库后，项目负责人可以确认云端检出、配置必需测试、为项目添加研发员工并指定审批人。项目成员派发开发任务，遇到高风险操作时，由同项目的另一位负责人或审批人决定。审阅人可以退回第一版，在同一工作项核对第二版的提交、验证结果与原意见，再验收。

进入工作项后，任务当前负责人和项目负责人可以提交整组澄清答案、重试可恢复的失败任务，或手动核对 GitHub 发布结果。回答会继续原执行；重试会在原工作项中记录新执行。依赖子任务在前序候选通过验证后继续，由父任务统一交付。服务重启后会核对被中断的执行及沙箱，确认旧执行结束后释放项目写锁。可写版升级到 v12 前会在数据目录的 `backups/` 下保存迁移前快照。

真实 GitHub 交付要求受管检出的 `origin`、项目登记的远端仓库标识与发布器配置指向同一仓库。部署时使用 DSH 模型运行时和已准入的远端沙箱，并在项目中登记实际能验证改动的测试命令。可用 `pnpm exec vitest run apps/rd-server/test/p1-two-person-delivery.test.ts` 复验双人流程。此测试使用独立会话、本地 Git、模拟沙箱和模拟 PR。

### 本地查看企业工作台

1. 在本地 OIDC 测试身份提供方创建两个账号，分别用于派活和审批。按上节配置可写模式、Web 登录模式和认证环境变量，把派活账号列为平台管理员。在身份提供方为该客户端登记回调地址 `<STARMATE_P1_PUBLIC_ORIGIN>/rd-api/api/auth/callback`。
2. 在仓库根目录运行 `pnpm dev`。用带有受信任证书的本机 HTTPS 反向代理将 `STARMATE_P1_PUBLIC_ORIGIN` 下的请求转给本机 Vite 的 5173 端口，上游 Host 使用回环地址。Vite 会将 `/rd-api` 请求转给 RD 服务。
3. 用两个独立的浏览器配置文件打开 `<STARMATE_P1_PUBLIC_ORIGIN>/#/v3`，点击“使用公司账号登录”，分别登录派活和审批账号。在审批账号的浏览器中打开同一站点的 `/rd-api/api/auth/me`，记下返回的 `userId`。
4. 派活账号接入测试仓库，代码托管选择“本地模拟”，首任负责人填写自己的 OIDC `sub`。在“项目成员”中用上一步的 `userId` 添加审批人，再按上节配置云端检出、必需测试和研发员工。
5. 派活账号发起开发任务。在默认模拟环境中，可在任务目标末尾加上 `【依赖】` 触发依赖变更审批。两个账号打开同一工作项，派活方会看到等待审批的提示，审批方可批准。第一版交付后，审批方填写理由退回，在原工作项核对新版的改动和验证结果并点“通过”。

## KSADK 与交付沙箱

使用 KSADK 的部署可先运行星伴的离线配置检查。它检查指定的管理 API、模板、管理凭据和断网设置，填写实例域名时也会校验格式。退出码 0 表示配置通过检查，2 表示配置缺失或无效。该命令不创建虚拟机，只输出检查结果。

```sh
pnpm exec tsx apps/rd-server/scripts/ksadk-preflight.ts
```

KSADK 的 E2B 后端使用官方 SDK。星伴试点要求明确填写 `E2B_API_URL`、`E2B_API_KEY`、`KSADK_SANDBOX_TEMPLATE_ID` 并设置 `KSADK_SANDBOX_ALLOW_INTERNET_ACCESS=false`。常规 SDK 工厂可以省略 `E2B_DOMAIN`。KSADK 专用工作进程使用 `ExplicitE2BConnection` 时须明确指定实例域名。星伴的 `STARMATE_E2B_ENVD_URL_TEMPLATE` 用于已部署的 JSON `/commands` 兼容网关，操作工作沙箱时使用管理端为该实例返回的 `envdAccessToken`。KSADK 原生实例的命令协议需要 SDK 客户端。

双人交付使用已准入的 Pod 提供方。它为工作与验证分配独立沙箱，在只读挂载上执行受限操作，并在回收时向集群确认。E2B 兼容网关目前拒绝只读执行与独立候选验证。预发提供方探针使用 `pnpm exec tsx apps/rd-server/scripts/provider-probe/index.ts --provider=pod --real`，需要试点授权和专用集群身份。

## 开源门禁

提交前，从包含完整 Git 历史的工作区运行检查。将校验过的 Gitleaks 8.30.1 放入 PATH，或通过 `STARMETA_GITLEAKS` 指定程序路径。 [Gitleaks 发布包](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1)

```sh
pnpm check:public-source
pnpm test:public-source
```

推送和 PR 都会触发 GitHub Actions。CI 先检查发布范围、内部地址、无法扫描的文件，以及快照和 Git 历史中的疑似密钥。检查通过后，再执行应用测试和镜像检查。

## 许可证

[MIT](LICENSE)

## 项目接入

在三栏工作台左上方、工作回放旁点「接入项目」。窄屏先打开导航。企业环境开启个人接入后，登录用户只需填写 GitHub 或指定 Ezone 站点的 HTTPS 克隆地址。点击「保存地址」，可在同一入口查看或移除自己的待授权仓库。

待授权地址仅本人可见。HTTP 入口只保存地址，不收令牌、不检出代码、不派活。配置好 HTTPS 和对应的 GitHub 个人授权后，可用本人账号核验并检出。新项目默认只有本人一位负责人。Ezone 暂不支持本人在线核验，不会借用后台检出凭证。

平台管理员可通过「平台管理员登记」指定其他负责人或使用已有检出。未启用个人接入的企业环境保留原登记流程和只读说明。

工作台只在服务器认可的安全入口接收远端凭证。已有检出需要提供服务所在环境中的 Git 仓库路径。接入完成后，可在项目「运行」页管理必需的验证命令，并在「概览」核对云端检出权限和绑定员工。Ezone 当前支持检出，评审发布尚未接入。

## 本地试用三栏界面

在原工作台首页点「试用三栏工作台」即可在新标签打开，当前草稿保留在原页。也可通过 `#/v3?shell=3` 选择新版。浏览器记住选择后自动恢复原地址 `#/v3`，刷新或下次访问无需再加参数。在输入框下方选择项目，输入 `/do 订单列表支持按渠道筛选`，确认分工后开始任务。进入任务群可以查看进度、退回设计、确认方案或批准具体操作。用 `#/v3?shell=0` 回到旧界面，浏览器会记住选择。只读分析不产生编码任务。详情见 [运行与回退](deploy/README.md#三栏界面和受控能力)。

启用协作后，点侧栏「群组」旁的「＋」，选项目、同事和已上线的数字员工。有派活权限的项目成员就能建群，群创建人可以在「管理群组」增减成员。选人时只提供同项目的显示名和成员标识，项目角色仍由负责人管理。新成员能查看群内历史。移出项目后会同时退出该项目的群，重新加入项目需要再次获邀才能查看原群。

输入 `@` 或 `＠` 按姓名或岗位筛选，用方向键选择，回车或 Tab 插入姓名，发送后最多三名员工在群里回复。群内讨论不会自动派活，私聊记录不会带进群。建群者可以预览并编辑讨论内容，再发布为项目纪要。确认后，同项目未入群的同事也能看到分享的原文和纪要。自动建立的任务群用于补充任务说明和交付意见，标注姓名不会单独唤起该员工。

模拟环境的任务、群聊和纪要仅用于回归。生产环境、代码托管写入、自动派活、检索、语音和正式发布均需单独配置与授权。
