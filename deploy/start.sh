#!/bin/sh
set -eu

if [ -z "${OPENCODE_PASSWORD:-}" ]; then
  echo "OPENCODE_PASSWORD must be configured as a private deployment secret." >&2
  exit 1
fi

mkdir -p "$XDG_DATA_HOME/opencode" "$XDG_CONFIG_HOME/opencode" "$XDG_STATE_HOME/opencode" /var/data /workspace

opencode serve --hostname 127.0.0.1 --port 4096 &
opencode_pid=$!
bot_pid=""

shutdown() {
  trap - INT TERM EXIT
  if [ -n "$bot_pid" ]; then
    kill -TERM "$bot_pid" 2>/dev/null || true
  fi
  kill -TERM "$opencode_pid" 2>/dev/null || true
  if [ -n "$bot_pid" ]; then
    wait "$bot_pid" 2>/dev/null || true
  fi
  wait "$opencode_pid" 2>/dev/null || true
}
trap shutdown INT TERM EXIT

node --input-type=module <<'NODE'
const auth = Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")
let lastError = "server did not become ready"
for (let attempt = 0; attempt < 60; attempt += 1) {
  try {
    const response = await fetch("http://127.0.0.1:4096/api/info", {
      headers: { authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(1500),
    })
    if (response.ok) process.exit(0)
    lastError = `server returned HTTP ${response.status}`
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
  }
  await new Promise((resolve) => setTimeout(resolve, 1000))
}
console.error(`[startup] OpenCode failed readiness check: ${lastError}`)
process.exit(1)
NODE

node --env-file-if-exists=.env src/index.ts &
bot_pid=$!
set +e
wait "$bot_pid"
status=$?
set -e
bot_pid=""
exit "$status"
