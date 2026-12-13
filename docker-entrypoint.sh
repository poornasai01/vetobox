#!/bin/sh
set -eu
# Railway mounts volumes as root. Drop privileges before starting Node.
if [ "$(id -u)" = 0 ]; then
  mkdir -p /app/data
  chown -R node:node /app/data
  chmod 700 /app/data
  exec gosu node "$@"
fi
exec "$@"
