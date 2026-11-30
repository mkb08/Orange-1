#!/usr/bin/env bash
# One-time setup for the Orange NOTOUCH Syndicate on a fresh Debian Compute Engine VM (e2-micro).
# Run as root from the repository checkout, e.g.:
#   git clone https://github.com/mkb08/Orange-1.git /opt/orange-notouch
#   sudo bash /opt/orange-notouch/deploy/gce/bootstrap.sh
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "bootstrap.sh must run as root (use sudo)."; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
UNITS=(orange-notouch.service orange-notouch-update.service orange-notouch-update.timer)

log() { echo "[bootstrap] $*"; }

# 1. Base packages -----------------------------------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates openssl >/dev/null

# 2. Docker Engine + compose plugin (official script; supports Debian) -------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  log "Installing Docker…"
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
  sh /tmp/get-docker.sh >/dev/null
fi
docker compose version >/dev/null || { echo "docker compose plugin is missing"; exit 1; }
systemctl enable --now docker >/dev/null
log "Docker $(docker version --format '{{.Server.Version}}') ready"

# 3. Swap (e2-micro has 1 GB RAM; image builds need headroom) ------------------------------------------------------
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  log "Adding 2 GB swap…"
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 4. .env with a fresh SESSION_SECRET -------------------------------------------------------------------------------
cd "$HERE"
if [[ ! -f .env ]]; then
  cp .env.example .env
  secret="$(openssl rand -hex 32)"
  sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=\"${secret}\"|" .env
  log "Created $HERE/.env with a random SESSION_SECRET."
fi

# 5. Directories the containers write to (app runs as uid 1000 inside the image) ----------------------------------
mkdir -p data caddy_data caddy_config
chown -R 1000:1000 data

# 6. systemd units (path of this checkout is baked into them) -------------------------------------------------------
for unit in "${UNITS[@]}"; do
  sed "s|@APP_DIR@|${HERE}|g" "systemd/${unit}" > "/etc/systemd/system/${unit}"
done
systemctl daemon-reload
log "Installed systemd units: ${UNITS[*]}"

cat <<EOF

Bootstrap complete. Next steps:

  1. Edit the configuration:
       sudo nano ${HERE}/.env
     Set SITE_ADDRESS, APP_URL and DERIV_REDIRECT_URI to your domain (see deploy/gce-free-vm.md),
     and DERIV_APP_ID to your registered Deriv application ID.

  2. Build the image and start the stack (takes several minutes on e2-micro):
       sudo ${HERE}/update.sh --force

  3. Enable start-on-boot and the 5-minute auto-update timer:
       sudo systemctl enable --now orange-notouch.service orange-notouch-update.timer

  4. Register https://<your-domain>/auth/callback in your Deriv application, then open the site.

Logs:   sudo journalctl -u orange-notouch-update -f      (deployments)
        sudo docker logs -f orange-notouch-app           (application)
        sudo docker logs -f orange-notouch-caddy         (HTTPS proxy)
EOF
