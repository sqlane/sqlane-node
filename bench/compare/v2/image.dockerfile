# The image of every container of the v2 comparison (stage.mjs): PostgreSQL, Redis, Node.js and pnpm, and the tools of
# the harness. The repository is mounted at /work at run time; nothing of it is copied here. matrix.mjs runs on the
# host and starts the containers.
#
#   podman build -f bench/compare/v2/image.dockerfile -t localhost/sqlane-bench:v2 bench/compare/v2
#
# Redis's signing key: packages.redis.io/gpg answers 403 since the key changed, so it comes from the Ubuntu keyserver,
# checked against its fingerprint.
ARG DEBIAN_IMAGE=debian:trixie-slim

FROM ${DEBIAN_IMAGE}

ARG NODE_VERSION=26.13.0
ARG NODE_SHA256=d28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997
ARG PNPM_VERSION=12.18.0
ARG PG_MAJOR=18
ARG PG_VERSION=18.7-1.pgdg13+5
ARG REDIS_VERSION=6:8.12.2-1rl1~trixie1
ARG REDIS_FINGERPRINT=7D18B3118601AE8E7164060C1DAFBC586C45B649
ARG DEBIAN_FRONTEND=noninteractive
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Base tools (iproute2: tc, for netem on eth0; util-linux: setpriv and taskset; procps: ps) and the apt repositories of
# PGDG and Redis
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl gnupg procps tar xz-utils python3 iproute2 util-linux libatomic1 \
    && install -d /usr/share/keyrings \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg \
    && echo 'deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main' \
        > /etc/apt/sources.list.d/pgdg.list \
    && curl -fsSL "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x${REDIS_FINGERPRINT}" \
        | gpg --dearmor -o /usr/share/keyrings/redis.gpg \
    && gpg --show-keys --with-colons /usr/share/keyrings/redis.gpg | grep -q "^fpr:::::::::${REDIS_FINGERPRINT}:" \
    && echo 'deb [signed-by=/usr/share/keyrings/redis.gpg] https://packages.redis.io/deb trixie main' \
        > /etc/apt/sources.list.d/redis.list \
    && rm -rf /var/lib/apt/lists/*

# PostgreSQL (its contrib, pg_stat_statements, is in the server package) and Redis, from their own repositories. The
# packaging must not create a cluster or start a server.
RUN apt-get update \
    && install -d /etc/postgresql-common/createcluster.d \
    && echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.d/no_main.conf \
    && printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && chmod +x /usr/sbin/policy-rc.d \
    && apt-get install -y --no-install-recommends \
        "postgresql-${PG_MAJOR}=${PG_VERSION}" "postgresql-client-${PG_MAJOR}=${PG_VERSION}" \
        "redis-server=${REDIS_VERSION}" "redis-tools=${REDIS_VERSION}" \
    && rm -f /usr/sbin/policy-rc.d \
    && test -f "/usr/share/postgresql/${PG_MAJOR}/extension/pg_stat_statements.control" \
    && rm -rf /var/lib/apt/lists/*

# Node.js (the official tarball, checked against SHASUMS256.txt) and pnpm
RUN curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
        --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE' --exclude='*/include' \
    && rm /tmp/node.tar.xz \
    && npm install -g "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force \
    && rm -rf /root/.npm

# Fails the build on a missing shared library of a server binary
RUN for binary in /usr/lib/postgresql/${PG_MAJOR}/bin/postgres /usr/bin/redis-server /usr/local/bin/node; do \
        if ldd "$binary" | grep 'not found'; then echo "missing libraries: $binary"; exit 1; fi; \
    done

# PostgreSQL refuses to run as root; the containers start as root (tc), then run as bench
RUN useradd --create-home --uid 1000 --user-group --shell /bin/bash bench \
    && install -d -o bench -g bench /work

ENV PG_BIN=/usr/lib/postgresql/${PG_MAJOR}/bin \
    REDIS_BIN=/usr/bin

WORKDIR /work
USER bench
