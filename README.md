<p align="center">
  <img src="https://spooled.cloud/logo.png" alt="Spooled Logo" width="80">
</p>

<h1 align="center">SpriteForge</h1>

<p align="center">
  <strong>Interactive pixel art generator powered by Spooled Cloud</strong>
</p>

<p align="center">
  <a href="https://github.com/spooled-cloud/spooled-example-spriteforge/actions/workflows/ci.yml">
    <img src="https://github.com/spooled-cloud/spooled-example-spriteforge/actions/workflows/ci.yml/badge.svg" alt="CI">
  </a>
  <a href="https://github.com/spooled-cloud/spooled-example-spriteforge/pkgs/container/spooled-example-spriteforge">
    <img src="https://img.shields.io/badge/ghcr.io-spooled--example--spriteforge-blue" alt="Docker">
  </a>
  <a href="https://example.spooled.cloud">
    <img src="https://img.shields.io/badge/demo-example.spooled.cloud-brightgreen" alt="Live Demo">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-Apache_2.0-blue.svg" alt="License">
  </a>
</p>

<p align="center">
  <a href="https://example.spooled.cloud">Live Demo</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#how-it-works">How It Works</a> •
  <a href="#deployment">Deployment</a> •
  <a href="#api">API</a>
</p>

---

## What is SpriteForge?

SpriteForge is a **real-time pixel art sprite generator** that demonstrates [Spooled Cloud](https://spooled.cloud) workflows, workers, schedules, retries, and realtime events.

**Releases:** [latest published release](https://github.com/spooled-cloud/spooled-example-spriteforge/releases/latest)

**Try it live:** [example.spooled.cloud](https://example.spooled.cloud)

### Features Demonstrated

| Feature | How It's Used |
|---------|---------------|
| **Workflows (DAG)** | Each sprite is a workflow with parallel frame jobs + dependent assemble job |
| **Workers** | 3 worker types process frames, assemble sprites, and generate public sprites |
| **Realtime + Reconciliation** | Spooled WebSocket events are forwarded to the browser over SSE; scoped polling recovers missed updates |
| **Automatic Retries** | "Chaos mode" simulates transient failures on frame jobs so Spooled retries are visible |
| **Schedules** | "Sprite of the Minute" generated via cron schedule |

---

## Quick Start

### Prerequisites

- Node.js 22+
- A [Spooled Cloud](https://spooled.cloud) API key (or self-hosted Spooled)

### Plan requirements

SpriteForge needs a **Starter plan or higher**. It will not do its job on a Free key. Limits checked against `spooled-backend/src/config/plans.rs` (Free / Starter):

| Resource | SpriteForge uses | Free | Starter |
| -------- | ---------------- | ---- | ------- |
| Workers | 3 (frames, assemble, public) | 1 | 5 |
| Queues | 3 (`spriteforge-frames`, `-assemble`, `-public`) | 2 | 10 |
| Workflows (counted while pending or running) | 1 per Forge click | 0 (disabled) | 5 at the same time |
| Active jobs (pending + processing + scheduled) | up to 13 per Forge (12 frames + assemble), plus 1 per minute from the public schedule | 10 | 500 |
| Schedules | 1 (public sprite) | 1 | 10 |
| Jobs per day | the public schedule alone is 1,440/day | 1,000 | 10,000 |

What happens on Free: the web UI still comes up, but only the first worker registers (the others get `429 QUOTA_EXCEEDED`, logged and shown under `workers` in `/health`), so `/health` answers `503` (`ok: false`, `missingWorkers`) and `POST /api/forge` answers `503 workers_unavailable`. When the workers do run but the plan has no workflows (Free), `POST /api/forge` answers `403 feature_disabled` ("workflows is not available on the Free plan"), which the app relays as such instead of `UNKNOWN_ERROR`. On Starter set `MAX_ACTIVE_FORGES=5` and `MAX_FORGE_JOBS_PER_DAY=8000`, so that the demo stays inside the plan and says itself when it is busy; otherwise the sixth simultaneous Forge is refused by the API, and the visitor reads `429 plan_limit`. Set `ENABLE_PUBLIC_SCHEDULE=false` if you want to keep the daily job budget for interactive use: the server then pauses its schedule in Spooled, and `true` starts it again. A schedule you pause yourself in the dashboard stays paused.

A worker that cannot register for a transient reason (API 5xx, timeout, network) is retried in the background with exponential backoff (2 s up to 60 s), each try on a fresh `SpooledWorker`; plan-limit and other 4xx refusals are retried every five minutes, so an upgrade or a recovered API is picked up without a restart. `/health` and Forge turn healthy again as soon as the frames and assemble workers run.

Workers register with stable ids (`<WORKER_ID_PREFIX>-frames|assemble|public`), so a restart reuses its rows instead of holding the plan worker cap for about two minutes. Worker ids are a global primary key across all Spooled organizations, so the default prefix is `spriteforge-<first 8 hex of sha256(SPOOLED_API_KEY)>`, not a shared name; if the API still answers `409` (the id belongs to another organization) the worker registers without an id and the server generates one (logged once; each restart then adds a row until the old one expires). Run **one** replica per prefix (the Kubernetes manifests use one replica and the `Recreate` strategy for that reason).

### Local Development

```bash
# Clone the repository
git clone https://github.com/spooled-cloud/spooled-example-spriteforge.git
cd spooled-example-spriteforge

# Copy environment template
cp .env.example .env

# Edit .env and add your API key
# SPOOLED_API_KEY=sp_live_your_key_here

# Install dependencies
npm ci

# Load .env into this shell (Node does not auto-load it), then start
set -a
. ./.env
set +a
npm run dev
```

Open [http://localhost:3000](http://localhost:3000)

### Docker

```bash
# Using Docker Compose (recommended)
cp .env.example .env
# Edit .env with your API key

docker compose up --build
```

Or run directly:

```bash
docker run -p 3000:3000 \
  -e SPOOLED_API_KEY=sp_live_your_key \
  -e TRUST_PROXY=false \
  ghcr.io/spooled-cloud/spooled-example-spriteforge:<release-tag>
```

---

## How It Works

```
┌─────────────────────────────────────────────────────────────────────────┐
│                              SpriteForge                                │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│   Browser                     Server                    Spooled Cloud   │
│   ───────                     ──────                    ─────────────   │
│                                                                         │
│   ┌──────────┐  click    ┌──────────────┐  create    ┌──────────────┐   │
│   │   UI     │ ────────► │   Node.js    │  ────────► │   Workflow   │   │
│   └──────────┘           │   Server     │            │   + Jobs     │   │
│        ▲                 └──────────────┘            └──────────────┘   │
│        │                        │                           │           │
│        │ SSE              ┌─────┴─────┐              Workers│           │
│        │                  │           │                     ▼           │
│   ┌────┴─────┐      ┌─────┴───┐ ┌─────┴───┐         ┌──────────────┐    │
│   │  Events  │ ◄─── │ frame   │ │ assemble│ ◄────── │   Process    │    │
│   │  Stream  │      │ worker  │ │ worker  │         │   & Return   │    │
│   └──────────┘      └─────────┘ └─────────┘         └──────────────┘    │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

### Workflow Structure

When you click "Forge Sprite":

1. **Workflow Created**: A DAG workflow with N+1 jobs
2. **Frame Jobs** (parallel): Each generates one animation frame
3. **Assemble Job** (depends on all frames): Combines frames into sprite
4. **Events Stream**: Job status updates flow to your browser in real-time

```
START ──► [frame-0] [frame-1] [frame-2] ... [frame-N] ──► [assemble] ──► DONE
            │         │         │              │               │
            └─────────┴─────────┴──────────────┘               │
                   all must complete before                    │
                                                               ▼
                                                       sprite rendered
```

---

## Environment Variables

`SPOOLED_API_KEY` is the only variable required by the application. The production Compose stack additionally requires `CLOUDFLARE_TUNNEL_TOKEN`.

See [DEPLOY.md#environment-variables](DEPLOY.md#environment-variables) for the canonical variable table and [.env.example](.env.example) for a copyable template.

---

## Deployment

> 📘 **Full guide**: See [DEPLOY.md](DEPLOY.md) for comprehensive deployment instructions.

### Docker Image

The CI workflow publishes multi-architecture (`linux/amd64`, `linux/arm64`) images to GHCR. Pushes to `main` publish a short commit SHA tag; release tags publish the matching version and `latest`:

```text
ghcr.io/spooled-cloud/spooled-example-spriteforge:<release-tag>
ghcr.io/spooled-cloud/spooled-example-spriteforge:latest
ghcr.io/spooled-cloud/spooled-example-spriteforge:<short-commit-sha>
```

### Docker Compose (Production)

The easiest production deployment with Cloudflare Tunnel:

```bash
cp .env.example .env
# Edit .env: add SPOOLED_API_KEY and CLOUDFLARE_TUNNEL_TOKEN

docker compose -f docker-compose.prod.yml up -d
```

This starts:
- **SpriteForge** container (port 3000 internal)
- **Cloudflared** tunnel (secure external access)

### Kubernetes

```bash
# Create secret
kubectl apply -f k8s/base/namespace.yaml
kubectl create secret generic spooled-example-spriteforge-secrets \
  --from-literal=SPOOLED_API_KEY=sp_live_your_key \
  --namespace spooled-example-spriteforge

# Deploy
kubectl apply -k k8s/overlays/production
```

**Included resources:**
- Deployment with liveness/readiness probes
- Service (ClusterIP)
- Ingress (nginx + cert-manager TLS)
- ServiceAccount + ConfigMap

### Platform Deployment Starting Points

These are high-level manual starting points, not tested one-click deployments. This repository does not include Railway, Render, or DigitalOcean manifests; confirm each platform's Docker build, start command, health check, port, persistence, and secret settings before calling a deployment production-ready.

| Platform | Starting point |
|----------|----------------|
| **Railway** | Connect the repository, select the Docker build, configure health/port settings, and add `SPOOLED_API_KEY` |
| **Fly.io** | `fly launch` → `fly secrets set SPOOLED_API_KEY=...` → `fly deploy` |
| **Render** | Create a Docker Web Service, configure health/port settings, and add `SPOOLED_API_KEY` |
| **DigitalOcean** | Create an App from GitHub, confirm Docker/health/port settings, and add `SPOOLED_API_KEY` |

---

## API

### Health Check

```
GET /health
```

Returns `200 OK` when the Spooled API checks are passing and the frames and assemble workers are running; otherwise `503` with `ok: false` and the missing workers under `missingWorkers` (the web UI itself still serves). The API is checked every 30 seconds, and three failed checks in a row count as an outage. The answer is public, so it names a state (`unreachable`, `key refused`, `failed`); the reason is in the server log. `HEAD` answers like `GET` without a body, here and on the static files, so monitors that probe with `HEAD` work.

`GET /livez` answers `200` as long as the process runs. Use it for the liveness and readiness probes of an orchestrator: during an outage of the API the page still works and says what is wrong, and a restart would not help.

### Create Sprite (Forge)

```
POST /api/forge
Content-Type: application/json

{
  "sessionId": "uuid",
  "seed": "my-sprite",
  "paletteName": "neon",
  "animation": "walk",
  "frameCount": 8,
  "width": 24,
  "height": 24,
  "failChance": 0.1
}
```

`paletteName` is `neon`, `forest`, `retro` or `midnight`, `animation` is `walk`, `idle` or `dance`; anything else is `400 invalid_request`. `frameCount` is 2 to 12, `width` and `height` are 16 to 32, `failChance` is 0 to 0.5 (values outside are cut to the range). Both `POST` routes take `Content-Type: application/json` only (`415 json_required`). They and the event stream refuse requests from the pages of other websites (`403 cross_site`).

### Event Stream (SSE)

```text
GET /api/events?sessionId=<uuid>
```

Streams realtime events:
- `hello` - connection established; includes palettes, queues, session info, and the latest public sprite
- `ping` - 15-second keepalive
- `spooled` - an event of one of this session's jobs: `job.status_changed`, `job.failed`, `job.completed`
- `public.sprite` - new public sprite generated
- `server.realtime` - server-to-Spooled WebSocket state

### Reconcile Jobs

```text
POST /api/jobs/batch
Content-Type: application/json

{
  "sessionId": "uuid",
  "jobIds": ["job-id"],
  "includeResult": true
}
```

Returns `{ "jobs": [{ "jobId", "status", "retryCount", "result" }] }` for at most 50 job IDs that this session has started; an ID the server does not know is left out, for example after a restart. The browser asks once a second while a sprite is in the making, to recover what realtime delivery missed.

---

## Project Structure

```
spooled-example-spriteforge/
├── .github/
│   └── workflows/
│       └── ci.yml              # CI/CD pipeline
├── k8s/
│   ├── base/                   # Base Kubernetes manifests
│   └── overlays/
│       ├── development/        # Dev overrides
│       └── production/         # Prod overrides
├── public/
│   ├── index.html              # Main HTML
│   ├── styles.css              # Styles
│   ├── app.js                  # Frontend logic
│   └── log-format.js           # Lines of the Events log
├── server/
│   ├── server.mjs              # HTTP server + workers
│   ├── worker-supervisor.mjs   # Starts the workers, and tries again
│   ├── realtime.mjs            # Keeps the realtime connection
│   ├── schedule.mjs            # Sets up the "Sprite of the Minute"
│   ├── forges.mjs              # Sprites in the making, and their status
│   ├── limits.mjs              # What visitors may use
│   ├── guards.mjs              # Requests, addresses, headers, settings
│   └── spriteforge.mjs         # Pixel art generation
├── test/                       # npm test, against a small stand-in for the API
├── .env.example                # Environment template
├── Dockerfile                  # Multi-stage Docker build
├── docker-compose.yml          # Local Docker development
├── docker-compose.prod.yml     # Production, with Cloudflare Tunnel
├── DEPLOY.md
├── package.json
└── README.md
```

---

## Development

### Scripts

```bash
npm run dev            # Start the server (same command as npm start; no file watcher)
npm start              # Start production server
npm test               # Run the tests (no Spooled account needed)
npm run check:syntax   # Check the syntax of all scripts
```

### Testing Locally with Spooled

You can run against:

1. **Spooled Cloud** (recommended): Sign up at [spooled.cloud](https://spooled.cloud)
2. **Self-hosted Spooled**: See [spooled-backend](https://github.com/spooled-cloud/spooled-backend)

For self-hosted:
```bash
SPOOLED_BASE_URL=http://localhost:8080
SPOOLED_WS_URL=ws://localhost:8080
```

---

## Architecture Notes

### Why One Replica?

The Kubernetes manifests pin the Deployment to **one replica**. SSE clients, job-to-session routing, workflow mappings, rate-limit buckets, and the latest public sprite are process-local.

A multi-replica deployment therefore needs more than worker scaling: use sticky sessions for browser requests and move routing/state to shared infrastructure (for example Redis), or split the stateless HTTP frontend from singleton event-routing/schedule responsibilities.

### Many Visitors

Nobody signs in, and every sprite is up to 13 jobs for 8 frame workers. `server/limits.mjs` keeps the demo usable for everybody:

- **Places.** At most 16 sprites are in the making (`MAX_ACTIVE_FORGES`). A visitor who already has one gets another place only while less than half are taken, so nobody can take all of them.
- **Priority.** The jobs of a visitor's second, third, … sprite get a lower [job priority](https://spooled.cloud/docs), so the workers take the jobs of other visitors first.
- **Budget.** At most 50,000 jobs in 24 hours (`MAX_FORGE_JOBS_PER_DAY`), and a tenth of that for one visitor.
- **Pace.** One sprite a second for one visitor, six at once.

A visitor who meets a limit gets `429` or `503` with `Retry-After` and a sentence that the page shows, for example "The demo is busy: 16 sprites are being made right now. Try again in a few seconds."

The number of open pages makes no difference to the Spooled API: the server asks for the status of all unfinished jobs once a second with `client.jobs.batchStatus()`, and answers the browsers from memory.

### Job Cleanup

- **Unfinished sprites.** A sprite that is not done after 5 minutes is cancelled with `client.workflows.cancel()`, and so are workflows named `spriteforge-*` that an earlier run of the server left behind.
- **Jobs that never started** are removed by Spooled after their `expiresAt`, 24 hours by default (`JOB_RETENTION_HOURS`).
- **Jobs that failed for good** are removed from the dead-letter queue by this server after the same time.
- **Finished jobs and workflows** stay for the job retention of the organization's plan: Free 3 days, Starter 14, Pro 30, Enterprise 90, unless the organization has a retention of its own (`job_retention_days`). An application cannot shorten it; on a busy public demo let the operator of the Spooled server set it to a day or two.
- **In memory** the server keeps a finished sprite for an hour.
- The three queues are shared by all visitors, so queues do not pile up.

**Monitor via health endpoint:**
```bash
curl http://localhost:3000/health
# stats: { activeSessions, activeForges, maxActiveForges, trackedJobs, totalWorkflows, totalJobs, ... }
```

### SDK and Security Notes

`package.json` declares the range of `@spooled/sdk` and `package-lock.json` the exact version. It uses `SpooledClient`, `SpooledWorker`, and WebSocket `SpooledRealtime`; workflows are created with `client.workflows.create()`, dependency results are read with `client.workflows.jobs.getDependencies()` and `client.jobs.get()`, the status of many jobs with `client.jobs.batchStatus()`, and the public schedule uses `client.schedules`. The job handlers follow `ctx.signal`, and on `SIGTERM` the workers finish their jobs and sign off before the connections are closed.

When deploying publicly:
- Use a **dedicated Spooled organization** for the demo.
- Keep the limits of `server/limits.mjs` below those of the plan.
- The live event stream (`GET /api/events`) is capped to `MAX_SSE_CLIENTS` (default 500) per process and `MAX_SSE_PER_IP` (default 30, because many visitors share one NAT address and each open tab holds a stream) per client IP; over the cap the server answers `503 sse_capacity` / `429 sse_per_ip_limit` with `Retry-After`. A visitor is an IPv4 address or an IPv6 `/64` network. Behind a proxy, name the header it always overwrites in `TRUSTED_CLIENT_IP_HEADER` (`cf-connecting-ip` for Cloudflare, `x-real-ip` for ingress-nginx); set `TRUST_PROXY=false` if visitors reach the port without a proxy, because anybody can send such a header. `sessionId` must be 8-64 URL-safe characters on `/api/forge` and `/api/jobs/batch` too (`400 invalid_session_id` otherwise).
- Keep `SPOOLED_API_KEY` server-side; the browser only calls SpriteForge endpoints.
- Every response carries `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, a `Permissions-Policy` and a `Content-Security-Policy` (this origin plus the Google Fonts stylesheet and the Cloudflare Web Analytics beacon a zone may inject; no inline script or style; no framing). `CONTENT_SECURITY_POLICY` replaces the policy (`off` sends none); see [DEPLOY.md](DEPLOY.md). HSTS is left to your proxy.

---

## Contributing

Contributions are welcome! Please read our [Contributing Guide](CONTRIBUTING.md) first.

```bash
# Fork the repo, then:
git checkout -b feature/my-feature
# Make changes
git commit -m "feat: add my feature"
git push origin feature/my-feature
# Open a PR
```

---

## License

Apache 2.0 © [Spooled Cloud](https://spooled.cloud)

---

<p align="center">
  Built with ⚡ by <a href="https://spooled.cloud">Spooled Cloud</a>
</p>
