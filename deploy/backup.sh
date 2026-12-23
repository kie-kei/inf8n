#!/bin/sh
# Run from the Compose project directory. Snapshot the whole stopped volume.
set -eu
umask 077
archive=${1:?Usage: sh deploy/backup.sh /absolute/path/backup.tar}
case "$archive" in /*) ;; *) echo "Use an absolute archive path" >&2; exit 1 ;; esac
if [ -e "$archive" ] || [ -L "$archive" ]; then
  echo "Archive already exists" >&2
  exit 1
fi
running=$(docker compose ps -q --status running inf8n)
if [ -z "$running" ]; then
  echo "Start the intended inf8n instance before backup" >&2
  exit 1
fi

tmp=$(mktemp "$archive.partial.XXXXXX")
trap 'rm -f "$tmp"' EXIT
docker compose stop inf8n
trap 'rm -f "$tmp"; docker compose start inf8n' EXIT
docker compose run --rm --no-deps -T --entrypoint tar inf8n -C /data -cf - inf8n > "$tmp"
tar -tf "$tmp" inf8n/inf8n.sqlite >/dev/null
ln "$tmp" "$archive"
