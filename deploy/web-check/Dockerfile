# Build from the repository root, passing the approved control image digest.
ARG DEPS_IMAGE
FROM ${DEPS_IMAGE} AS deps
FROM mcr.microsoft.com/playwright:v1.56.1-noble@sha256:42f02d323c310069b4d54c94bd91a608966a486c3492c48ae0b1cea747ec5ca2
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=deps /app/package.json /app/pnpm-lock.yaml /app/
COPY --from=deps /app/apps/web/node_modules /app/apps/web/node_modules
COPY --from=deps /app/apps/web/package.json /app/apps/web/
COPY --from=deps /app/apps/rd-server/node_modules /app/apps/rd-server/node_modules
COPY --from=deps /app/apps/rd-server/package.json /app/apps/rd-server/
COPY --from=deps /app/packages/contracts/node_modules /app/packages/contracts/node_modules
COPY --from=deps /app/packages/contracts/package.json /app/packages/contracts/
# Copy only trusted runner code. Approved offline dependency packs under
# /opt/runtime are added separately and pinned by the final worker digest.
COPY deploy/sandbox/workspace-tool.mjs deploy/web-check/*.mjs deploy/web-check/asgi.py /opt/starmate/
RUN command -v git && command -v timeout && test -x /ms-playwright/chromium_headless_shell-1194/chrome-linux/headless_shell
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright HOME=/home/starmate
USER 10000:10000
WORKDIR /workspace
CMD ["/usr/bin/sleep", "infinity"]
