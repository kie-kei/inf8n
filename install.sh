#!/bin/sh
# Keep the entire installation inside one command when piped into sh.
install_inf8n() (
  set -eu
  umask 077
  if ! node -e 'process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 1)' 2>/dev/null; then
    echo 'inf8n requires Node.js 24 on PATH.' >&2
    exit 1
  fi

  bin="$HOME/.local/bin"
  lib="$HOME/.local/lib/inf8n"
  cli="$lib/src/app/agent.ts"
  mkdir -p "$bin" "$HOME/.local/lib"
  if [ -e "$bin/inf8n" ] || [ -L "$bin/inf8n" ]; then
    if [ "$(readlink "$bin/inf8n" || :)" != "$cli" ]; then
      echo "Refusing to replace $bin/inf8n" >&2
      exit 1
    fi
  fi
  if [ -L "$lib" ] || { [ -e "$lib" ] && [ ! -f "$lib/.installed-by-inf8n" ]; }; then
    echo "Refusing to replace $lib" >&2
    exit 1
  fi

  tmp=$(mktemp -d "$HOME/.local/lib/.inf8n.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL https://codeload.github.com/kie-kei/inf8n/tar.gz/refs/heads/main -o "$tmp/source.tar.gz"
  tar -xzf "$tmp/source.tar.gz" -C "$tmp" inf8n-main/package.json inf8n-main/LICENSE \
    inf8n-main/src/app/agent.ts inf8n-main/src/app/client.ts inf8n-main/src/app/body.ts \
    inf8n-main/src/shared/limits.ts inf8n-main/src/shared/validation.ts
  new="$tmp/inf8n-main"
  chmod 700 "$new/src/app/agent.ts"
  "$new/src/app/agent.ts" --help >/dev/null
  touch "$new/.installed-by-inf8n"
  if [ -d "$lib" ]; then mv "$lib" "$tmp/previous"; fi
  if ! mv "$new" "$lib"; then
    if [ -d "$tmp/previous" ]; then mv "$tmp/previous" "$lib"; fi
    exit 1
  fi
  if [ ! -L "$bin/inf8n" ]; then ln -s "$cli" "$bin/inf8n"; fi
  echo "Installed $bin/inf8n"
  case ":$PATH:" in
    *":$bin:"*) ;;
    *) echo 'Add to your shell profile: export PATH="$HOME/.local/bin:$PATH"' ;;
  esac
  echo 'Run inf8n --help to get started.'
)
install_inf8n
