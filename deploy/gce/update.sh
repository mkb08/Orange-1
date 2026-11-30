#!/usr/bin/env bash
# Builds/updates the Orange NOTOUCH stack from GitHub and makes sure it is running.
#
#   update.sh            fetch GIT_BRANCH; if there is a new commit -> rebuild image -> restart
#   update.sh --force    rebuild + restart even without a new commit (also after editing .env)
#
# Called by systemd: orange-notouch.service (boot) and orange-notouch-update.timer (every 5 min).
# Safe to run by hand:  sudo ./update.sh [--force]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
cd "$HERE"

[[ -f .env ]] || { echo "Missing $HERE/.env — copy .env.example and fill it in (or run bootstrap.sh)."; exit 1; }

# Load configuration (GIT_BRANCH). Values are plain KEY=value lines; quotes are honoured by bash.
set -a
# shellcheck disable=SC1091
source .env
set +a
BRANCH="${GIT_BRANCH:-main}"

FORCE=0
for arg in "$@"; do
  [[ "$arg" == "--force" ]] && FORCE=1
done

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

# Never run two updates at once (a build on e2-micro can take longer than the timer interval).
exec 9>"/tmp/orange-notouch-update.lock"
if ! flock -n 9; then
  log "Another update is already running; skipping."
  exit 0
fi

OLD_COMMIT="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo none)"
NEW_COMMIT="$OLD_COMMIT"

if git -C "$REPO" fetch -q origin "$BRANCH" 2>/dev/null; then
  NEW_COMMIT="$(git -C "$REPO" rev-parse "origin/${BRANCH}")"
else
  log "Could not reach GitHub (offline?); keeping the current build."
fi

if [[ "$NEW_COMMIT" != "$OLD_COMMIT" ]]; then
  log "New commit on ${BRANCH}: ${OLD_COMMIT:0:7} -> ${NEW_COMMIT:0:7}"
  git -C "$REPO" reset -q --hard "$NEW_COMMIT"
  # Remove stray untracked files; gitignored runtime state (.env, data/, caddy_*) is preserved.
  git -C "$REPO" clean -fdq
  FORCE=1
fi

if [[ "$FORCE" -eq 1 ]]; then
  log "Building image (npm install + vite build; several minutes on e2-micro)…"
  if docker compose build --pull; then
    log "Build finished."
    docker image prune -f >/dev/null 2>&1 || true
  else
    log "BUILD FAILED — the previously built image keeps running. Fix the cause and re-run."
    exit 1
  fi
fi

mkdir -p data caddy_data caddy_config
# The container runs as uid 1000 and must be able to write the SQLite ledger here.
if ! chown -R 1000:1000 data 2>/dev/null; then
  log "WARNING: could not chown ./data to uid 1000 (not root?). If the app logs 'falling back to in-memory storage', run: sudo chown -R 1000:1000 $HERE/data"
fi

log "Ensuring containers are up (COMPOSE_FILE=${COMPOSE_FILE:-docker-compose.yml})…"
docker compose up -d --remove-orphans
docker compose ps
