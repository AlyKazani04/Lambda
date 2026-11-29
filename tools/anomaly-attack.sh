#!/usr/bin/env bash
# B10 verification: generate a deterministic attack pcap and replay it through
# the anomaly analyser. Usage: tools/anomaly-attack.sh <port-scan|syn-flood|rst-flood|all>
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

exec "${SCRIPT_DIR}/../apps/proxy/node_modules/.bin/tsx" "${SCRIPT_DIR}/anomaly-attacks.ts" "$@"
