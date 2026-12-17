FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS download
WORKDIR /download
RUN npm pack --ignore-scripts @opencode/cli-linux-arm64@2.5.1 \
    && node -e 'const fs=require("node:fs"), crypto=require("node:crypto"); if(crypto.createHash("sha512").update(fs.readFileSync("opencode-cli-linux-arm64-2.5.1.tgz")).digest("base64")!=="2CZ0V0Fd5be4B1K+eh9B8UISg+LxifXlwsiOMGCCgZswYeqVrPLu7XbXA0+WYk/sAAC6sydUer8YJxoEJJwMpA==") process.exit(1)' \
    && tar -xzf opencode-cli-linux-arm64-2.5.1.tgz

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
COPY --from=download /download/package/bin/opencode /usr/local/bin/opencode
COPY config.json config-architect.json runner.mjs provider.mjs relay.mjs /opt/dh/
USER 1000:1000
WORKDIR /opt/dh
RUN --network=none version="$(opencode --version)" \
    && printf '%s\n' "$version" \
    && test "$version" = 'opencode v2.5.1'
ENTRYPOINT ["node", "/opt/dh/runner.mjs"]
