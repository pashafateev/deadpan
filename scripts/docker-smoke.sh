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

cleanup() {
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
  docker logs "$name" >&2 || true
  exit 1
}

# No PORT, DATA_DIR or NODE_ENV here: the image must supply them itself.
docker run -d --name "$name" -p 127.0.0.1::8080 -v "$data_dir:/data" \
  -e TABLE_PASSWORD=smoke-test \
  -e SESSION_SECRET=smoke-test-secret-0123456789abcdef \
  -e ALLOWED_ORIGINS=http://localhost:8080 \
  "$image" >/dev/null

port="$(docker port "$name" 8080/tcp | head -n 1 | sed 's/.*://')"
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
asset="$(printf '%s' "$index" | grep -o '/assets/[^"]*\.js' | head -n 1)"
[ -n "$asset" ] || fail "index.html references no /assets/*.js bundle"
curl -fsS -o /dev/null "$base$asset" || fail "$asset is missing from the image"
echo "ok: client index.html and $asset"

status="$(curl -s -o /dev/null -w '%{http_code}' "$base/live")"
[ "$status" = 200 ] || fail "/live answered $status, expected 200"
echo "ok: /live 200"

status="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'origin: http://localhost:8080' \
  -d '{"password":"smoke-test"}' "$base/api/session")"
[ "$status" = 200 ] || fail "POST /api/session answered $status, expected 200"
echo "ok: password gate issues a session"

# Looked up through a second container: on Linux the host user can no longer
# read the directory once the entrypoint has handed it to `node`.
docker run --rm --entrypoint test -v "$data_dir:/data" "$image" -f /data/deadpan.db \
  || fail "deadpan.db was not created in the mounted data directory"
echo "ok: deadpan.db in DATA_DIR"

user="$(docker exec "$name" awk '/^Uid:/ { print $2 }' /proc/1/status)"
[ "$user" != 0 ] || fail "the server runs as root"
echo "ok: server runs as uid $user"

docker stop -t 10 "$name" >/dev/null
code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
[ "$code" = 0 ] || fail "the server exited with $code on SIGTERM, expected a clean 0"
echo "ok: clean shutdown on SIGTERM"
