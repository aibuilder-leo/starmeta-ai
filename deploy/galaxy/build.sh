#!/usr/bin/env bash
# Build from two Git commits, never the working directories or local config.
set -euo pipefail
umask 022
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
: "${EZ_MCP_DIR:?Set to the authorized ezone-mcp Git checkout}"
: "${EZ_MCP_REV:?Set the full approved ezone-mcp commit}"
: "${CONTROL_REPO:?Set the registry path for the workbench}"
: "${SANDBOX_REPO:?Set the registry path for the workspace tool}"
: "${RELEASE_FILE:?Set a new path outside both checkouts for the pinned release}"
[[ "$EZ_MCP_REV" =~ ^[a-f0-9]{40}$ && ! -e "$RELEASE_FILE" ]] || { echo 'Check MCP revision and output path' >&2; exit 1; }
case "${1:-}" in ""|--prepare) ;; *) echo "usage: $0 [--prepare]" >&2; exit 1;; esac
rev=$(git -C "$root" rev-parse --verify HEAD)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
ctx="$tmp/context"
kit="$tmp/ezonekit"
mkdir -p "$ctx" "$kit/source"
git -C "$root" archive "$rev" -- .dockerignore package.json pnpm-lock.yaml pnpm-workspace.yaml \
  tsconfig.base.json apps/rd-server apps/web packages templates patches deploy | tar -x -C "$ctx"
git -C "$EZ_MCP_DIR" archive "$EZ_MCP_REV" -- pyproject.toml uv.lock README.md src/ezone_mcp | tar -x -C "$kit/source"
if [[ -n "${SANDBOX_PROJECT:-}" || -n "${SANDBOX_NPM_PACKS:-}" ]]; then
  sandbox="$ctx/deploy/sandbox"
  python3 -I -B "$ctx/deploy/galaxy/offline.py" "${SANDBOX_PROJECT:?}" "${SANDBOX_NPM_PACKS:?}" "$sandbox/offline"
  chmod -R a+rX "$sandbox/offline"
  printf '\nCOPY offline/ /opt/starmate/offline/\n' >> "$sandbox/Dockerfile"
fi
# Prepare relocatable Linux wheels even when the builder's host runs macOS.
uv python install --no-bin --install-dir "$kit/python" cpython-3.12.13-linux-x86_64-gnu
uv export --project "$kit/source" --frozen --no-dev --no-emit-project --no-header \
  --output-file "$kit/requirements.txt" > /dev/null
uv pip install --target "$kit/modules" --python-version 3.12.13 --python-platform x86_64-manylinux_2_36 \
  --only-binary :all: --require-hashes --no-deps --link-mode copy -r "$kit/requirements.txt"
cat > "$kit/ezone-mcp" <<'SH'
#!/bin/sh
set -eu
export PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1 PYTHONPATH=/opt/ezone/modules
exec /opt/ezone/python/bin/python3.12 -B -P -m ezone_mcp.server "$@"
SH
chmod 0555 "$kit/ezone-mcp"
chmod -R a+rX "$kit"
test -x "$kit/python/cpython-3.12.13-linux-x86_64-gnu/bin/python3.12"
test -f "$kit/source/src/ezone_mcp/server.py"
test -d "$kit/modules/fastmcp"
cat >> "$ctx/deploy/Dockerfile" <<'DOCKER'

COPY --from=ezonekit /python/cpython-3.12.13-linux-x86_64-gnu /opt/ezone/python
COPY --from=ezonekit /modules /opt/ezone/modules
COPY --from=ezonekit /source/src/ezone_mcp /opt/ezone/modules/ezone_mcp
COPY --from=ezonekit /ezone-mcp /opt/ezone/ezone-mcp
RUN PYTHONPATH=/opt/ezone/modules /opt/ezone/python/bin/python3.12 -BP -c "import ezone_mcp.server"
DOCKER
printf 'Prepared workbench %s, MCP %s\n' "$rev" "$EZ_MCP_REV"
if [[ "${1:-}" == --prepare ]]; then exit 0; fi
tag="intake-${rev:0:12}-${EZ_MCP_REV:0:12}-$(date -u +%Y%m%d%H%M%S)"
common=(--platform linux/amd64 --label "org.opencontainers.image.revision=$rev" --push)
docker buildx build "${common[@]}" --metadata-file "$tmp/sandbox.json" -t "$SANDBOX_REPO:$tag" "$ctx/deploy/sandbox"
docker buildx build "${common[@]}" --metadata-file "$tmp/control.json" -t "$CONTROL_REPO:$tag" \
  --label "starmate.ai.ezone-mcp=$EZ_MCP_REV" --build-arg STARMATE_P1_WRITABLE_BUILD=1 \
  --build-context "ezonekit=$kit" -f "$ctx/deploy/Dockerfile" "$ctx"
image_digest() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["containerimage.digest"])' "$1"
}
python3 "$here/manage.py" pin --revision "$rev" --image "$CONTROL_REPO@$(image_digest "$tmp/control.json")" \
  --sandbox "$SANDBOX_REPO@$(image_digest "$tmp/sandbox.json")" > "$tmp/release.json"
( set -o noclobber; cat "$tmp/release.json" > "$RELEASE_FILE" )
printf 'Pinned release in %s\n' "$RELEASE_FILE"
