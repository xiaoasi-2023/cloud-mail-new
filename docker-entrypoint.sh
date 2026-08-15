#!/bin/sh
set -eu

mkdir -p "${DATA_DIR:-/data}"
chown -R cloudmail:cloudmail "${DATA_DIR:-/data}"

exec gosu cloudmail "$@"
