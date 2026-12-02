#!/bin/sh
# 星伴控制面启动入口（V14）：校验运行前提 → 建数据目录 → 前台运行服务。
# 隔离或配置不可用时**立即退出**（非零），不回退到无隔离执行。
set -eu

fail() {
  echo "starmate: $1" >&2
  exit 1
}

case "${STARMATE_P1_PREVIEW_IMAGE:-0}" in
  1) exec node --import tsx apps/rd-server/src/p1-preview-main.ts ;;
  0) ;;
  *) fail "invalid P1 preview image profile" ;;
esac

case "${STARMATE_P1_WRITABLE_IMAGE:-0}" in
  1) export STARMATE_P1_MODE=writable ;;
  0) ;;
  *) fail "invalid P1 writable image profile" ;;
esac

: "${STARMATE_DATA_DIR:=/data}"
export STARMATE_DATA_DIR

# 1. OS 隔离（bubblewrap）必须在位；DSH 真实运行时不允许无隔离启动。
command -v bwrap >/dev/null 2>&1 || fail "缺少 bubblewrap（bwrap），拒绝在无 OS 隔离的情况下启动真实运行时"
command -v git >/dev/null 2>&1 || fail "缺少 git"

# 2. 数据目录必须可写（WAL + 备份都写在这里）；镜像根文件系统只读。
mkdir -p "$STARMATE_DATA_DIR/backups" 2>/dev/null || fail "数据目录不可写：$STARMATE_DATA_DIR"
[ -w "$STARMATE_DATA_DIR" ] || fail "数据目录不可写：$STARMATE_DATA_DIR"

# 3. 模型路由与凭证只从环境变量读取；缺失时服务自身会失败关闭，这里只做提前失败。
if [ "${STARMATE_RUNTIME:-fake}" = "dsh" ] && [ -z "${STARMATE_MODEL_BASE_URL:-}" ]; then
  fail "STARMATE_RUNTIME=dsh 时必须配置 STARMATE_MODEL_BASE_URL"
fi

# 4. 前台运行，交由 tini 传递信号。
exec node --import tsx apps/rd-server/src/main.ts
