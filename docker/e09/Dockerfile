# Built by `dh repo prepare` from a project's committed dependency manifests.
# Only this build uses the network. Checks run later with networking disabled.
FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update \
    && apt-get install --yes --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
ARG PNPM_VERSION
RUN npm install --global --ignore-scripts --no-audit --no-fund "pnpm@${PNPM_VERSION}"
COPY --chown=node:node manifests/ /opt/project/
USER 1000:1000
WORKDIR /opt/project
RUN HOME=/tmp/install pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --store-dir=/tmp/install/store \
    && rm -rf /tmp/install
COPY runner.mjs /opt/dh/runner.mjs
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/dh/runner.mjs"]
