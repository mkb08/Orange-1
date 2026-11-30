# Hosting: Render (UI + backend) + Neon (ledger) — optional Vercel front

One always-on place for the trading brain, one durable place for its memory.

**Option A (default, nothing else to configure): open the Render URL directly.** The Docker image builds the
React UI and the same process serves it, so UI, `/api/*`, `/auth/callback` and the WebSocket all live on
`https://orange-notouch-syndicate.onrender.com`.

**Option B (optional): a Vercel domain in front** — static UI from Vercel's edge, `/api/*` and `/auth/callback`
proxied to Render (section 3). Only worth it if you want Vercel's faster static delivery or a Vercel domain.

```
Option A (default)
  Browser ──HTTPS──▶ Render  https://orange-notouch-syndicate.onrender.com
                        │  • React UI (built into the image) + /api/* + /auth/callback + WebSocket /ws
                        │  • node server.ts in Docker, always on: War Room council loop, Deriv WebSocket
                        └──▶ Neon Postgres (DATABASE_URL)   trades · windows · lessons · CHIMERA state

Option B (optional)
  Browser ──HTTPS──▶ Vercel  orange-1-9i68.vercel.app        ──▶ Render (same service as above) ──▶ Neon
                        │  • React UI (static)
                        │  • /api/* and /auth/callback proxied to Render (vercel.json rewrites)
                        └──WebSocket /ws goes to the Render host directly
```

Why this shape: on Vercel the server froze between invocations, which killed the Deriv session and the
War Room loop. Render runs the server as one long-lived process; the ledger moved out of the (ephemeral)
container filesystem into Neon so it survives redeploys. The **Deriv OAuth redirect URL is always the UI
origin + `/auth/callback`** (the server derives it from the page origin): Option A →
`https://orange-notouch-syndicate.onrender.com/auth/callback`; Option B → the Vercel domain. Register that
exact URL on the Deriv app and keep Render's `APP_URL` equal to the same origin (it is the fallback and what
the UI shows as "Registered Callback URI").

## Cost

| Piece | Plan | Cost | Caveat |
| --- | --- | --- | --- |
| Vercel (optional, Option B) | Hobby | $0 | Git deployments are refused unless the commit author is a GitHub identity connected to the account — deploy via Deploy Hook (section 3). Proxying `/api/*` counts as *fast origin transfer* (the old account was blocked for it). |
| Render web service | Free | $0 | Spins down after 15 min without traffic (~1 min cold start). The bundled GitHub Action pings `/api/health` every 10 min to keep it awake. |
| Render web service | Starter | $7/month | Truly always-on, no ping needed. One-line change: `plan: starter` in `render.yaml`. |
| Neon | Free | $0 | 100 CU-hours/month, 1 GB storage, compute sleeps after 5 idle min. The server batches ledger writes (default every 15 min, live Deriv rows immediately) so a 24/7 council uses roughly 60 CU-h/month. |

Nothing here can bill you unexpectedly: all three free tiers are hard-capped (Render/Neon suspend rather than charge).

## One-time setup (≈15 minutes)

### 1. Neon — create the database

1. neon.tech → **Create Project** → name `orange-notouch-syndicate`, region **AWS eu-central-1 (Frankfurt)** (same as the Render service), Postgres 17.
2. **Connect** → choose **Pooled connection** (host ends in `-pooler.eu-central-1.aws.neon.tech`) → copy the URL. It looks like
   `postgresql://user:password@ep-xxxx-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require`.
3. Leave **IP Allow** at "All" (Render's free tier has no fixed outbound IPs).

### 2. Render — create the backend

1. render.com → **New +** → **Blueprint** → connect `mkb08/Orange-1` and select the branch that contains the
   deploy kit (`arena/8f295485-orange-1`; later `main` once merged). Render reads `render.yaml` from it and shows one
   service: `orange-notouch-syndicate` (Docker, Free, Frankfurt, health check `/api/health`). `render.yaml` sets no
   `branch`, so the service deploys from exactly the branch the Blueprint is connected to.
2. Fill in the prompted values and **Apply**:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | the Neon **pooled** URL from step 1 |
   | `DERIV_APP_ID` | pre-filled from `render.yaml` (`356uuhZP7qBqHrUB6Q7Tw`); its registered Deriv redirect must be `https://orange-1-9i68.vercel.app/auth/callback` |
   | `GEMINI_API_KEYS` / `GROQ_API_KEYS` / `NVIDIA_NIM_API_KEYS` | optional — the council runs without LLMs; paste what you had on Vercel |

   (`SESSION_SECRET` is generated; `APP_URL` (= the Render URL for Option A, the Vercel domain for Option B), `DERIV_APP_ID`,
   cadence and retention values are pre-filled from `render.yaml`.)

   > **Already deployed before a value changed?** Render keeps the env values it stored at first deploy; editing
> `render.yaml` does not update them. Change the variable in the service's **Environment** tab (or **Manual sync**
> the Blueprint), which redeploys the service with the new value. Check `/api/health` → `appId` / `redirectUri`.
3. Wait for the first build (Docker, 5–10 min). When the service is **Live**, open `https://<service>.onrender.com/api/health`.
   Expect `"ok":true` and `"ledger":{"storage":"postgres://…neon.tech/neondb",…}` (credential-free) — that proves Render ↔ Neon works.
4. Note the public URL, e.g. `https://orange-notouch-syndicate.onrender.com`. If it is **not** that exact host, edit the three `destination` lines in `vercel.json` and commit.

> **If the first deploy shows "Failed deploy"** (this happened once: an earlier `render.yaml` pinned `branch: main`,
> which had no Dockerfile yet): open the service → **Settings → Branch** → set it to the branch the Blueprint uses →
> **Manual Deploy → Deploy latest commit**. Still failing → open the failed deploy → **Build** tab and read the last lines.
> As a last resort delete the service and click **Manual sync** on the Blueprint page (env values are prompted again).

### 3. (Optional, Option B) Vercel — put a Vercel domain in front

**Skip this whole section if you use the Render URL directly (Option A).**

The old Vercel team (`orange-notouch-syndicate.vercel.app`) is soft-blocked until ~2026-12-30, so the UI
lives on a new Vercel account. The project there must build the branch that contains this kit — `vercel.json`
holds the `/api/*` and `/auth/callback` proxies to Render. Without it the domain serves only static files and
`/api/health` returns Vercel's own `404 NOT_FOUND` (the UI then shows "Client ID 1089" and the router pool
never loads).

1. Vercel → project → **Settings → Git**: **Production Branch** = `arena/8f295485-orange-1` (or `main` once
   merged). Keep **one** project for this repo — delete duplicates, otherwise every push builds twice.
2. **Deploy through a Deploy Hook, not the Git push.** Hobby-plan Git deployments are refused in a few seconds
   ("Deployment failed") unless the commit author is a GitHub identity connected to *this* Vercel account;
   pushes from an agent or a second GitHub account never satisfy that. Deploy Hooks are not subject to the check:
   1. **Settings → Git → Deploy Hooks → Create Hook** → same branch as above → **Copy URL**.
   2. GitHub → repository → **Settings → Secrets and variables → Actions → New repository secret**:
      `VERCEL_DEPLOY_HOOK_URL` = the copied URL.
   3. From then on `.github/workflows/vercel-deploy-hook.yml` fires the hook on every push to the branch
      (Actions tab → *Vercel deploy hook* → **Run workflow** re-deploys on demand; opening the hook URL in a
      browser works too). Ignore the failing "Vercel – …" statuses the Git integration keeps posting.
3. After the first successful build, **Settings → Domains** must list `orange-1-9i68.vercel.app`. This is the
   **Deriv OAuth redirect**: `https://orange-1-9i68.vercel.app/auth/callback` — register it on the Deriv app
   (`356uuhZP7qBqHrUB6Q7Tw`) and keep Render env `APP_URL=https://orange-1-9i68.vercel.app` in step 2.
4. Check `https://orange-1-9i68.vercel.app/api/health` — it must return the **Render** payload (Neon storage,
   `realtimeBaseUrl`, the new app id). Then the proxy works.

### 4. Keep the free Render service awake

Render's free plan spins the service down after 15 minutes without inbound traffic — with Option A that also
means the UI takes ~1 min to load after a pause, and the council loop stops meanwhile. `.github/workflows/keepalive.yml`
pings `/api/health` every 10 minutes; it needs no setup (the service URL is its default; override it with the
repository variable `RENDER_BACKEND_URL` if the service is ever renamed).

**GitHub only runs scheduled workflows from the default branch.** Until this branch is merged into `main` the
cron stays silent, so pick one for the meantime:

* merge this branch into `main` (also brings the ledger fix to `main`), or
* any free external HTTP monitor (e.g. UptimeRobot, 5–10 minute interval) pointed at
  `https://orange-notouch-syndicate.onrender.com/api/health`, or
* Render **Starter** ($7/month): truly always-on — change `plan: starter` in `render.yaml`, disable the workflow.

### 5. Verify in the browser

1. Open the UI (Render URL for Option A, Vercel domain for Option B), connect Deriv, start the War Room.
2. The panel header shows the live "Real-Time WebSocket Council Feed" (the socket now goes straight to Render — `/api/health` → `realtimeBaseUrl` tells the page where).
3. Render → the service → **Logs**: `[dataCollector] ledger ready on postgres://…neon.tech…`.
4. Neon → SQL Editor: `select source, outcome, pnl, closed_at from trades order by closed_at desc limit 20;`
   Paper trades appear within 15 minutes (or immediately when you open the dashboard — reads flush first); live Deriv rows are written at once.

## How the ledger behaves (so nothing surprises you)

* The server keeps the ledger in memory and is its **single writer**; Postgres is the durable replica.
  Reads never hit the network, so the dashboard, the council and the 20-agent debate cost no Neon compute time.
* Queued writes are committed as **one transaction every 15 minutes** (`LEDGER_FLUSH_INTERVAL_MS=900000`), and immediately for
  `LIVE_DERIV` rows (open/close, Deriv settlement reconciliation) and the operator stake. A graceful stop (SIGTERM on redeploy) commits everything queued.
  Worst case after a hard crash: up to 15 minutes of *paper* ticks/evals and paper trade rows are lost; live rows are already committed and Deriv remains authoritative.
* Retention keeps the database inside Neon's 1 GB: ticks 7 days, matrix-evaluation audit rows 30 days. Windows, counterfactuals, lessons, trades and CHIMERA state are never pruned.
* **Neon budget**: every database touch keeps the compute awake ~5 minutes (≈0.02 CU-h). The 15-minute cadence ≈ 60 CU-h/month; an open dashboard adds roughly 0.15 CU-h per hour. If Neon ever shows "quota exceeded", the compute resumes on the 1st; raise `LEDGER_FLUSH_INTERVAL_MS` or move to Neon Launch (pay-per-use, a few cents/month here).
* One Render instance only. Free tier redeploys have ~1 minute of downtime; Starter has zero-downtime deploys.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `…vercel.app/api/health` returns 502/504 | Render is asleep or `vercel.json` points at the wrong host. Open the Render URL directly; fix the URL; wait ~60 s after idle. |
| Header shows "Client ID 1089" and the router pool spins forever | The page never reached `/api/health`, so it kept the default app id. Open `…vercel.app/api/health`: a Vercel `404 NOT_FOUND` page means the deployed build has no `vercel.json` (an old `main` build) — deploy this branch via the Deploy Hook (section 3). A 502/504 means Render is asleep. |
| Every push shows "Vercel – …: Deployment failed" within seconds | Hobby-plan Git-author check (commit author not connected to that Vercel account). Use the Deploy Hook in section 3; open the status link once to confirm the message. |
| UI works but "Real-Time WebSocket" never connects | `/api/health` → `realtimeBaseUrl` must be the Render `wss://` host; Render must be awake. The HTTP step loop keeps the panel working meanwhile. |
| Deriv OAuth: `redirect_uri` mismatch | The redirect is derived from the page origin, so it must be the Vercel URL. Do not set `DERIV_REDIRECT_URI` on Render to something else; `APP_URL` should be the Vercel URL. |
| Render log: `Could not open the ledger database (DATABASE_URL unset)` | Add `DATABASE_URL` in the service's Environment tab and redeploy. Use the **pooled** Neon URL. |
| Render log: batch flush failed / `password authentication failed` | Wrong Neon URL or Neon project paused; check the Neon console. |

## Roll back

Vercel-only hosting (API as a serverless function with SQLite in `/tmp`) is one `git revert` away: restore `api/index.ts` and the previous `vercel.json` from history. It has the freezing problem this setup fixes.

## Upgrade paths

* Always-on without pings: `render.yaml` → `plan: starter` ($7/month), disable the keep-alive workflow.
* No compute cap on the database: Neon → **Launch** (pay-per-use). Nothing to change in the app.

---

The earlier Google Cloud kits in `deploy/gce/`, `deploy/gce-free-vm.md` and `deploy/cloud-run.md` are superseded by this setup and can be deleted.
