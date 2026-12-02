# 星伴 StarMate

星伴是研发工作台。它把任务、执行记录、交付成果和人工审阅放在同一个界面，支持按项目查看工作项和指标。

## 本地运行

需要 Node.js 22.12+、Git 和 pnpm 10.28.0。

```sh
git clone https://github.com/aibuilder-leo/starmeta-ai.git
cd starmeta-ai
pnpm install --frozen-lockfile
pnpm dev
```

默认开发地址为 `http://127.0.0.1:5173/`，首页打开 v2-lite 工作台，`/#/v3` 打开常驻员工工作台。默认开发环境使用模拟运行时和合成数据。使用真实提供方时，由部署方配置各自的服务连接和权限。

开发分支从最新的 `main` 创建，PR 的目标分支为 `main`。

## OIDC 只读工作台

可使用 `deploy/Dockerfile`，传入构建参数 `STARMATE_P1_PREVIEW_BUILD=1`。部署方通过环境变量提供 OIDC issuer、client ID、client Secret、公开 HTTPS 地址及会话保护密钥。将公开 HTTPS 地址加上 `/rd-api/api/auth/callback` 后登记到身份提供方。项目访问由服务端按账号和项目权限校验。

## 开源门禁

提交前，从包含完整 Git 历史的工作区运行检查。将校验过的 Gitleaks 8.30.1 放入 PATH，或通过 `STARMETA_GITLEAKS` 指定程序路径。 [Gitleaks 发布包](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1)

```sh
pnpm check:public-source
pnpm test:public-source
```

推送和 PR 都会触发 GitHub Actions。CI 先检查发布范围、内部地址、无法扫描的文件，以及快照和 Git 历史中的疑似密钥。检查通过后，再执行应用测试和镜像检查。

## 许可证

[MIT](LICENSE)
