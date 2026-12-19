FROM node:22-bookworm-slim

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    XDG_DATA_HOME=/var/data/.local/share \
    XDG_CONFIG_HOME=/var/data/.config \
    XDG_STATE_HOME=/var/data/.local/state \
    DATA_DIR=/var/data \
    STATE_FILE=/var/data/state.json \
    OPENCODE_URL=http://127.0.0.1:4096 \
    OPENCODE_DIRECTORY=/workspace

RUN corepack enable && corepack prepare pnpm@12.22.0 --activate \
    && npm install --global @opencode/cli@2.4.1 \
    && mkdir -p /app /workspace /var/data

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
COPY deploy/opencode.json /var/data/.config/opencode/opencode.json
RUN chmod +x ./deploy/start.sh

CMD ["./deploy/start.sh"]
