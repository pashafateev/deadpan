#!/usr/bin/env bash
# Smoke test for the production image: starts it with a temporary data
# directory and throwaway production settings, then fails unless /healthz
# answers 200, the built client is served, and the database lands in DATA_DIR.
#
#   docker build -t deadpan .
#   scripts/docker-smoke.sh deadpan
set -euo pipefail

image="${1:-deadpan}"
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

status="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'origin: http://localhost:8080' \
  -d '{"password":"smoke-test"}' "$base/api/session" || true)"
[ "$status" = 200 ] || fail "POST /api/session answered $status, expected 200"
echo "ok: password gate issues a session"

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
