#!/bin/sh
# Prints fresh secrets for deploy/.env:  deploy/gen-secrets.sh >> deploy/.env
set -e
r() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
echo "ADMIN_API_KEY=adm_$(r 24)"
echo "INTERNAL_SECRET=$(r 24)"
echo "TOKEN_SIGNING_KEY=$(r 32)"
echo "CREDENTIALS_KEYS=k$(date +%Y%m):$(r 32)"
echo "POSTGRES_PASSWORD=$(r 16)"
