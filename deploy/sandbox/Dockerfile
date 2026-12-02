FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates coreutils findutils git grep sed tar \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10000 starmate \
    && useradd --uid 10000 --gid 10000 --create-home starmate \
    && install -d -o 10000 -g 10000 /workspace \
    && corepack enable
COPY workspace-tool.mjs /opt/starmate/workspace-tool.mjs
ENV HOME=/home/starmate COREPACK_HOME=/home/starmate/.cache/node/corepack
WORKDIR /workspace
USER 10000:10000
CMD ["/usr/bin/sleep", "infinity"]
