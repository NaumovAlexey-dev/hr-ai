#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
for runtime in "$(command -v node || true)" /usr/bin/node; do
  if [[ -x "$runtime" ]] && "$runtime" -e 'process.exit(Number(process.versions.node.split(".")[0])>=24?0:1)'; then
    export PATH="$(dirname "$runtime"):$PATH"
    if [[ ! -d node_modules/fastify ]]; then npm ci; fi
    exec "$runtime" scripts/demo.ts
  fi
done
echo "Для запуска установите Node.js 24 или новее." >&2
exit 1
