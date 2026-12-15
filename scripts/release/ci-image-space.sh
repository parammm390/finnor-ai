#!/usr/bin/env bash
# Only disposable hosted runners may remove preinstalled SDKs. Keep the
# original cleanup for small runners and unknown free-space readings.
set -euo pipefail
if [[ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo "Leaving system toolchains intact outside GitHub-hosted runners"
  exit 0
fi
free_kib="$(df -Pk / | awk 'NR == 2 {print $4}')" || free_kib=
if [[ "$free_kib" =~ ^[0-9]+$ ]] && (( free_kib >= 80 * 1024 * 1024 )); then
  echo "At least 80 GiB available for BuildKit and the loaded image"
  exit 0
fi
sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /usr/local/.ghcup /opt/hostedtoolcache/CodeQL /usr/share/swift
df -h /
