#!/usr/bin/env bash
#
# scripts/deploy-host.sh — Put one published artifact into service on a deploy host.
#
# .github/workflows/deploy.yml streams this file over SSH, for staging and for production:
#   ssh host DEPLOY_DIR=… IMAGE_TAG=sha-<commit> REGISTRY_OWNER=… 'bash -s' < scripts/deploy-host.sh
#
# The host already runs the whole stack (scripts/vps-bootstrap.sh): this replaces the api, web and
# worker, and never touches the databases, storage or Caddy.
#
# The worker goes first. A new worker still understands the jobs and rows of the previous api, but a
# new api can write what the previous worker misreads: it may publish a post twice or fail to find
# its file. scripts/rollback.sh keeps the worker for the same reason (docs/ROLLBACK.md).
set -euo pipefail

# The api, web and worker images are about 2 GB each, and the host's databases share the disk.
MIN_FREE_GB="${MIN_FREE_GB:-10}"
# Long enough for a worker that cannot start to exit and be restarted by Docker.
WORKER_SETTLE_SECONDS="${WORKER_SETTLE_SECONDS:-15}"

die() {
  echo "::error::$*" >&2
  exit 1
}

# Input comes from /dev/null: `compose run` would otherwise read the rest of this streamed script.
compose() {
  docker compose -f docker-compose.prod.yml -f docker-compose.deploy.yml "$@" </dev/null
}

require_free_disk() {
  local free_gb
  free_gb="$(df -BG --output=avail "$(docker info -f '{{.DockerRootDir}}')" | tail -n 1 | tr -dc '0-9')"
  [ "$free_gb" -ge "$MIN_FREE_GB" ] ||
    die "Only ${free_gb} GB free, ${MIN_FREE_GB} GB needed to pull the images. Nothing was changed."
}

require_steady_worker() {
  local state
  sleep "$WORKER_SETTLE_SECONDS"
  state="$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$(compose ps -aq worker)")"
  [ "$state" = "running 0" ] ||
    die "The new worker does not stay up (${state}). The api and web were not changed. Put the worker back with ROLLBACK_SERVICES=worker, see docs/ROLLBACK.md."
}

main() {
  cd "${DEPLOY_DIR:?}"
  export IMAGE_TAG="${IMAGE_TAG:?}" REGISTRY_OWNER="${REGISTRY_OWNER:?}"

  require_free_disk
  echo "Pulling artifact ${IMAGE_TAG}…"
  compose pull migrate api web worker
  echo "Applying migrations (prisma migrate deploy) BEFORE serving — Req 7.1…"
  compose run --rm migrate
  echo "Replacing the worker…"
  # Recreated even when unchanged: an old container keeps its restart count.
  compose up -d --no-build --no-deps --force-recreate worker
  require_steady_worker
  echo "Replacing the api and web…"
  compose up -d --no-build --no-deps --wait api web
}

main
