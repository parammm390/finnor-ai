#!/usr/bin/env bash
set -euo pipefail

: "${FINNOR_COMMIT_SHA:?Missing runtime revision}"
: "${FINNOR_BUILD_ID:?Missing runtime build ID}"
: "${GHCR_TOKEN:?Missing GitHub registry token}"
: "${RUNNER_TEMP:?Missing runner directory}"
: "${GITHUB_OUTPUT:?Missing step output file}"

platform="${1:-amd64}"
case "$platform" in
  amd64) tag_suffix="" ;;
  arm64) tag_suffix="-arm64" ;;
  *) printf 'Unsupported runtime platform %s\n' "$platform" >&2; exit 1 ;;
esac

repository="$(jq -er .canonicalGit.repository infra/deployment/production.contract.json)"
[[ "$GITHUB_REPOSITORY" == "$repository" && "$GITHUB_REF" == refs/heads/main ]] || exit 1
[[ "$GITHUB_EVENT_NAME" == push || "$GITHUB_EVENT_NAME" == workflow_dispatch ]] || exit 1
[[ "$GITHUB_REPOSITORY_ID" == "$(jq -er .canonicalGit.repositoryId infra/deployment/production.contract.json)" ]] || exit 1
[[ "$GITHUB_REPOSITORY_OWNER_ID" == "$(jq -er .canonicalGit.repositoryOwnerId infra/deployment/production.contract.json)" ]] || exit 1
[[ "$FINNOR_COMMIT_SHA" =~ ^[0-9a-f]{40}$ && "$GITHUB_SHA" == "$FINNOR_COMMIT_SHA" ]] || exit 1
[[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]] || exit 1
node scripts/release/verify-release.mjs

smoke="$RUNNER_TEMP/finnor-worker-image-smoke"
jq -e --arg sha "$FINNOR_COMMIT_SHA" --arg build "$FINNOR_BUILD_ID" '
  .schema == "finnor.worker-image-smoke.v1" and .status == "PASS" and
  .commitSha == $sha and .buildId == $build and
  (.successfulClasses | sort) == ["BACKGROUND", "HEAVY", "INTERACTIVE", "REALTIME"]
' "$smoke/receipt.json" >/dev/null

image="finnor-worker:$FINNOR_COMMIT_SHA"
image_id="$(cat "$smoke/image-id.txt")"
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
[[ "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image")" == "$image_id linux/$platform" ]] || exit 1

registry_image="ghcr.io/$repository/runtime"
tag="$registry_image:$FINNOR_COMMIT_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT$tag_suffix"
export DOCKER_CONFIG
DOCKER_CONFIG="$(mktemp -d "$RUNNER_TEMP/finnor-registry.XXXXXXXX")"
trap 'rm -rf -- "$DOCKER_CONFIG"' EXIT
printf '%s' "$GHCR_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
unset GHCR_TOKEN
docker tag "$image" "$tag"
docker push "$tag"

digest="$(docker buildx imagetools inspect --format '{{.Manifest.Digest}}' "$tag")"
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
image_ref="$registry_image@$digest"
published_config="$(docker buildx imagetools inspect --raw "$image_ref" | jq -er .config.digest)"
[[ "$published_config" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
# Docker's containerd store can report the manifest digest as the local ID.
if [[ "$image_id" != "$digest" && "$image_id" != "$published_config" ]]; then
  printf 'Published runtime %s does not identify the smoke-tested image %s\n' "$image_ref" "$image_id" >&2
  exit 1
fi
printf 'image_ref=%s\nimage_id=%s\n' "$image_ref" "$image_id" >> "$GITHUB_OUTPUT"
printf 'Verified runtime image for `%s`: `%s`\n' "$FINNOR_COMMIT_SHA" "$image_ref" >> "$GITHUB_STEP_SUMMARY"
