# 星伴控制面（v3 常驻研发员工）· Linux 容器镜像（技术方案 9.1 / 开发计划 V14）
#
# 账号与口令不写进镜像：所有凭证只经运行时环境变量或挂载的 Secret 注入。
# OS 隔离固定为 bubblewrap；镜像里没有 bwrap 时真实运行时**拒绝启动**，不退回无隔离执行。
ARG NODE_IMAGE=node:24-bookworm-slim
# Build only with --target permit-renewer. No workbench code or package installs.
FROM ${NODE_IMAGE} AS permit-renewer
WORKDIR /opt/renewer
COPY apps/rd-server/scripts/permit-renewer.ts ./
USER 10000:10000
ENTRYPOINT ["node", "--permission", "--allow-fs-read=/opt/renewer", "--allow-fs-read=/run/renewer", "--allow-fs-read=/run/renewal-api", "--allow-fs-read=/run/health", "--allow-fs-write=/run/health", "permit-renewer.ts"]

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# 只装构建所需；锁文件冻结版本。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/rd-server ./apps/rd-server
COPY apps/web ./apps/web
COPY templates ./templates
COPY patches ./patches
RUN corepack enable && pnpm install --frozen-lockfile --prefer-offline
ARG STARMATE_P1_PREVIEW_BUILD=0
ARG STARMATE_P1_WRITABLE_BUILD=0
RUN pnpm typecheck && case "$STARMATE_P1_PREVIEW_BUILD-$STARMATE_P1_WRITABLE_BUILD" in \
      0-0) pnpm --filter @starmeta-ai/web build ;; \
      1-0|0-1) VITE_RD_AUTH_MODE=oidc pnpm --filter @starmeta-ai/web build ;; \
      *) exit 2 ;; \
    esac

FROM ${NODE_IMAGE} AS runtime
# git：沙箱外的受控仓库操作；bubblewrap：DSH 子进程的 OS 隔离；tini：信号与僵尸进程。
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap git tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && (getent group starmate >/dev/null || groupadd --gid 10000 starmate) \
 && (getent passwd starmate >/dev/null || useradd --uid 10000 --gid 10000 --create-home --home-dir /home/starmate starmate) \
 && mkdir -p /data && chown 10000:10000 /data
WORKDIR /app
COPY --from=build --chown=10000:10000 /app/node_modules ./node_modules
COPY --from=build --chown=10000:10000 /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=build --chown=10000:10000 /app/packages ./packages
COPY --from=build --chown=10000:10000 /app/apps ./apps
COPY --from=build --chown=10000:10000 /app/templates ./templates
COPY --chown=10000:10000 deploy/entrypoint.sh /usr/local/bin/starmate-entrypoint
RUN chmod 0555 /usr/local/bin/starmate-entrypoint

# 运行身份：非 root；根文件系统只读；数据目录是唯一的持久可写挂载。
USER 10000:10000
ARG STARMATE_P1_PREVIEW_BUILD=0
ARG STARMATE_P1_WRITABLE_BUILD=0
ENV NODE_ENV=production \
    STARMATE_DATA_DIR=/data \
    STARMATE_RUNTIME=dsh \
    STARMATE_P1_PREVIEW_IMAGE=${STARMATE_P1_PREVIEW_BUILD} \
    STARMATE_P1_WRITABLE_IMAGE=${STARMATE_P1_WRITABLE_BUILD} \
    DSH_TELEMETRY_DISABLED=1
VOLUME ["/data"]
EXPOSE 4010
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4010/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/starmate-entrypoint"]
