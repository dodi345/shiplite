# Build machine for release/e2e-github.sh: Ubuntu 24.04 x86_64 with the tools a GitHub runner brings along. Same system
# as the server on purpose: programs and wheels built here must also run there.
# Go, Node and Composer come from their official images; the workflow's own steps install Rust, pnpm and Bun.
FROM node:24-slim AS node
FROM golang:1.27 AS go
FROM composer:2 AS composer

FROM ubuntu:24.04
RUN apt-get update -q \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
      build-essential ca-certificates curl git openssh-client unzip xz-utils rustup python3 python3-pip python3-venv \
      php-cli php-curl php-mbstring php-sqlite3 php-xml php-zip \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash runner
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=go /usr/local/go /usr/local/go
COPY --from=composer /usr/bin/composer /usr/local/bin/composer
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
 && ln -s /usr/local/go/bin/go /usr/local/bin/go
USER runner
WORKDIR /home/runner
CMD ["sleep", "infinity"]
