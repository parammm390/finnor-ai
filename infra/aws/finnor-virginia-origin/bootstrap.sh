#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ "$(id -u)" == 0 && "$(uname -m)" == aarch64 ]]
source /etc/os-release
[[ "$ID" == amzn && "$VERSION_ID" == 2023 ]]
[[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "${2:-}" =~ ^[0-9a-f]{64}$ ]] || {
  echo "Usage: bash bootstrap.sh <approved-compose-version> <arm64-compose-sha256>" >&2
  exit 2
}
source_dir="$(dirname "$(realpath "$0")")"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

dnf install -y docker python3.12 tar gzip xz postgresql17
command -v aws >/dev/null || dnf install -y awscli-2
if ! rpm -q amazon-ssm-agent >/dev/null; then
  dnf install -y https://s3.us-east-1.amazonaws.com/amazon-ssm-us-east-1/latest/linux_arm64/amazon-ssm-agent.rpm
fi
ln -sfn /usr/bin/python3.12 /usr/local/bin/python3
/usr/local/bin/python3 -c 'from tarfile import data_filter'

node_dist=node-v22.22.3-linux-arm64
curl --fail --silent --show-error --location --output "$tmp/$node_dist.tar.xz" "https://nodejs.org/dist/v22.22.3/$node_dist.tar.xz"
curl --fail --silent --show-error --location --output "$tmp/SHASUMS256.txt" https://nodejs.org/dist/v22.22.3/SHASUMS256.txt
(cd "$tmp" && awk -v archive="$node_dist.tar.xz" '$2 == archive {print}' SHASUMS256.txt | sha256sum --check)
tar --no-same-owner -xJf "$tmp/$node_dist.tar.xz" -C "$tmp"
install -m 0755 "$tmp/$node_dist/bin/node" /usr/local/bin/node

curl --fail --silent --show-error --location --output "$tmp/docker-compose" "https://github.com/docker/compose/releases/download/$1/docker-compose-linux-aarch64"
printf '%s  %s\n' "$2" "$tmp/docker-compose" | sha256sum --check
install -D -m 0755 "$tmp/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose

install -d -m 0700 /etc/finnor-release /var/lib/finnor-release \
  /var/lib/finnor-release/frontend-slots /var/lib/finnor-release/caddy-admin
install -m 0600 "$source_dir/compose.yaml" "$source_dir/proxy.yaml" /etc/finnor-release/
install -m 0755 "$source_dir/control.py" /etc/finnor-release/
systemctl enable --now amazon-ssm-agent docker
node --version
docker compose version
aws --version
psql --version
