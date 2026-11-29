#!/usr/bin/env bash
# A8: regenerate the local demo certificates. Generated material is ignored by
# git; never commit a private key, even for a throwaway project.
set -euo pipefail

cd "$(dirname "$0")/.."
CERT_DIR="${CERT_DIR:-certs}"
mkdir -p "$CERT_DIR"
hosts=(secure.example tunnel.example)

if command -v mkcert >/dev/null 2>&1; then
  for host in "${hosts[@]}"; do
    mkcert -cert-file "$CERT_DIR/${host}.pem" -key-file "$CERT_DIR/${host}-key.pem" "$host"
  done
  echo "Generated mkcert-trusted certificates in $CERT_DIR/ (browser: no warning)."
else
  echo "mkcert not found: generating self-signed certificates for wire tests only." >&2
  echo "Browsers will warn. Install mkcert and re-run for the no-warning criterion." >&2
  for host in "${hosts[@]}"; do
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
      -keyout "$CERT_DIR/${host}-key.pem" -out "$CERT_DIR/${host}.pem" \
      -subj "/CN=${host}" \
      -addext "subjectAltName=DNS:${host}" >/dev/null 2>&1
  done
fi
