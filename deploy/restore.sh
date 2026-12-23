#!/bin/sh
# Restore only trusted archives, into a new volume. Do not initialize first.
set -eu
archive=${1:?Usage: sh deploy/restore.sh /absolute/path/backup.tar}
running=$(docker compose ps -q --status running inf8n)
if [ -n "$running" ]; then
  echo "Refusing to restore over a running instance" >&2
  exit 1
fi
docker compose run --rm --no-deps -T --entrypoint sh inf8n -ec '
  cd /data
  if [ -e inf8n ] || [ -L inf8n ]; then
    echo "Expected an empty volume, found /data/inf8n" >&2
    exit 1
  fi
  tmp=$(mktemp -d /data/.restore.XXXXXX)
  trap "rm -rf $tmp" EXIT
  tar -xf - -C "$tmp" inf8n
  test -s "$tmp/inf8n/inf8n.sqlite"
  chmod 700 "$tmp/inf8n"
  mv -T "$tmp/inf8n" inf8n
' < "$archive"
