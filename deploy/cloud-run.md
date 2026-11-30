# Running the NOTOUCH Syndicate on Google Cloud Run

> **Looking for the free option?** An always‑on Cloud Run instance costs ≈ $70/month. The **free**
> Google Cloud path is the Compute Engine **e2‑micro** Always‑Free VM — see
> [`deploy/gce-free-vm.md`](./gce-free-vm.md). Use this guide only if you prefer Cloud Run and accept
> the cost.

This guide moves the system off Vercel onto **Cloud Run as a single always‑on container**, so the Deriv
WebSocket session and the War Room loop stay alive instead of being frozen whenever the serverless
instance idles (the cause of the repeated "logged out / system stopped" behaviour).

Everything here is copy‑pasteable. Replace the values in the **0. Variables** block once; later sections
refer to them.

> **What changes for you day‑to‑day:** nothing in the UI. You open the Cloud Run URL instead of the
> Vercel URL, sign in to Deriv once, and the session stays connected until you stop it or a new version
> is deployed (a deploy = one click on **Sync Deriv**, no re‑login).

---

## 0. Variables used throughout

```bash
export PROJECT_ID="your-gcp-project-id"           # create/select in step 1
export REGION="europe-west1"                      # see "Choosing a region" below
export SERVICE="orange-notouch-syndicate"
export RUNTIME_SA="orange-notouch-runtime"        # service account the container runs as
export CI_SA="github-ci-deploy"                   # service account GitHub Actions deploys with
export GH_OWNER="mkb08"
export GH_REPO="Orange-1"
```

**Choosing a region.** Latency that matters is *container → Deriv API* (order placement), not browser →
UI. Start with a European region, then compare empirically: after deploying, open the OAuth tab and look at
`latencyMs` in the Deriv status; if another region is clearly lower, redeploy there (`gcloud run services
update --region ...` cannot move a service — deploy a new one). List what is available to you with
`gcloud run regions list`.

---

## 1. One‑time Google Cloud setup (from your machine)

### 1.1 Prerequisites

* A Google account with a billing account attached to the project (Cloud Run requires billing even if you
  stay inside the free tier).
* [gcloud CLI](https://cloud.google.com/sdk/docs/install) installed, or use the browser‑based
  **Cloud Shell** (gcloud is preinstalled; skip the `gcloud init` step and enable billing in the console).

```bash
gcloud init                      # sign in, create or select $PROJECT_ID
gcloud config set project $PROJECT_ID
```

### 1.2 Enable the required APIs

```bash
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com \
  compute.googleapis.com \
  secretmanager.googleapis.com
```

### 1.3 Secrets (Secret Manager)

`SESSION_SECRET` seals the browser session token. It **must stay the same across deploys** — changing it
invalidates every active session (users see "logged out"). Keep it only in Secret Manager.

```bash
# 64 hex chars of randomness
openssl rand -hex 32 | gcloud secrets create orange-notouch-session-secret \
  --project=$PROJECT_ID --replication-policy=automatic --data-file=-
```

Optional LLM provider keys for the 20‑agent debate (same variables you use on Vercel, comma‑separated):

```bash
printf '%s' "key1,key2" | gcloud secrets create orange-notouch-gemini-keys \
  --project=$PROJECT_ID --replication-policy=automatic --data-file=-
# likewise: orange-notouch-groq-keys, orange-notouch-nvidia-keys  (only if you use them)
```

### 1.4 Service accounts

```bash
# Runtime identity of the container. The app itself calls no Google APIs, so it needs nothing
# except permission to read its secrets.
gcloud iam service-accounts create $RUNTIME_SA \
  --project=$PROJECT_ID --display-name="Orange NOTOUCH runtime"

for s in orange-notouch-session-secret orange-notouch-gemini-keys orange-notouch-groq-keys orange-notouch-nvidia-keys; do
  gcloud secrets add-iam-policy-binding $s --project=$PROJECT_ID \
    --member="serviceAccount:${RUNTIME_SA}@${PROJECT_ID}.iam.gserviceaccount.com" \
    --role=roles/secretmanager.secretAccessor 2>/dev/null || true
done
```

(CI service account is created in section 2.)

### 1.5 First deploy

Run from the repository root. `--source .` packages the repo, builds it with Cloud Build using the
`Dockerfile`, pushes the image to Artifact Registry and deploys it.

```bash
gcloud run deploy $SERVICE --source . --region=$REGION \
  --allow-unauthenticated \
  --port 8080 \
  --min-instances 1 --max-instances 1 --no-cpu-throttling \
  --cpu 1 --memory 1Gi --timeout 300 \
  --service-account ${RUNTIME_SA}@${PROJECT_ID}.iam.gserviceaccount.com \
  --set-env-vars NODE_ENV=production,DERIV_APP_ID=1089 \
  --set-secrets SESSION_SECRET=orange-notouch-session-secret:latest
# add  --update-secrets GEMINI_API_KEYS=orange-notouch-gemini-keys:latest  if you created that secret
```

What each flag is for:

| Flag | Why |
|---|---|
| `--port 8080` | The container listens on `$PORT` (Dockerfile sets 8080). |
| `--min-instances 1` | Always one warm instance → no cold starts, nothing is frozen while you trade. |
| `--max-instances 1` | **Critical.** Session and War Room state live in memory; a second instance would not see them. With this, requests queue instead of spawning a duplicate trader. |
| `--no-cpu-throttling` | CPU stays allocated between requests so Deriv WebSocket heartbeats, reconnect timers and the ledger timers keep running. Without it the socket drops when idle. |
| `--timeout 300` | Upper bound for one HTTP request (LLM‑backed War Room steps can be slow). |
| `--allow-unauthenticated` | Public HTTPS URL. Trading is protected by your Deriv sign‑in; the UI itself has no login. See "Restricting access". |

When it finishes, grab the URL:

```bash
export SERVICE_URL=$(gcloud run services describe $SERVICE --region=$REGION --format='value(status.url)')
echo "$SERVICE_URL"
```

### 1.6 Point the app at its own URL (OAuth redirect)

```bash
gcloud run services update $SERVICE --region=$REGION \
  --update-env-vars APP_URL=$SERVICE_URL,DERIV_REDIRECT_URI=$SERVICE_URL/auth/callback
```

Then register the redirect with Deriv: **https://api.deriv.com → your application → Redirect URLs** → add
`$SERVICE_URL/auth/callback` (exact scheme/host/path; you can keep the old Vercel URL there too).

`DERIV_APP_ID` must be the ID of the Deriv application you registered (the same value as the
`DERIV_APP_ID` variable in your Vercel project — `1089` is Deriv's public sandbox ID and will not accept a
custom redirect URL).

### 1.7 Verify

```bash
curl -s "$SERVICE_URL/api/health"
# expect: {"ok":true,...,"redirectUri":"https://<service>/auth/callback",...,"vercel":false}
```

Open `$SERVICE_URL` in the browser, sign in with Deriv, confirm the status shows `server_ws` (a real
server‑side WebSocket — on Vercel it could only ever be `browser_bridge`). Start the War Room and check the
log stream:

```bash
gcloud run services logs read $SERVICE --region=$REGION --limit=100 --follow
```

---

## 2. CI/CD from GitHub (workflow: `.github/workflows/cloud-run-deploy.yml`)

The workflow runs typecheck + tests + build on every push/PR, and deploys to Cloud Run on pushes to
`main` (or manually via **Run workflow**). It authenticates with **Workload Identity Federation** — no
JSON key files.

### 2.1 Create the identity pool/provider and the CI service account

```bash
export PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')

gcloud iam workload-identity-pools create github-pool \
  --project=$PROJECT_ID --location=global --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc github-provider \
  --project=$PROJECT_ID --location=global --workload-identity-pool=github-pool \
  --display-name="GitHub" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.actor=assertion.actor"

export POOL_ID=$(gcloud iam workload-identity-pools describe github-pool \
  --project=$PROJECT_ID --location=global --format='value(name)')
export PROVIDER_ID=$(gcloud iam workload-identity-pools providers describe github-provider \
  --project=$PROJECT_ID --location=global --workload-identity-pool=github-pool --format='value(name)')

gcloud iam service-accounts create $CI_SA \
  --project=$PROJECT_ID --display-name="GitHub Actions deploy"

# Only this repository may impersonate the CI service account
gcloud iam service-accounts add-iam-policy-binding ${CI_SA}@${PROJECT_ID}.iam.gserviceaccount.com \
  --project=$PROJECT_ID --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/${POOL_ID}/attribute.repository/${GH_OWNER}/${GH_REPO}"

# Permissions the CI SA needs: build+push the image, deploy the service, run as the runtime SA
for r in roles/run.admin roles/cloudbuild.builds.editor roles/artifactregistry.writer; do
  gcloud projects add-iam-policy-binding $PROJECT_ID \
    --member="serviceAccount:${CI_SA}@${PROJECT_ID}.iam.gserviceaccount.com" --role=$r
done
gcloud iam service-accounts add-iam-policy-binding ${RUNTIME_SA}@${PROJECT_ID}.iam.gserviceaccount.com \
  --project=$PROJECT_ID --role=roles/iam.serviceAccountUser \
  --member="serviceAccount:${CI_SA}@${PROJECT_ID}.iam.gserviceaccount.com"

echo "PROVIDER_ID=$PROVIDER_ID"
```

(Do section 1.5 **before** the first CI deploy so the Artifact Registry repository
`cloud-run-source-deploy` already exists in the region.)

### 2.2 GitHub repository settings → Secrets and variables → Actions → **Variables**

| Variable | Value |
|---|---|
| `GCP_PROJECT_ID` | `$PROJECT_ID` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `$PROVIDER_ID` (printed above) |
| `GCP_CI_SERVICE_ACCOUNT` | `${CI_SA}@${PROJECT_ID}.iam.gserviceaccount.com` |
| `CLOUD_RUN_SERVICE` | `$SERVICE` |
| `CLOUD_RUN_REGION` | `$REGION` |
| `CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT` | `${RUNTIME_SA}@${PROJECT_ID}.iam.gserviceaccount.com` |
| `APP_URL` | `$SERVICE_URL` |
| `DERIV_APP_ID` | your Deriv application ID |
| `DERIV_REDIRECT_URI` | `$SERVICE_URL/auth/callback` |
| `CLOUD_RUN_SECRET_BINDINGS` | `SESSION_SECRET=orange-notouch-session-secret:latest` (+ `,GEMINI_API_KEYS=orange-notouch-gemini-keys:latest` …) |
| `CLOUD_RUN_DATA_DIR` | leave empty for an ephemeral ledger, or `/data` with the volume from section 3 |
| `DERIV_LEDGER_LOOKBACK_HOURS` | optional, e.g. `24` (default) |

No GitHub *secrets* are required — the app's secrets live in Secret Manager.

### 2.3 Trigger

Push to `main` (or **Actions → CI & Deploy to Cloud Run → Run workflow** on any branch). The deploy job
only runs if CI is green.

---

## 3. Keeping the trade ledger across deploys (optional)

The SQLite ledger (`trades` table: closed positions, P&L, autopsies) is written to `DATA_DIR`
(default `/app/data` inside the container). Cloud Run's filesystem is **ephemeral**: a new revision
starts empty. That is safe — the ledger is rebuilt from Deriv's own records (`profit_table`, lookback
`DERIV_LEDGER_LOOKBACK_HOURS`) the next time you press **Sync Deriv** or start the War Room — but
autopsy text and paper‑trade history are lost. Options:

**A. Ephemeral (default).** Nothing to do. Live results always match Deriv.

**B. Cloud Storage volume.** Cheap, serverless; SQLite on a FUSE mount has caveats (WAL mode needs
shared‑memory/mmap support that FUSE often lacks) — **test it** with a restart before trusting it:

```bash
gcloud storage buckets create gs://${PROJECT_ID}-orange-notouch-data --location=$REGION
gcloud run services update $SERVICE --region=$REGION \
  --add-volume name=ledger,type=cloud-storage,bucket=${PROJECT_ID}-orange-notouch-data \
  --add-volume-mount volume=ledger,mount-path=/data \
  --update-env-vars DATA_DIR=/data
# Test: place a paper trade, then force a new revision; the Closed table must still list it.
gcloud run services update $SERVICE --region=$REGION --revision-suffix=persist-test
gcloud run services logs read $SERVICE --region=$REGION --limit=50 | grep -i "sqlite\|memory"
```

If the log shows the "falling back to in‑memory storage" warning, the mount is not suitable — remove the
volume (`--remove-volume ledger --remove-volume-mount ledger` and `--update-env-vars DATA_DIR=`) or use C.

**C. Filestore (NFS) volume** — the robust managed option for SQLite; costs more than B and needs a VPC
connector. Follow Google's "Connect Cloud Run to Filestore" guide; mount at `/data`, set `DATA_DIR=/data`.

**D. Run the same Docker image on a Compute Engine VM** instead of Cloud Run: persistent boot disk by
default, no FUSE caveats, and it is the cheapest always‑on option (see *Cost*).

---

## 4. Operating the service

```bash
# Live logs
gcloud run services logs read $SERVICE --region=$REGION --limit=200 --follow

# Service status / URL
gcloud run services describe $SERVICE --region=$REGION

# Change env vars (creates a new revision)
gcloud run services update $SERVICE --region=$REGION --update-env-vars KEY=value

# Revisions & rollback
gcloud run revisions list --service=$SERVICE --region=$REGION
gcloud run services update-traffic $SERVICE --region=$REGION --to-revisions=REVISION_NAME=100

# Stop paying for idle time when you are not trading (cold starts resume; set back to 1 before trading)
gcloud run services update $SERVICE --region=$REGION --min-instances 0
gcloud run services update $SERVICE --region=$REGION --min-instances 1

# Tear down
gcloud run services delete $SERVICE --region=$REGION
```

### Cloud Run behaviour to know

* **Deploys restart the process.** Your sealed browser session is rebuilt from `SESSION_SECRET` on the
  first request; click **Sync Deriv** once to re‑establish the live socket (no re‑login, provided the
  secret is unchanged and the Deriv token is still valid). An in‑flight War Room step is allowed to finish
  (the server drains for up to 9 s on `SIGTERM`).
* **WebSockets are capped at 60 minutes per connection.** The War Room panel reconnects automatically
  (2 s). The Deriv status tile in the OAuth tab may look stale until you refresh the page.
* **One instance only** (`--max-instances 1`). All state is in memory by design; do not raise it.
* **No SSH.** Use the logs; for debugging use `--revision-suffix` deploys with extra env vars.
* **Port**: the container must listen on `$PORT` (8080 here); Cloud Run probes it for readiness.

### Restricting access

`--allow-unauthenticated` makes the page public. Only someone signed in to *your* Deriv account can trade,
but anyone with the URL can view the UI. To lock the page down, deploy without that flag and put
Identity‑Aware Proxy in front (WebSocket support through IAP is not guaranteed — test the War Room panel).

---

## 5. Local test of the exact container image

```bash
docker build -t orange-notouch .
docker run --rm -p 8080:8080 \
  -e DERIV_APP_ID=1089 -e SESSION_SECRET=$(openssl rand -hex 32) \
  orange-notouch
# open http://localhost:8080  (OAuth redirect will not match locally unless you add http://localhost:8080/auth/callback to your Deriv app)
```

Or without Docker (Node ≥ 22.18 required — `server.ts` runs through Node's native TypeScript stripping):

```bash
npm install --legacy-peer-deps && npm run build
NODE_ENV=production PORT=8080 node server.ts
```

---

## 6. Cost (list prices, Tier‑1 regions; check the current calculator)

Always‑on Cloud Run is billed for the whole month the instance exists:

| Resource | Rate | 1 instance, monthly |
|---|---|---|
| CPU, 1 vCPU (`--no-cpu-throttling`) | ≈ $0.000024 / vCPU‑s | ≈ $63 |
| Memory, 1 GiB | ≈ $0.0000025 / GiB‑s | ≈ $7 |
| Requests | free tier covers this app easily | ~$0 |
| **Total** | | **≈ $70 / month** |

Levers: `--memory 512Mi` (−$3.5), `--min-instances 0` when not trading (cold start ~2–5 s, and the session
reconnects like after a deploy), or a Compute Engine `e2‑small` VM running the same image (~$15/month,
persistent disk included) if you prefer a fixed low bill. Vercel's Hobby plan was free but cannot keep a
process alive — that is the trade‑off.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Deriv OAuth returns a redirect error | `DERIV_REDIRECT_URI` must exactly match a URL registered in your Deriv application. Check `curl $SERVICE_URL/api/health → redirectUri`. |
| "Live Deriv execution mode requires an authorized Deriv session" right after a deploy | Session memory reset on the new revision. Press **Sync Deriv** (or sign in again). |
| Deriv status shows `disconnected` for a long time | Did you set `--no-cpu-throttling` and `--min-instances 1`? Check logs for WS errors; check outbound connectivity (none needed beyond default internet). |
| OAuth cookie seems to be dropped | Cloud Run terminates TLS and forwards `X-Forwarded-Proto: https`; the app already trusts the proxy. Use the `https://…run.app` URL, not a custom proxy that strips headers. |
| Trade history empty after a deploy | Expected with an ephemeral disk (section 3). Press **Sync Deriv** to re‑import from Deriv. |
| Log line "falling back to in‑memory storage" | `DATA_DIR` is not writable or the volume does not support SQLite WAL. See section 3. |
| Requests hang under load | You are pinned to one instance; a long LLM step delays the next. Keep the browser tab single; reduce LLM use if needed. |

---

## 8. Retiring the Vercel deployment

Once Cloud Run is verified:

1. In the Deriv application settings, remove the Vercel redirect URL (keep the Cloud Run one).
2. Delete the Vercel project `orange-notouch-syndicate` (or pause it) so pushes no longer build there.
3. Nothing in this repository is Vercel‑specific except `api/index.ts` and `vercel.json`; they can stay
   (harmless) or be removed later.
