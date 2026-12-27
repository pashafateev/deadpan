#!/bin/sh
# Runs the server as the unprivileged `node` user. A freshly mounted volume or
# bind mount usually belongs to root, so when the container starts as root this
# hands DATA_DIR to `node` first and then drops privileges. Started as any
# other user (docker run --user), it runs the command unchanged.
set -e

if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA_DIR"
  chown -R node:node "$DATA_DIR"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
