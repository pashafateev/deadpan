#!/usr/bin/env bash
# Smoke test for the production image: starts it with a temporary data
# directory and throwaway production settings, then fails unless /healthz
# answers 200, the built client is served, and the database lands in DATA_DIR.
#
#   docker build -t deadpan .
#   scripts/docker-smoke.sh deadpan
#
# A second argument is the BUILD_VERSION the image was built with, if any; the
# client must then carry exactly that version.
set -euo pipefail

image="${1:-deadpan}"
expected_version="${2:-}"
name="deadpan-smoke-$$"
data_dir="$(mktemp -d)"
ENV_CANARY=env-file-canary.invalid

# Every failure, whether through `fail` or a command that stops the script
# under `set -e`, leaves through here, so the container's logs always print.
cleanup() {
  local code=$?
  if [ "$code" != 0 ]; then
    echo "--- container logs ---" >&2
    docker logs "$name" >&2 || true
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  # The container gave the directory to its own user, so empty it and hand it
  # back from inside a container before removing it.
  docker run --rm --entrypoint sh -v "$data_dir:/data" "$image" \
    -c "rm -rf /data/* && chown $(id -u):$(id -g) /data" >/dev/null 2>&1 || true
  rmdir "$data_dir" 2>/dev/null || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# No PORT, DATA_DIR or NODE_ENV here: the image must supply them itself.
docker run -d --name "$name" -p 127.0.0.1::8080 -v "$data_dir:/data" \
  -e TABLE_PASSWORD=smoke-test \
  -e SESSION_SECRET=smoke-test-secret-0123456789abcdef \
  -e ALLOWED_ORIGINS=http://localhost:8080 \
  "$image" >/dev/null

port="$(docker port "$name" 8080/tcp | head -n 1 | sed 's/.*://')" || fail "the container publishes no port 8080"
[ -n "$port" ] || fail "the container publishes no port 8080"
base="http://127.0.0.1:$port"

status=000
for _ in $(seq 1 30); do
  status="$(curl -s -o /dev/null -w '%{http_code}' "$base/healthz" || true)"
  [ "$status" = 200 ] && break
  [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || fail "the container exited"
  sleep 1
done
[ "$status" = 200 ] || fail "/healthz answered $status, expected 200"
echo "ok: /healthz 200"

index="$(curl -fsS "$base/")" || fail "/ did not serve the client"
asset="$(printf '%s' "$index" | grep -o '/assets/[^"]*\.js' | head -n 1 || true)"
[ -n "$asset" ] || fail "index.html references no /assets/*.js bundle"
bundle="$(curl -fsS "$base$asset")" || fail "$asset is missing from the image"
echo "ok: client index.html and $asset"

# A developer's .env file must never reach the build: Vite would bake its
# VITE_SERVER_URL into the production client. CI plants .env files holding this
# marker before building (see .github/workflows/docker.yml); to check by hand:
#   echo "VITE_SERVER_URL=ws://$ENV_CANARY/ws" > client/.env.local
case "$bundle" in
  *"$ENV_CANARY"*) fail "a local .env file was built into the client; check .dockerignore" ;;
esac
echo "ok: no local .env file in the client bundle"

status="$(curl -s -o /dev/null -w '%{http_code}' "$base/live" || true)"
[ "$status" = 200 ] || fail "/live answered $status, expected 200"
echo "ok: /live 200"

session="$(curl -fsS -X POST -H 'origin: http://localhost:8080' \
  -d '{"password":"smoke-test"}' "$base/api/session")" || fail "POST /api/session did not answer 200"
token="$(printf '%s' "$session" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
[ -n "$token" ] || fail "POST /api/session returned no token"
echo "ok: password gate issues a session"

# The build stamps a version into the client and into version.json, and the
# server refuses a hello carrying any other version (#11). All three must agree
# inside the image, or every player is told to reload forever.
version="$(curl -fsS "$base/version.json" | sed -n 's/.*"buildVersion":"\([^"]*\)".*/\1/p' || true)"
[ -n "$version" ] || fail "/version.json is missing or has no buildVersion"
[ -z "$expected_version" ] || [ "$version" = "$expected_version" ] \
  || fail "version.json says $version, expected BUILD_VERSION $expected_version"
case "$bundle" in
  *"$version"*) ;;
  *) fail "the client bundle does not carry build version $version" ;;
esac
echo "ok: version.json and the client bundle agree on $version"

# Sends a hello over a real WebSocket from inside the container, using the
# server's own ws dependency, and prints how the server answered.
hello() {
  docker exec -i -w /app/server -e TOKEN="$token" -e VERSION="$1" "$name" node --input-type=module - <<'JS'
import WebSocket from 'ws';
const socket = new WebSocket('ws://127.0.0.1:8080/ws', { origin: 'http://localhost:8080' });
const timer = setTimeout(() => { console.log('timeout'); process.exit(0); }, 5000);
socket.on('open', () => socket.send(JSON.stringify({
  kind: 'hello', token: process.env.TOKEN, name: 'Smoke', avatar: '🦊', buildVersion: process.env.VERSION,
})));
socket.on('message', (raw) => {
  const message = JSON.parse(raw.toString());
  if (message.kind === 'heartbeat') return;
  console.log(message.kind === 'error' ? `error ${message.code}` : message.kind);
  clearTimeout(timer);
  socket.terminate();
});
socket.on('error', (error) => { console.log(`failed ${error.message}`); process.exit(0); });
JS
}
reply="$(hello "$version")" || fail "could not send a hello from inside the container"
[ "$reply" = snapshot ] || fail "a hello with the served build version got '$reply', expected a snapshot"
reply="$(hello "not-$version")" || fail "could not send a hello from inside the container"
[ "$reply" = "error version-mismatch" ] || fail "a hello with another build version got '$reply', expected a version mismatch"
echo "ok: hello accepted with the served version, refused with another"

# Looked up through a second container: on Linux the host user can no longer
# read the directory once the entrypoint has handed it to `node`.
docker run --rm --entrypoint test -v "$data_dir:/data" "$image" -f /data/deadpan.db \
  || fail "deadpan.db was not created in the mounted data directory"
echo "ok: deadpan.db in DATA_DIR"

user="$(docker exec "$name" awk '/^Uid:/ { print $2 }' /proc/1/status)" || fail "could not read the server's user"
[ "$user" != 0 ] || fail "the server runs as root"
echo "ok: server runs as uid $user"

docker stop -t 10 "$name" >/dev/null || fail "the container did not stop"
code="$(docker inspect -f '{{.State.ExitCode}}' "$name")" || fail "could not read the exit code"
[ "$code" = 0 ] || fail "the server exited with $code on SIGTERM, expected a clean 0"
echo "ok: clean shutdown on SIGTERM"
