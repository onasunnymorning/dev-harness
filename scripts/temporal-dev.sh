#!/bin/sh
set -eu

data_root=${DH_HOME:-"$HOME/.developer-harness"}
case "$data_root" in
  /*) ;;
  *) printf '%s\n' 'DH_HOME must be an absolute path' >&2; exit 1 ;;
esac

umask 077
mkdir -p "$data_root/data"
exec temporal --disable-config-env --disable-config-file server start-dev \
  --headless --ip 127.0.0.1 --port "${DH_TEMPORAL_PORT:-7233}" \
  --db-filename "$data_root/data/temporal.sqlite"
