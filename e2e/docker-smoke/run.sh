#!/bin/bash
# Wrapper: build the Docker image (if missing) and run the smoke against
# the local fixture corpus. Default smokes the latest published version;
# pin a specific version with `HW_VERSION=0.7.5 ./e2e/docker-smoke/run.sh`
# for backwards-compat checks against an older artifact. `HW_LOCAL=1` packs the working tree and
# smokes that instead: run it BEFORE publishing (needs `pnpm build` first).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
IMAGE="hookwarden-e2e:$(git -C "$REPO" rev-parse --short HEAD)"

# The tag is the commit, so uncommitted test.sh edits need a rebuild (cached layers keep it fast).
if [[ "${HW_LOCAL:-}" == "1" ]] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -t "$IMAGE" "$HERE"
fi

EXTRA=()
if [[ "${HW_LOCAL:-}" == "1" ]]; then
  TARBALLS=$(mktemp -d "$REPO/e2e/docker-smoke/.tarballs.XXXXXX")
  trap 'rm -rf "$TARBALLS"' EXIT
  (cd "$REPO" && pnpm -r --filter 'hookwarden...' exec pnpm pack --pack-destination "$TARBALLS" >/dev/null)
  EXTRA=(-v "$TARBALLS:/tarballs:ro")
fi

docker run --rm ${EXTRA[@]+"${EXTRA[@]}"} \
  -e "HW_VERSION=${HW_VERSION:-latest}" \
  -v "$REPO/e2e/fixtures/phase-3:/fixtures:ro" \
  -v "$REPO/e2e/fixtures/perf/generated:/perf:ro" \
  "$IMAGE"
