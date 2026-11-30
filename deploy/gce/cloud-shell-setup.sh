#!/usr/bin/env bash
# One-shot setup for the Orange NOTOUCH Syndicate on the Always-Free Compute Engine e2-micro VM.
#
# Run it in Google Cloud Shell (https://shell.cloud.google.com), logged in with your Google account:
#
#   curl -fsSL https://raw.githubusercontent.com/mkb08/Orange-1/refs/heads/<branch>/deploy/gce/cloud-shell-setup.sh \
#     | bash -s -- --domain auto --deriv-app-id 12345
#
# --domain auto = free hostname (<vm-ip>.sslip.io, no domain purchase; the VM IP is pinned so it stays stable).
#
# It creates (only what is missing): project -> billing link -> Compute API -> firewall (web open, SSH via
# IAP only) -> IAP permission for you -> $1 budget alert -> e2-micro VM (30 GB standard disk) -> clones the
# repo onto the VM -> bootstrap (Docker, swap, systemd) -> writes .env -> starts the stack.
#
# Options:
#   --domain NAME          your domain (A record must point at the VM IP), or 'auto' = free <ip>.sslip.io.
#                          Omit for plain-HTTP-on-IP test mode.
#   --deriv-app-id ID      your registered Deriv application ID (1089 = Deriv's public sandbox ID).
#   --project-id ID        reuse an existing project instead of creating one
#   --zone ZONE            default us-west1-b (must be in us-west1 / us-central1 / us-east1 to stay free)
#   --branch NAME          Git branch the VM tracks and auto-deploys from (default arena/8f295485-orange-1)
#   --gemini-keys LIST     comma-separated keys (same as the Vercel variable); likewise --groq-keys, --nvidia-keys
#   --dry-run              print what would be executed without changing anything
#
# Safe to re-run at any time: re-applies .env and restarts the stack.
set -euo pipefail

VM_NAME="orange-notouch-vm"
APP_DIR="/opt/orange-notouch"
REPO_URL="${ORANGE_REPO_URL:-https://github.com/mkb08/Orange-1.git}"
ZONE="us-west1-b"
BRANCH="arena/8f295485-orange-1"
PROJECT_ID=""
DOMAIN=""
DERIV_APP_ID="1089"
GEMINI_KEYS=""; GROQ_KEYS=""; NVIDIA_KEYS=""
DRY_RUN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)         DOMAIN="$2"; shift 2 ;;
    --deriv-app-id)   DERIV_APP_ID="$2"; shift 2 ;;
    --project-id)     PROJECT_ID="$2"; shift 2 ;;
    --zone)           ZONE="$2"; shift 2 ;;
    --branch)         BRANCH="$2"; shift 2 ;;
    --gemini-keys)    GEMINI_KEYS="$2"; shift 2 ;;
    --groq-keys)      GROQ_KEYS="$2"; shift 2 ;;
    --nvidia-keys)    NVIDIA_KEYS="$2"; shift 2 ;;
    --dry-run)        DRY_RUN=true; shift ;;
    -h|--help)        cat <<'USAGE'
Usage: cloud-shell-setup.sh [options]

  --domain NAME        your domain (A record -> VM IP), or 'auto' for a free <ip>.sslip.io hostname.
                       Omit for plain-HTTP-on-IP test mode.
  --deriv-app-id ID    your registered Deriv application ID (default 1089 = Deriv sandbox)
  --project-id ID      reuse an existing project instead of creating one
  --zone ZONE          default us-west1-b (us-west1 / us-central1 / us-east1 stay free)
  --branch NAME        Git branch the VM tracks and auto-deploys (default arena/8f295485-orange-1)
  --gemini-keys LIST   comma-separated keys; likewise --groq-keys / --nvidia-keys
  --dry-run            print what would run without changing anything

Creates (only what is missing): project, billing link, Compute API, firewall, IAP permission,
$1 budget alert, e2-micro VM, then clones the repo on the VM, bootstraps it, writes .env and starts it.
Safe to re-run. Details: deploy/gce-free-vm.md
USAGE
                      exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\n\033[1;33mWARNING: %s\033[0m\n' "$*" >&2; }
die()  { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# Mutations go through run(); queries may run directly (they change nothing).
run() {
  if $DRY_RUN; then printf '    [dry-run] %s\n' "$*"; else "$@"; fi
}
# Remote command on the VM (stdin is forwarded, so `vm "sudo tee file" < local` works).
vm() {
  if $DRY_RUN; then printf '    [dry-run] vm: %s\n' "$*"; return 0; fi
  gcloud compute ssh "$VM_NAME" --zone="$ZONE" --tunnel-through-iap --quiet --command="$*"
}

case "$ZONE" in us-west1-*|us-central1-*|us-east1-*) ;; *) warn "Zone $ZONE is outside the Always-Free regions (us-west1 / us-central1 / us-east1); the VM will be billed." ;; esac

# ---------------------------------------------------------------- 0. preflight
command -v gcloud >/dev/null 2>&1 || die "gcloud not found. Open https://shell.cloud.google.com and run this command there."
ACCOUNT="$(gcloud config get-value account 2>/dev/null || true)"
[[ -n "$ACCOUNT" ]] || die "gcloud is not signed in. Run 'gcloud auth login' first."
info "Signed in as $ACCOUNT"

# ---------------------------------------------------------------- 1. project
if [[ -z "$PROJECT_ID" ]]; then
  slug="$(printf '%s' "$ACCOUNT" | sed -E 's/@.*//; s/[^a-zA-Z0-9]+/-/g; s/^-+|-+$//g' | tr '[:upper:]' '[:lower:]' | cut -c1-12)"
  PROJECT_ID="orange-notouch-${slug:-app}-$((RANDOM % 9000 + 1000))"
fi
if gcloud projects describe "$PROJECT_ID" >/dev/null 2>&1; then
  log "Using existing project $PROJECT_ID"
else
  log "Creating project $PROJECT_ID"
  run gcloud projects create "$PROJECT_ID" --name="Orange NOTOUCH"
fi
run gcloud config set project "$PROJECT_ID"

# ---------------------------------------------------------------- 2. billing
BILLING_ID="$(gcloud billing accounts list --format='value(ACCOUNT_ID)' 2>/dev/null | head -1 || true)"
[[ -n "$BILLING_ID" ]] || die "No billing account exists yet. Create one at https://console.cloud.google.com/billing (Add billing account), then run this command again — nothing else needs to be done by hand."
if gcloud billing projects describe "$PROJECT_ID" 2>/dev/null | grep -q 'billingEnabled: true'; then
  info "Billing already enabled for $PROJECT_ID"
else
  log "Linking billing account $BILLING_ID to $PROJECT_ID"
  run gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING_ID"
fi

# ---------------------------------------------------------------- 3. API, firewall, IAM
log "Enabling Compute Engine API (first time takes ~1 min)"
run gcloud services enable compute.googleapis.com

log "Firewall: web (80/443) open, SSH only via IAP"
gcloud compute firewall-rules describe orange-notouch-web >/dev/null 2>&1 \
  || run gcloud compute firewall-rules create orange-notouch-web --network=default --allow=tcp:80,tcp:443,udp:443 --target-tags=orange-notouch --description="Orange NOTOUCH public web (HTTP/HTTPS)"
gcloud compute firewall-rules describe orange-notouch-ssh-iap >/dev/null 2>&1 \
  || run gcloud compute firewall-rules create orange-notouch-ssh-iap --network=default --allow=tcp:22 --source-ranges=35.235.240.0/20 --target-tags=orange-notouch --description="SSH only through IAP"
if gcloud compute firewall-rules describe default-allow-ssh >/dev/null 2>&1; then
  run gcloud compute firewall-rules delete default-allow-ssh -q
fi
run gcloud projects add-iam-policy-binding "$PROJECT_ID" -q --condition=None --member="user:$ACCOUNT" --role=roles/iap.tunnelResourceAccessor >/dev/null

# ---------------------------------------------------------------- 4. budget alert ($1)
BUDGET_NAME="orange-notouch: alert at 1 USD"
if gcloud billing budgets list --billing-account="$BILLING_ID" --format='value(displayName)' 2>/dev/null | grep -qx "$BUDGET_NAME"; then
  info "Budget alert already exists"
else
  log "Creating budget alert ($BUDGET_NAME)"
  PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
  run gcloud billing budgets create --billing-account="$BILLING_ID" --display-name="$BUDGET_NAME" --budget-amount=1.00USD --filter-projects="projects/$PROJECT_NUMBER" --threshold-rule=percent=100 --threshold-rule=percent=500
fi

# ---------------------------------------------------------------- 5. VM
if gcloud compute instances describe "$VM_NAME" --zone="$ZONE" >/dev/null 2>&1; then
  log "VM $VM_NAME already exists in $ZONE"
else
  log "Creating VM $VM_NAME (e2-micro, Debian 12, 30 GB standard disk) in $ZONE"
  run gcloud compute instances create "$VM_NAME" --zone="$ZONE" --machine-type=e2-micro \
    --image-family=debian-12 --image-project=debian-cloud \
    --boot-disk-size=30GB --boot-disk-type=pd-standard --tags=orange-notouch
fi
EXTERNAL_IP="$(gcloud compute instances describe "$VM_NAME" --zone="$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)')"
[[ -n "$EXTERNAL_IP" ]] || die "Could not read the VM's external IP."
info "External IP: $EXTERNAL_IP"

# ---------------------------------------------------------------- 6. public URL
FREE_HOSTNAME=false
if [[ "$DOMAIN" == "auto" ]]; then
  # sslip.io resolves <ip>.sslip.io to <ip>: a free, registration-free hostname Caddy can certify.
  DOMAIN="${EXTERNAL_IP}.sslip.io"
  FREE_HOSTNAME=true
fi
if [[ -n "$DOMAIN" ]]; then
  PUBLIC_URL="https://$DOMAIN"; SITE_ADDRESS="$DOMAIN"
else
  PUBLIC_URL="http://$EXTERNAL_IP"; SITE_ADDRESS="http://$EXTERNAL_IP"
  warn "No --domain given: serving plain HTTP on the IP (test mode). Deriv OAuth needs HTTPS — sign in by pasting a Deriv API token instead, and add a domain later (--domain auto gives a free sslip.io hostname)."
fi
if $FREE_HOSTNAME; then
  log "Free hostname: $DOMAIN (sslip.io resolves it to the VM IP; nothing to buy or configure)"
  info "Caveats: depends on the public sslip.io DNS service; Let's Encrypt limits are shared across all sslip.io"
  info "users (raised to ~100k/week + renewal exemptions). If Caddy logs 'rateLimited', re-run with --domain ${EXTERNAL_IP}.nip.io"
  # Pin the IP so the hostname never changes (same price as the ephemeral IP while attached to the VM).
  ADDRESS_NAME="orange-notouch-ip"; REGION="${ZONE%-*}"
  if gcloud compute addresses describe "$ADDRESS_NAME" --region="$REGION" >/dev/null 2>&1; then
    info "Static address $ADDRESS_NAME already reserved in $REGION"
  else
    log "Pinning $EXTERNAL_IP as static address '$ADDRESS_NAME' (keeps the free hostname stable)"
    run gcloud compute addresses create "$ADDRESS_NAME" --region="$REGION" --addresses="$EXTERNAL_IP"
  fi
fi
[[ "$DERIV_APP_ID" != "1089" ]] || warn "Using DERIV_APP_ID=1089 (Deriv's public sandbox ID). OAuth with your own redirect needs your registered application ID: pass --deriv-app-id."

# ---------------------------------------------------------------- 7. SSH readiness
if $DRY_RUN; then
  log "[dry-run] would wait for SSH readiness"
else
  log "Waiting for SSH access via IAP (first time generates a Cloud Shell key)"
  ssh_ok=false
  for _ in $(seq 1 12); do
    if gcloud compute ssh "$VM_NAME" --zone="$ZONE" --tunnel-through-iap --quiet --command="true" >/dev/null 2>&1; then ssh_ok=true; break; fi
    sleep 10
  done
  $ssh_ok || die "SSH is not ready yet. Wait a minute and run this same command again."
  info "SSH OK"
fi

# ---------------------------------------------------------------- 8. code + bootstrap on the VM
log "Installing the application on the VM (clone, Docker, swap, systemd) — 5-10 min"
if ! vm "test -d $APP_DIR/.git"; then
  vm "sudo git clone -q -b $BRANCH $REPO_URL $APP_DIR"
fi
vm "sudo bash $APP_DIR/deploy/gce/bootstrap.sh"

# ---------------------------------------------------------------- 9. .env (generated locally, uploaded via stdin so secrets never appear on a command line)
log "Writing configuration ($APP_DIR/deploy/gce/.env)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
git clone -q --depth 1 -b "$BRANCH" "$REPO_URL" "$tmp/src"
ENV_FILE="$tmp/env"
cp "$tmp/src/deploy/gce/.env.example" "$ENV_FILE"
SECRET="$(openssl rand -hex 32)"
sed -i \
  -e "s|^SESSION_SECRET=.*|SESSION_SECRET=\"$SECRET\"|" \
  -e "s|^GIT_BRANCH=.*|GIT_BRANCH=$BRANCH|" \
  -e "s|^SITE_ADDRESS=.*|SITE_ADDRESS=$SITE_ADDRESS|" \
  -e "s|^DERIV_APP_ID=.*|DERIV_APP_ID=$DERIV_APP_ID|" \
  -e "s|^APP_URL=.*|APP_URL=$PUBLIC_URL|" \
  -e "s|^DERIV_REDIRECT_URI=.*|DERIV_REDIRECT_URI=$PUBLIC_URL/auth/callback|" \
  "$ENV_FILE"
[[ -z "$GEMINI_KEYS" ]]   || sed -i "s|^GEMINI_API_KEYS=.*|GEMINI_API_KEYS=$GEMINI_KEYS|" "$ENV_FILE"
[[ -z "$GROQ_KEYS" ]]     || sed -i "s|^GROQ_API_KEYS=.*|GROQ_API_KEYS=$GROQ_KEYS|" "$ENV_FILE"
[[ -z "$NVIDIA_KEYS" ]]   || sed -i "s|^NVIDIA_NIM_API_KEYS=.*|NVIDIA_NIM_API_KEYS=$NVIDIA_KEYS|" "$ENV_FILE"
if $DRY_RUN; then
  grep -vE '^#|^$' "$ENV_FILE" | sed -E 's/^(SESSION_SECRET|[A-Z_]*KEYS)=(.{4}).*/\1=\2…(hidden)/' | sed 's/^/    [dry-run] .env: /'
else
  vm "sudo tee $APP_DIR/deploy/gce/.env >/dev/null" < "$ENV_FILE"
  vm "grep -E '^(GIT_BRANCH|SITE_ADDRESS|DERIV_APP_ID|APP_URL|DERIV_REDIRECT_URI|COMPOSE_FILE)=' $APP_DIR/deploy/gce/.env"
fi

# ---------------------------------------------------------------- 10. start (systemd keeps building even if this window closes)
log "Starting the stack under systemd (first run builds the Docker image: 5-15 min on e2-micro)"
vm "sudo systemctl enable orange-notouch.service orange-notouch-update.timer >/dev/null"
vm "sudo systemctl restart orange-notouch.service"

# ---------------------------------------------------------------- 11. summary
if $FREE_HOSTNAME; then
  DNS_LINE="nothing to do — $DOMAIN resolves to the VM automatically (sslip.io)"
elif [[ -n "$DOMAIN" ]]; then
  DNS_LINE="add an A record  $DOMAIN -> $EXTERNAL_IP  (if not done yet)"
else
  DNS_LINE="none (plain HTTP on the IP; run again with --domain auto or --domain yourdomain.com for HTTPS)"
fi
cat <<EOF

$(printf '\033[1;32m')Done. The application is being built/started on the VM.$(printf '\033[0m')

  Site        $PUBLIC_URL
  VM IP       $EXTERNAL_IP
  Project     $PROJECT_ID       Zone $ZONE       Branch $BRANCH

Next:
  1. DNS: $DNS_LINE
  2. Deriv: add  $PUBLIC_URL/auth/callback  to your application's Redirect URLs at https://api.deriv.com
  3. Follow the first build (until you see 'Build finished' / 'Ensuring containers are up'):
       gcloud compute ssh $VM_NAME --zone=$ZONE --tunnel-through-iap --quiet --command="sudo journalctl -u orange-notouch -n 30 --no-pager"
  4. Health check, then open the site and 'Sign in with Deriv':
       curl -s $PUBLIC_URL/api/health

Re-run this same command any time to re-apply configuration. Deploys afterwards = git push to $BRANCH.
EOF
