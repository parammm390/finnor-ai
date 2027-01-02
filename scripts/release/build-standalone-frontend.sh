#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || -e "$1" || -L "$1" ]]; then
  echo "Usage: build-standalone-frontend.sh <new output directory>" >&2
  exit 1
fi

for env_file in .env .env.local .env.production .env.production.local; do
  if [[ -e "$env_file" || -L "$env_file" ]]; then
    echo "Use process environment variables for the portable build. Remove $env_file from the build checkout." >&2
    exit 1
  fi
done

commit_sha="$(git rev-parse HEAD)"
if [[ "${GITHUB_SHA:-$commit_sha}" != "$commit_sha" ]]; then
  echo "Frontend build checkout differs from the requested GitHub revision" >&2
  exit 1
fi

export NEXT_PUBLIC_FINNOR_COMMIT_SHA="$commit_sha"
export FINNOR_BUILD_ID="finnor-${commit_sha:0:12}"
FINNOR_FRONTEND_STANDALONE=1 NEXT_TELEMETRY_DISABLED=1 npm run build

bundle=.next/standalone
test -f "$bundle/server.js"
test "$(cat "$bundle/.next/BUILD_ID")" = "$FINNOR_BUILD_ID"
cp -R public "$bundle/"
cp -R .next/static "$bundle/.next/"
mv "$bundle" "$1"
