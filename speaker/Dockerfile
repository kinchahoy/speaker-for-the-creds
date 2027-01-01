# speaker's container image: speaker itself, its SSH jump server, and a sandboxed Chromium for browser sites.
# Use it to run speaker on a server or always-on box; on a laptop, `mise run init speaker` runs it without Docker.
# Normally built and started by compose.yaml next to this file (`mise run speaker:up`); nothing here needs editing.
# Settings go in speaker/.env (see .env.example); services, groups and secrets are set up in /admin.
# Built from the repository root (the pnpm workspace): docker build -f speaker/Dockerfile .
FROM node:26-slim AS dependencies
# Tested set in pnpm-lock.yaml by default; set LOCKED=0 to install the newest releases.
ARG LOCKED=1
WORKDIR /app
RUN npm install -g pnpm@latest
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY speaker/package.json speaker/
COPY bottle/package.json bottle/
RUN if [ "$LOCKED" = 1 ]; then pnpm install --filter speaker --prod --frozen-lockfile --ignore-scripts; \
  else pnpm update --filter speaker --prod --ignore-scripts --config.lockfile=false; fi

FROM node:26-slim
WORKDIR /app/speaker
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data \
  BROWSER_BROKER_PORT=3100 AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chromium-sandboxed
# Chromium and a font for browser sites, run by the user
# `browser` (setpriv, from util-linux, switches users at start).
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation openssh-server \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir /data && chown node:node /data \
  && useradd --system --no-create-home --shell /usr/sbin/nologin browser
# The local-shared-folder plugin's sftp-only login (uid 1000 like `node`, so host-owned files stay writable) and its
# chroot (password `*`: no password works, but sshd treats the account as unlocked); nothing runs unless compose turns the plugin on.
RUN mkdir -p /run/sshd /srv/sftp/shared && useradd -o -u 1000 -g 1000 -M -d /shared -s /usr/sbin/nologin files && usermod -p "*" files
COPY plugins/local-shared-folder /usr/local/share/local-shared-folder
# agent-browser always passes --no-sandbox in a container; dropping it keeps Chromium's own sandbox (the user namespaces
# it needs are what chrome-seccomp.json allows).
COPY --chmod=755 <<'EOF' /usr/local/bin/chromium-sandboxed
#!/bin/sh
for arg do
  shift
  [ "$arg" = --no-sandbox ] || set -- "$@" "$arg"
done
exec /usr/lib/chromium/chromium "$@"
EOF
# The broker as `browser` (unless BROWSER_BROKER=0), speaker as `node`. The broker token is made here when .env sets none.
COPY --chmod=755 <<'EOF' /usr/local/bin/speaker-start
#!/bin/sh
set -e
[ -z "$LOCAL_SHARED_FOLDER" ] || /usr/local/share/local-shared-folder/start
if [ "${BROWSER_BROKER:-1}" != "0" ]; then
  export BROWSER_BROKER_TOKEN="${BROWSER_BROKER_TOKEN:-$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')}"
  export BROWSER_BROKER_URL="http://127.0.0.1:$BROWSER_BROKER_PORT"
  printf '%s\n' "$BROWSER_BROKER_TOKEN" | env -i PATH="$PATH" HOME=/tmp BROWSER_BROKER_PORT="$BROWSER_BROKER_PORT" \
    AGENT_BROWSER_EXECUTABLE_PATH="$AGENT_BROWSER_EXECUTABLE_PATH" \
    setpriv --reuid=browser --regid=browser --init-groups sh -ec 'IFS= read -r BROWSER_BROKER_TOKEN; export BROWSER_BROKER_TOKEN; exec node browser-broker.ts' &
fi
HOME=/home/node exec setpriv --reuid=node --regid=node --init-groups node server.ts
EOF
COPY --from=dependencies /app/node_modules /app/node_modules
COPY --from=dependencies /app/speaker/node_modules ./node_modules
COPY speaker/package.json speaker/*.ts speaker/castle.png speaker/config.example.json speaker/presets.json speaker/messages.md ./
COPY speaker/kinds ./kinds
COPY speaker/speaker-creds ./speaker-creds
# Setup's preset picker reads the packs: `../packs/` from /app/speaker is /app/packs.
COPY packs /app/packs
EXPOSE 3000
# Starts as root holding only SETUID and SETGID (compose.yaml) and drops at once to the two users.
CMD ["speaker-start"]
