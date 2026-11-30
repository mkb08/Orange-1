# Running the NOTOUCH Syndicate on the free Google Cloud VM (Compute Engine e2-micro)

This is the **$0 hosting** option: Google's *Always Free* tier gives you one **e2-micro** VM, every
month, forever, plus **30 GB** of standard disk. It is a real always-on Linux machine, so the Deriv
WebSocket session and the War Room loop stay alive (unlike Vercel, which freezes idle functions), it
supports WebSockets, and the SQLite ledger persists on the VM disk.

The deploy kit in this folder (`deploy/gce/`) turns the VM into a self-updating host: it tracks a Git
branch, rebuilds the Docker image on the VM when a new commit lands, and restarts the stack.

---

## 0. Read this first: what is free and what is not

| Item | Free tier | Notes |
|---|---|---|
| VM: 1 × **e2-micro**, always on | **$0** | Only in `us-west1` (Oregon), `us-central1` (Iowa) or `us-east1` (South Carolina). Counted by time — never run two. 2 shared vCPUs (burst), **1 GB RAM**. |
| Boot disk: **30 GB standard** persistent disk | **$0** | Must be `pd-standard` (not balanced/SSD) and ≤ 30 GB; 31 GB bills the *whole* disk. |
| Egress: 1 GB / month from North America to anywhere (incl. Kenya) | **$0** | This app uses far less; beyond that ≈ $0.12/GB (cents). |
| **Public IPv4 address** | **≈ $3.65 / month** | Since 2024 Google charges $0.005/h for an external IPv4 in use; the free tier includes only 1 hour/month. **This is the only recurring cost.** |
| Domain name for HTTPS + Deriv OAuth | **$0** with the free `sslip.io` hostname (`--domain auto`), or ≈ $1–10 / **year** for your own | sslip.io maps `<vm-ip>.sslip.io` to the VM; Caddy still gets a real Let's Encrypt certificate. Your own domain is the more "proper" long‑term choice. |
| Billing account + card | required | Nothing is charged unless you exceed the above. Set the **budget alert** in step 2.3. |

Two ways to run it:

* **Option A (simplest, recommended):** VM with a public IPv4 + your domain → Caddy gives automatic
  HTTPS. **Cost: ≈ $3.65/month** (the IP) + domain. Everything else $0.
* **Option B ($0 infrastructure):** VM **without** an external IP (`--no-address`) + a free **Cloudflare
  Tunnel** (outbound-only) publishing the app on your domain. No IPv4 charge. SSH only through the
  browser's IAP button. Slightly more setup (section 9).

> **No domain at all?** Use the free hostname: `--domain auto` → `https://<vm-ip>.sslip.io` (section 5.4).
> It needs no purchase, no DNS work and supports Deriv OAuth over real HTTPS. The plain‑HTTP‑on‑IP
> stopgap (also in 5.4) remains for quick tests and uses the **"Paste Deriv Personal Access Token"** sign‑in.

---

## Quick start — one command in Cloud Shell

Open **https://shell.cloud.google.com** (signed in with your Google account), make sure a billing
account exists (**console.cloud.google.com/billing** → Add billing account — the only manual Google
step), then paste:

```bash
curl -fsSL https://raw.githubusercontent.com/mkb08/Orange-1/refs/heads/arena/8f295485-orange-1/deploy/gce/cloud-shell-setup.sh \
  | bash -s -- --domain auto --deriv-app-id YOUR_DERIV_APP_ID
```

(`--domain auto` = free `https://<vm-ip>.sslip.io` hostname; use `--domain trading.example.com` instead if
you own a domain.)

`deploy/gce/cloud-shell-setup.sh` then does sections 1–6 below by itself: creates the project (if no
`--project-id`), links billing, enables the API, creates the firewall rules, grants you IAP SSH, adds
the $1 budget alert, creates the VM, clones the repo onto it, runs `bootstrap.sh`, writes `.env` and
starts the stack under systemd. It is idempotent — re-run it to re‑apply configuration. Omit `--domain`
to try the system over plain HTTP on the VM IP (Deriv API‑token sign‑in) before you have a domain.

You still do by hand: the **DNS A record** (step 2.4), the **Deriv redirect URL** (step 4.3) and the
**sign‑in** (step 4.4). Run `bash cloud-shell-setup.sh --help` for all options.

---

## 1. Prerequisites

* A Google account with **billing enabled** (a card is required even for $0 usage).
* A **domain name** and access to its DNS (A record). For Option B the domain must be on Cloudflare (free plan).
* The [gcloud CLI](https://cloud.google.com/sdk/docs/install) — or do steps 2–3 in the **Cloud Shell**
  button of the Cloud Console (gcloud preinstalled).
* A Deriv account and a **registered Deriv application** (you already have one — the `DERIV_APP_ID` used on Vercel).

```bash
export PROJECT_ID="your-gcp-project-id"
gcloud init                       # sign in, create or select the project
gcloud config set project $PROJECT_ID
gcloud services enable compute.googleapis.com
```

---

## 2. Create the VM (Option A — with public IP)

### 2.1 Instance

```bash
gcloud compute instances create orange-notouch-vm \
  --zone=us-west1-b \
  --machine-type=e2-micro \
  --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-standard \
  --tags=orange-notouch
```

(Option B: add `--no-address` to the same command.)

Write down the external IP:

```bash
gcloud compute instances describe orange-notouch-vm --zone=us-west1-b \
  --format='value(networkInterfaces[0].accessConfigs[0].natIP)'
```

### 2.2 Firewall: web open, SSH only via Google's IAP

```bash
gcloud compute firewall-rules create orange-notouch-web --network=default \
  --allow=tcp:80,tcp:443,udp:443 --target-tags=orange-notouch \
  --description="Orange NOTOUCH public web (HTTP/HTTPS)"

gcloud compute firewall-rules create orange-notouch-ssh-iap --network=default \
  --allow=tcp:22 --source-ranges=35.235.240.0/20 --target-tags=orange-notouch \
  --description="SSH only through IAP (browser SSH button)"

# Optional hardening: the default network ships a world-open SSH rule
gcloud compute firewall-rules delete default-allow-ssh -q
```

The Console **SSH** button tunnels through IAP automatically, so no keys to manage.

### 2.3 Budget alert (turns any accident into an email)

```bash
BILLING_ID=$(gcloud billing accounts list --format='value(ACCOUNT_ID)' | head -1)
PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
gcloud billing budgets create --billing-account=$BILLING_ID \
  --display-name="orange-notouch: alert at 1 USD" --budget-amount=1.00USD \
  --filter-projects=projects/$PROJECT_NUMBER \
  --threshold-rule=percent=100 --threshold-rule=percent=500
```

### 2.4 DNS

In your domain's DNS, create an **A record**: `trading.example.com → <external IP>` (TTL 300).
Check it resolves before step 4 (`dig +short trading.example.com`), otherwise Caddy cannot issue a certificate.

---

## 3. Bootstrap the VM (once)

Cloud Console → **Compute Engine → VM instances → orange-notouch-vm → SSH**. In that browser terminal:

```bash
sudo -i
git clone https://github.com/mkb08/Orange-1.git /opt/orange-notouch
bash /opt/orange-notouch/deploy/gce/bootstrap.sh
```

`bootstrap.sh` installs Docker (official script), adds 2 GB swap (the 1 GB VM needs headroom for image
builds), creates `deploy/gce/.env` with a random `SESSION_SECRET`, prepares the data directories and
installs the systemd units. It prints the next steps, which are:

---

## 4. Configure, build, start

### 4.1 Edit the configuration

```bash
nano /opt/orange-notouch/deploy/gce/.env
```

| Variable | Set to |
|---|---|
| `GIT_BRANCH` | the branch the VM should track (e.g. `main`). Every commit you push to it is deployed automatically within ~5 minutes. |
| `SITE_ADDRESS` | `trading.example.com` (your domain) |
| `APP_URL` | `https://trading.example.com` |
| `DERIV_REDIRECT_URI` | `https://trading.example.com/auth/callback` |
| `DERIV_APP_ID` | your registered Deriv application ID (same as the Vercel variable) |
| `SESSION_SECRET` | already generated — **do not change later** (it would sign everyone out) |
| `GEMINI_API_KEYS` etc. | optional, same values as on Vercel |

Leave `COMPOSE_FILE` as shipped for Option A (`…caddy.yml`). For Option B see section 9.

### 4.2 Build and start (first build ≈ 5–15 minutes on e2-micro)

```bash
/opt/orange-notouch/deploy/gce/update.sh --force
systemctl enable --now orange-notouch.service orange-notouch-update.timer
```

Watch progress in a second SSH window: `journalctl -u orange-notouch-update -f` (or `docker logs -f orange-notouch-app` once it is up).

### 4.3 Deriv redirect

**https://api.deriv.com → your application → Redirect URLs** → add `https://trading.example.com/auth/callback`.

### 4.4 Verify

```bash
curl -s https://trading.example.com/api/health
# {"ok":true,...,"redirectUri":"https://trading.example.com/auth/callback",...,"vercel":false}
```

Open the site, **Sign in with Deriv**. The status should read `server_ws` — a genuine server-side
WebSocket, which Vercel could never offer. Start the War Room and confirm it keeps running with the tab
in the background.

---

## 5. How deploys work from now on

* `orange-notouch-update.timer` runs `update.sh` every 5 minutes: it `git fetch`es `GIT_BRANCH`; if the
  commit changed it checks it out, rebuilds the image and recreates the containers (the server drains
  in-flight requests for up to 9 s first). Nothing to click.
* After a deploy your session memory resets — press **Sync Deriv** once (no re‑login).
* Edit `.env` → run `update.sh --force` to apply (containers are recreated with the new environment).
* A failed build keeps the previous image running; the error is in `journalctl -u orange-notouch-update`.
* The checkout is a deploy copy: on each update it is hard‑reset to the branch and stray untracked files
  are removed. Keep all configuration in `.env` (ignored by Git, so it is never touched).
* CI on GitHub (`.github/workflows/cloud-run-deploy.yml`) still runs typecheck/tests on every push, so a
  broken commit is caught before (or while) the VM tries it.

### 5.4 No domain? Use the free `sslip.io` hostname

`sslip.io` is a public wildcard‑DNS service: any name like `34.123.45.67.sslip.io` resolves to
`34.123.45.67`. That gives the VM a real hostname for which Caddy obtains a normal Let's Encrypt
certificate, so **Deriv OAuth works over HTTPS with nothing to buy or configure**. The setup script's
`--domain auto` mode does this and also **pins the VM's IP as a static address** (`orange-notouch-ip`,
same price as the ephemeral IP while attached) so the hostname never changes.

```
--domain auto            ->  SITE_ADDRESS=34.123.45.67.sslip.io, https, Deriv redirect  https://34.123.45.67.sslip.io/auth/callback
```

Trade‑offs: you depend on a third‑party DNS service (running since 2017), and Let's Encrypt's rate limit
is shared by *all* `sslip.io` users (raised to ~100k certificates/week after a 2026 exhaustion, and
renewals are exempt — in practice issuance works). If the Caddy log ever shows `rateLimited`, re‑run the
script with `--domain <vm-ip>.nip.io` (the equivalent alternative) or buy a domain. If you delete the VM,
also delete the static address (`gcloud compute addresses delete orange-notouch-ip --region=<region>`) —
an *unused* static IP costs $0.01/h.

**Plain‑HTTP stopgap (quick test only):** omit `--domain` entirely → `http://<external-ip>`, and sign
in by pasting a Deriv **API token** (the "Paste Deriv Personal Access Token" field + its App ID). The
token travels unencrypted, so switch to one of the HTTPS options above for real trading.

---

## 6. Operating the service

```bash
cd /opt/orange-notouch/deploy/gce
journalctl -u orange-notouch-update -f          # deployment log
docker logs -f orange-notouch-app               # application log (War Room, Deriv connection)
docker logs -f orange-notouch-caddy             # HTTPS proxy log
docker compose ps                               # container status
./update.sh --force                             # rebuild + restart now
docker restart orange-notouch-app               # restart just the app
systemctl status orange-notouch orange-notouch-update.timer
tar czf ~/orange-notouch-ledger-$(date +%F).tgz data   # back up the SQLite ledger
```

* The ledger lives in `/opt/orange-notouch/deploy/gce/data/` (bind mount → `/app/data` in the container).
* If you **stop** the VM (`sudo shutdown -h now` or Console Stop), its ephemeral external IP is released
  and a new one is assigned on start → update the DNS A record (or promote the IP to static, same price).
* Resource watch: `free -h`, `df -h /`, `docker stats --no-stream`.

---

## 7. Staying inside the free tier — checklist

- [ ] Exactly **one** e2-micro, in `us-west1` / `us-central1` / `us-east1` (free hours are pooled by time).
- [ ] Boot disk `pd-standard`, 30 GB. No extra disks, no **snapshot schedules** (snapshots ≈ $0.05/GB‑month).
- [ ] External IPv4 is the one recurring charge (Option A ≈ $3.65/mo). Option B removes it.
- [ ] Budget alert at $1 (step 2.3). Review **Billing → Reports** after the first week.
- [ ] e2-micro limits: 1 GB RAM (the stack uses ~300–400 MB), burst CPU. Builds are slow but fine. If the
      War Room ever feels sluggish, the next size (`e2-small`, ≈ $13/mo) is a one‑command change — but
      it is no longer free.

---

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| `curl https://<domain>/api/health` fails, `docker logs orange-notouch-caddy` shows ACME errors | DNS A record not pointing at the VM yet, or ports 80/443 blocked. Caddy retries automatically; check `dig +short <domain>`. |
| Build takes very long / "Killed" in the build log | Out of memory — confirm swap: `swapon --show` (bootstrap adds 2 GB). Re-run `update.sh --force`. |
| Site up but "Live Deriv execution mode requires an authorized Deriv session" after a deploy | Expected once per deploy — press **Sync Deriv**. |
| Deriv OAuth redirect error | `DERIV_REDIRECT_URI` must match the registered URL exactly (`/api/health` prints what the app uses). |
| Log line "falling back to in‑memory storage" | `deploy/gce/data` not writable: `chown -R 1000:1000 /opt/orange-notouch/deploy/gce/data` and `docker restart orange-notouch-app`. |
| VM unreachable / IP changed after a stop | Ephemeral IP changed — update DNS. |
| Accidental charge in Billing | Check for a second VM, a non‑standard disk, snapshots, or a stopped-but-reserved static IP ($0.01/h when unused). |

---

## 9. Option B — $0 infrastructure with Cloudflare Tunnel (no external IP)

Use when you refuse the $3.65 IP charge and your domain can live on Cloudflare (free plan).

1. Create the VM with `--no-address` (step 2.1) and the same firewall rules (the web rule is harmless;
   traffic arrives through the tunnel, nothing inbound is needed).
2. Cloudflare dashboard → add your domain (free plan) → finish the nameserver change at your registrar.
3. **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared** → name it → copy the
   **tunnel token** (`eyJ…`).
4. In the tunnel's **Public Hostname** tab: hostname `trading.example.com`, type `HTTP`, URL `app:8080`.
5. On the VM `.env`:
   ```
   COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel.yml
   CLOUDFLARE_TUNNEL_TOKEN=<token>
   SITE_ADDRESS=trading.example.com      # informational in this mode
   APP_URL=https://trading.example.com
   DERIV_REDIRECT_URI=https://trading.example.com/auth/callback
   ```
   then `update.sh --force`. HTTPS, WebSockets and the `X-Forwarded-Proto` the app expects are all
   provided by Cloudflare's edge.
6. SSH remains available through the Console **SSH** button (IAP).

---

## 10. Retiring the Vercel deployment

1. Remove the Vercel URL from your Deriv application's redirect list (keep the new one).
2. Delete or pause the Vercel project `orange-notouch-syndicate` so pushes stop building there.
3. `vercel.json` / `api/index.ts` can stay in the repo (harmless) or be removed later.

---

## Files in this folder

| File | Role |
|---|---|
| `cloud-shell-setup.sh` | **One command for Cloud Shell**: project → billing → firewall → budget → VM → clone → bootstrap → `.env` → start. Idempotent. |
| `docker-compose.yml` | The app container (built from the repo `Dockerfile`), ledger bind mount, log rotation. |
| `docker-compose.caddy.yml` / `Caddyfile` | Option A: automatic HTTPS + WebSocket proxy on ports 80/443. |
| `docker-compose.tunnel.yml` | Option B: cloudflared outbound tunnel. |
| `.env.example` | All configuration knobs; copied to `.env` by `bootstrap.sh`. |
| `bootstrap.sh` | One-time VM setup (Docker, swap, `.env`, systemd units). |
| `update.sh` | Fetch → rebuild → restart; run manually or by systemd. |
| `systemd/*.service`, `*.timer` | Start on boot + 5‑minute update timer. |
