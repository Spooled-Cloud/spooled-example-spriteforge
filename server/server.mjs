import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { SpooledClient, SpooledError, SpooledWorker } from "@spooled/sdk";

import {
  ANIMATIONS,
  generateFrame,
  getPaletteByName,
  PALETTES,
} from "./spriteforge.mjs";
import {
  addressKey,
  apiProblem,
  createSseLimiter,
  featureDisabledInfo,
  getClientIp as clientIpFrom,
  isInsideDir,
  normalizeSessionId,
  parseHeaderName,
  parseIntEnv,
  parseTrustProxy,
  resolveContentSecurityPolicy,
  resolveWorkerIdPrefix,
  securityHeaders,
  sessionIdProblem,
} from "./guards.mjs";
import { createForgeBook } from "./forges.mjs";
import { createBuckets, createForgeLimiter } from "./limits.mjs";
import { keepRealtime } from "./realtime.mjs";
import { syncSchedule } from "./schedule.mjs";
import {
  createErrorLogLimiter,
  missingWorkers,
  superviseWorker,
} from "./worker-supervisor.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const PACKAGE_JSON = JSON.parse(
  readFileSync(path.join(__dirname, "..", "package.json"), "utf8"),
);
const APP_VERSION = PACKAGE_JSON.version || "0.0.0-dev";

/** Treat empty / placeholder identity env as unset (compose defaults used to clobber image bake). */
function envIdentity(name) {
  const v = process.env[name];
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || s === "unknown" || s === "null" || s === "undefined") return null;
  return s;
}

const APP_COMMIT =
  envIdentity("SOURCE_COMMIT") ||
  envIdentity("GIT_COMMIT") ||
  envIdentity("CF_PAGES_COMMIT_SHA") ||
  "unknown";
const APP_IMAGE_DIGEST =
  envIdentity("IMAGE_DIGEST") || envIdentity("SOURCE_IMAGE_DIGEST") || null;

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);

const SPOOLED_API_KEY = process.env.SPOOLED_API_KEY;
if (!SPOOLED_API_KEY) {
  // eslint-disable-next-line no-console
  console.error("Missing required env var: SPOOLED_API_KEY");
  process.exit(1);
}

// /health turns 503 after this many failed API checks in a row
const HEALTH_CHECK_INTERVAL_MS = 30_000;
const MAX_HEALTH_CHECK_FAILURES = 3;

const SPOOLED_BASE_URL =
  process.env.SPOOLED_BASE_URL || "https://api.spooled.cloud";
const SPOOLED_WS_URL = process.env.SPOOLED_WS_URL || "wss://api.spooled.cloud";

const QUEUE_FRAMES = process.env.QUEUE_FRAMES || "spriteforge-frames";
const QUEUE_ASSEMBLE = process.env.QUEUE_ASSEMBLE || "spriteforge-assemble";
const QUEUE_PUBLIC = process.env.QUEUE_PUBLIC || "spriteforge-public";

const ENABLE_PUBLIC_SCHEDULE =
  (process.env.ENABLE_PUBLIC_SCHEDULE || "true").toLowerCase() === "true";
const PUBLIC_SCHEDULE = {
  name: process.env.PUBLIC_SCHEDULE_NAME || "spriteforge-public-sprite",
  description: "SpriteForge demo: generate a new public sprite periodically",
  cronExpression: process.env.PUBLIC_SCHEDULE_CRON || "0 * * * * *",
  timezone: process.env.PUBLIC_SCHEDULE_TIMEZONE || "UTC",
  queueName: QUEUE_PUBLIC,
  payloadTemplate: {
    kind: "publicSprite",
    animation: "dance",
    frameCount: 8,
    width: 24,
    height: 24,
  },
  maxRetries: 3,
  timeoutSeconds: 60,
};

const WORKER_CONCURRENCY_FRAMES = Number(
  process.env.WORKER_CONCURRENCY_FRAMES || 8,
);
const WORKER_CONCURRENCY_ASSEMBLE = Number(
  process.env.WORKER_CONCURRENCY_ASSEMBLE || 2,
);
const WORKER_CONCURRENCY_PUBLIC = Number(
  process.env.WORKER_CONCURRENCY_PUBLIC || 1,
);

// Whose address the per-visitor limits count. Behind a proxy it is in a header,
// and anybody can send a header, so name the one your proxy always overwrites:
// cf-connecting-ip for Cloudflare, x-real-ip for ingress-nginx. Without a name
// the usual headers count on connections from a private address only.
// TRUST_PROXY=false (0, no, off) ignores all headers: for a port that visitors
// reach directly.
const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);
const TRUSTED_CLIENT_IP_HEADER = parseHeaderName(
  process.env.TRUSTED_CLIENT_IP_HEADER,
);

// Live (SSE) connection caps: per process and per client IP. The per-IP cap is
// 30 rather than 10 because many visitors share one address (office / campus /
// carrier NAT) and every open tab holds a stream. Blank keeps the default.
const MAX_SSE_CLIENTS = parseIntEnv(process.env.MAX_SSE_CLIENTS, 500, 1);
const MAX_SSE_PER_IP = parseIntEnv(process.env.MAX_SSE_PER_IP, 30, 1);
const sseLimiter = createSseLimiter({
  maxClients: MAX_SSE_CLIENTS,
  maxPerIp: MAX_SSE_PER_IP,
});

// Sent on every response: X-Frame-Options DENY, nosniff, Referrer-Policy,
// Permissions-Policy and a Content-Security-Policy the bundled page satisfies
// (no inline script or style). CONTENT_SECURITY_POLICY replaces the policy;
// "off" sends none (for a proxy that sets its own). Blank keeps the default.
const SECURITY_HEADERS = securityHeaders(
  resolveContentSecurityPolicy(process.env.CONTENT_SECURITY_POLICY),
);

function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

// Stable worker ids make a restart an upsert instead of a second row against
// the plan worker cap. The default prefix is derived from the API key
// (spriteforge-<8 hex of sha256(key)>): before API 0.1.134 all organizations
// shared the ids, so a shared constant would have been taken. Run ONE
// replica per prefix (two processes sharing an id would share one worker row).
const WORKER_ID_PREFIX = resolveWorkerIdPrefix(
  process.env.WORKER_ID_PREFIX,
  SPOOLED_API_KEY,
);
// How long stop() lets running handlers finish (SDK >= 1.3.0 drains). Keep it
// under the platform's termination grace period: Kubernetes waits 30 s by
// default, Docker only 10 s, which is why the compose files set
// stop_grace_period: 30s on this service.
const WORKER_SHUTDOWN_TIMEOUT_MS = parseIntEnv(
  process.env.WORKER_SHUTDOWN_TIMEOUT_MS,
  20_000,
  0,
);

// Job retention: jobs expire after this duration (default 24 hours for demo)
const JOB_RETENTION_HOURS =
  clampNum(Number(process.env.JOB_RETENTION_HOURS || 24), 0, 24 * 365) || 24;

const MAX_BODY_BYTES = 256 * 1024;
const MAX_FRAMES = 12;

// What all visitors together may use (see limits.mjs). On a Starter plan, which
// allows 5 workflows at a time and 10,000 jobs a day, set 5 and 8000.
const forgeLimiter = createForgeLimiter({
  maxActive: parseIntEnv(process.env.MAX_ACTIVE_FORGES, 16, 1),
  // 260: a visitor's share has to hold one sprite of the largest size.
  jobsPerDay: parseIntEnv(process.env.MAX_FORGE_JOBS_PER_DAY, 50_000, 260),
});
// The page asks once a second while a sprite is in the making, and an office
// or a school shares one address.
const statusLimiter = createBuckets({ capacity: 60, perSec: 30 });

// A sprite takes seconds. One that is not done by then is cancelled.
const FORGE_DEADLINE_MS = 5 * 60 * 1000;
// Workflow names begin with this: how leftovers of an earlier run are found.
const WORKFLOW_NAME_PREFIX = "spriteforge-";

const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
// How long a page can still ask for a sprite that is done
const FORGE_MAX_AGE_MS = 60 * 60 * 1000;

// ---- In-memory session/event plumbing (demo-focused) ----

/** @type {Map<string, Set<import('node:http').ServerResponse>>} */
const sseClientsBySession = new Map();

let lastPublicSprite = null;

/** Set on SIGTERM / SIGINT: nothing new is started any more. */
let stopping = false;

// Stats for monitoring
const stats = {
  totalWorkflows: 0,
  totalJobs: 0,
  cleanedMappings: 0,
  cancelledLeftovers: 0,
  healthCheckFailures: 0,
  lastHealthCheckAt: null,
  lastHealthCheckStatus: "unknown",
  workers: {},
};

/** Ask the API whether it is there and takes our key. */
async function checkApi() {
  try {
    await client.queues.list();
    stats.lastHealthCheckStatus = "healthy";
    stats.healthCheckFailures = 0;
  } catch (err) {
    stats.healthCheckFailures++;
    // /health is public: the details are for the log.
    stats.lastHealthCheckStatus = [401, 403].includes(err?.statusCode)
      ? "key refused"
      : "unreachable";
    if (stats.healthCheckFailures === 1) {
      // eslint-disable-next-line no-console
      console.error("[health] the API check failed:", err?.message || err);
    }
  }
  stats.lastHealthCheckAt = nowIso();
}

async function keepCheckingApi() {
  while (!stopping) {
    await checkApi();
    await sleep(HEALTH_CHECK_INTERVAL_MS, undefined, { ref: false });
  }
}

/**
 * What an earlier run of this server or a visitor who left has not finished:
 * workflows nobody waits for are cancelled, and jobs that failed for good are
 * removed after the retention time. Jobs that are done stay until the plan's
 * retention removes them.
 */
async function cleanUpLeftovers() {
  for (const status of ["pending", "running"]) {
    for (let more = true; more && !stopping; ) {
      const page = await client.workflows.list({ status, limit: 100 });
      const left = page.filter(
        ({ id, name, createdAt }) =>
          name.startsWith(WORKFLOW_NAME_PREFIX) &&
          Date.now() - Date.parse(createdAt) > FORGE_DEADLINE_MS &&
          !forgeBook.knows(id),
      );
      let cancelled = 0;
      for (const { id } of left) {
        // One that ended in the meantime cannot be cancelled: go on.
        await client.workflows.cancel(id).then(() => cancelled++, () => {});
      }
      stats.cancelledLeftovers += cancelled;
      more = page.length === 100 && cancelled > 0;
    }
  }
  for (const queueName of [QUEUE_FRAMES, QUEUE_ASSEMBLE, QUEUE_PUBLIC]) {
    await client.jobs.dlq.purge({
      queueName,
      olderThan: new Date(Date.now() - JOB_RETENTION_HOURS * 60 * 60 * 1000),
      confirm: true,
    });
  }
}

/** Remove what is over, here and in Spooled. */
function cleanUp() {
  const forgotten = forgeBook.forget(FORGE_MAX_AGE_MS);
  forgeLimiter.sweep();
  statusLimiter.sweep();
  if (forgotten > 0) {
    stats.cleanedMappings += forgotten;
    // eslint-disable-next-line no-console
    console.log(`[cleanup] Forgot ${forgotten} jobs of finished sprites`);
  }
  cleanUpLeftovers().catch((err) => {
    // eslint-disable-next-line no-console
    console.warn("[cleanup] Could not clean up in Spooled:", err?.message || err);
  });
}

function nowIso() {
  return new Date().toISOString();
}

// A reader that does not read: its connection is closed instead of the events
// piling up in memory. A browser connects again by itself.
const MAX_SSE_BACKLOG_BYTES = 1024 * 1024;

function sseWrite(res, eventName, data) {
  if (res.writableLength > MAX_SSE_BACKLOG_BYTES) {
    res.destroy();
    return;
  }
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastSession(sessionId, eventName, data) {
  const set = sseClientsBySession.get(sessionId);
  if (!set) return;
  for (const res of set) {
    sseWrite(res, eventName, data);
  }
}

function broadcastAll(eventName, data) {
  for (const sessionId of sseClientsBySession.keys()) {
    broadcastSession(sessionId, eventName, data);
  }
}

/** The visitor as the limits count them: an IPv4 address or an IPv6 network. */
function visitorOf(req) {
  return addressKey(clientIpFrom(req, TRUST_PROXY, TRUSTED_CLIENT_IP_HEADER));
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("payload_too_large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid_json"), { statusCode: 400 });
  }
  // Handlers read fields off the body: null / arrays / scalars are not requests.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("invalid_json"), { statusCode: 400 });
  }
  return parsed;
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function sendText(
  res,
  statusCode,
  text,
  contentType = "text/plain; charset=utf-8",
) {
  res.writeHead(statusCode, { "Content-Type": contentType });
  res.end(text);
}

function sendNoCacheJson(res, statusCode, body) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function safeJoinPublic(relPath) {
  const safe = relPath.replace(/^\/+/, "");
  const full = path.join(PUBLIC_DIR, safe);
  if (!isInsideDir(PUBLIC_DIR, full)) {
    throw Object.assign(new Error("bad_path"), { statusCode: 400 });
  }
  return full;
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    case ".json":
      return "application/json; charset=utf-8";
    // Served with X-Content-Type-Options: nosniff, so say what these are.
    case ".webp":
      return "image/webp";
    case ".webmanifest":
      return "application/manifest+json; charset=utf-8";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".xml":
      return "application/xml; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

/** GET serves the file; HEAD answers the same status and headers, no body. */
function serveStatic(req, res, url) {
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;

  const filePath = safeJoinPublic(pathname);
  const stat = existsSync(filePath) ? statSync(filePath) : null;
  if (!stat || !stat.isFile()) {
    sendText(res, 404, "Not found");
    return;
  }

  // Disable caching for the demo to avoid stale JS/CSS when we iterate quickly.
  res.writeHead(200, {
    "Content-Type": contentTypeFor(filePath),
    "Content-Length": stat.size,
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  // A visitor who leaves in the middle must not leave the file open.
  pipeline(createReadStream(filePath), res, (err) => {
    if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      // eslint-disable-next-line no-console
      console.warn(`[http] ${url.pathname}:`, err.message);
    }
  });
}

// ---- Spooled wiring ----

const client = new SpooledClient({
  apiKey: SPOOLED_API_KEY,
  baseUrl: SPOOLED_BASE_URL,
  wsUrl: SPOOLED_WS_URL,
  debug: (msg, meta) => {
    if ((process.env.DEBUG || "").toLowerCase() === "true") {
      // eslint-disable-next-line no-console
      console.log(`[spooled] ${msg}`, meta ?? "");
    }
  },
});

const forgeBook = createForgeBook({ client, deadlineMs: FORGE_DEADLINE_MS });

function seededFloat(seed) {
  const h = crypto.createHash("sha256").update(seed).digest();
  // Use first 4 bytes as uint32
  const n = h.readUInt32BE(0);
  return n / 0xffffffff;
}

/** Supervisors of the three workers (stopped on SIGTERM/SIGINT). */
const supervisors = [];

/** Worker `error` events repeat every poll during an API outage: log few. */
const workerErrorLog = createErrorLogLimiter({ every: 100, summaryMs: 60_000 });

/**
 * Build one SpooledWorker. Called once per start attempt: a worker whose
 * start() failed refuses a second start, so every retry needs a new instance.
 * `workerId` undefined means "let the API generate one".
 */
function newWorker(name, { queueName, concurrency, leaseDuration }, handler, workerId) {
  const worker = new SpooledWorker(client, {
    queueName,
    ...(workerId ? { workerId } : {}),
    hostname: os.hostname(),
    shutdownTimeout: WORKER_SHUTDOWN_TIMEOUT_MS,
    concurrency,
    leaseDuration,
  });
  worker.process(handler);
  worker.on("error", ({ error }) => {
    // Why a start failed is what the supervisor logs.
    if (stats.workers[name] !== "running") return;
    for (const line of workerErrorLog.report(name, `error: ${error?.message || error}`)) {
      // eslint-disable-next-line no-console
      console.error(`[worker:${name}] ${line}`);
    }
  });
  return worker;
}

/**
 * Start one worker without taking the whole app down. A transient failure
 * (5xx, timeout, network) is retried in the background with backoff, a plan
 * limit (Free: 1 worker, 429 QUOTA_EXCEEDED) slowly, and a 409 on the stable
 * worker id falls back to a generated one. The returned promise settles after
 * the FIRST attempt, so the web UI comes up without waiting for retries;
 * /health and POST /api/forge report 503 until frames and assemble run.
 */
async function runWorker(name, options, handler) {
  if (stopping) return;
  const supervisor = superviseWorker({
    name,
    create: ({ useServerId }) =>
      newWorker(
        name,
        options,
        handler,
        useServerId ? undefined : `${WORKER_ID_PREFIX}-${name}`,
      ),
    onState: (state) => {
      // /health is public: the reason is in the log.
      stats.workers[name] = state.startsWith("failed") ? "failed" : state;
    },
  });
  supervisors.push(supervisor);
  await supervisor.ready;
}

async function startWorkers() {
  // Frames worker
  const framesHandler = async (ctx) => {
    const p = ctx.payload || {};
    const seed = String(p.seed || "seed");
    const paletteName = String(p.paletteName || "neon");
    const animation = String(p.animation || "walk");
    const frameIndex = Number(p.frameIndex || 0);
    const frameCount = Number(p.frameCount || 8);
    const width = Number(p.width || 24);
    const height = Number(p.height || 24);
    const sessionId = String(p.sessionId || "");

    const failChance = clampNum(Number(p.failChance || 0), 0, 0.9);
    const failSeed = `${ctx.jobId}|${seed}|${frameIndex}|attempt:${ctx.retryCount}`;

    // Simulate some variable work time (and make it deterministic). ctx.signal
    // ends it when the job is not this worker's any more: its lease was lost, it
    // took too long, or the server has to stop.
    const latency = 150 + Math.floor(seededFloat(`${failSeed}|lat`) * 850);
    await sleep(latency, undefined, { signal: ctx.signal });

    // Optional chaos mode: fail transiently to demonstrate retries
    if (failChance > 0 && ctx.retryCount < 2) {
      const roll = seededFloat(`${failSeed}|roll`);
      if (roll < failChance) {
        throw new Error(
          "SpriteForge glitch (transient) — demonstrating retries",
        );
      }
    }

    const frame = generateFrame({
      seed,
      paletteName,
      animation,
      frameIndex,
      frameCount,
      width,
      height,
    });
    return {
      kind: "frame",
      sessionId,
      seed,
      paletteName: frame.paletteName,
      animation,
      frameIndex,
      frameCount,
      width: frame.width,
      height: frame.height,
      palette: frame.palette,
      pixels: frame.pixels,
      generatedAt: nowIso(),
    };
  };

  await runWorker(
    "frames",
    {
      queueName: QUEUE_FRAMES,
      concurrency: clampInt(WORKER_CONCURRENCY_FRAMES, 1, 32),
      leaseDuration: 30,
    },
    framesHandler,
  );

  // Assemble worker: uses workflow dependencies to fetch all frame job results
  const assembleHandler = async (ctx) => {
    const p = ctx.payload || {};
    const sessionId = String(p.sessionId || "");
    const seed = String(p.seed || "seed");
    const paletteName = String(p.paletteName || "neon");
    const animation = String(p.animation || "walk");
    const frameCount = Number(p.frameCount || 8);
    const width = Number(p.width || 24);
    const height = Number(p.height || 24);

    // Find dependencies (frame jobs) by asking Spooled for this job's dependency graph.
    const deps = await client.workflows.jobs.getDependencies(ctx.jobId);
    const depJobIds = (deps.dependencies || []).map((d) => d.jobId);

    // Fetch results and order by payload.frameIndex
    const frames = [];
    for (const jobId of depJobIds) {
      const job = await client.jobs.get(jobId);
      // Result is serde_json::Value. Arrays are typeof "object" in JS, so a
      // JSON array (or a dict without pixels) used to pass this check and
      // assemble a sprite with undefined frames.
      if (
        !job.result ||
        typeof job.result !== "object" ||
        Array.isArray(job.result) ||
        !Array.isArray(job.result.pixels)
      ) {
        throw new Error(`Missing result for frame job: ${jobId}`);
      }
      frames.push({
        jobId,
        frameIndex: Number(job.payload?.frameIndex ?? 0),
        result: job.result,
      });
    }

    frames.sort((a, b) => a.frameIndex - b.frameIndex);

    const palette = getPaletteByName(paletteName).colors;
    const spriteFrames = frames.map((f) => f.result.pixels);

    const latency = 200 + Math.floor(seededFloat(`${ctx.jobId}|assemble`) * 350);
    await sleep(latency, undefined, { signal: ctx.signal });

    return {
      kind: "sprite",
      sessionId,
      seed,
      paletteName,
      animation,
      frameCount,
      width,
      height,
      palette,
      frames: spriteFrames,
      assembledAt: nowIso(),
    };
  };

  await runWorker(
    "assemble",
    {
      queueName: QUEUE_ASSEMBLE,
      concurrency: clampInt(WORKER_CONCURRENCY_ASSEMBLE, 1, 8),
      leaseDuration: 60,
    },
    assembleHandler,
  );

  // Public schedule worker: creates a full sprite in a single job
  const publicHandler = async (ctx) => {
    const p = ctx.payload || {};
    const animation = String(p.animation || "dance");
    const paletteName = String(
      p.paletteName ||
        PALETTES[Math.floor(seededFloat(`${ctx.jobId}|pal`) * PALETTES.length)]
          .name,
    );
    const frameCount = clampInt(Number(p.frameCount || 8), 2, 12);
    const width = clampInt(Number(p.width || 24), 16, 32);
    const height = clampInt(Number(p.height || 24), 16, 32);

    const seed = String(p.seed || `public:${ctx.jobId}`);
    const palette = getPaletteByName(paletteName).colors;
    const frames = [];
    for (let i = 0; i < frameCount; i++) {
      const frame = generateFrame({
        seed,
        paletteName,
        animation,
        frameIndex: i,
        frameCount,
        width,
        height,
      });
      frames.push(frame.pixels);
    }

    const latency = 250 + Math.floor(seededFloat(`${ctx.jobId}|public`) * 650);
    await sleep(latency, undefined, { signal: ctx.signal });

    return {
      kind: "publicSprite",
      seed,
      paletteName,
      animation,
      frameCount,
      width,
      height,
      palette,
      frames,
      generatedAt: nowIso(),
    };
  };

  await runWorker(
    "public",
    {
      queueName: QUEUE_PUBLIC,
      concurrency: clampInt(WORKER_CONCURRENCY_PUBLIC, 1, 4),
      leaseDuration: 60,
    },
    publicHandler,
  );

  const failed = Object.entries(stats.workers)
    .filter(([, state]) => state !== "running")
    .map(([name]) => name);
  // eslint-disable-next-line no-console
  console.log(
    `Workers: frames(${QUEUE_FRAMES}) assemble(${QUEUE_ASSEMBLE}) public(${QUEUE_PUBLIC})` +
      (failed.length
        ? ` -- NOT running yet: ${failed.join(", ")}; retrying in the background (see README "Plan requirements")`
        : " -- all running"),
  );
}

function clampInt(n, min, max) {
  const x = Number.isFinite(n) ? Math.floor(n) : min;
  return Math.max(min, Math.min(max, x));
}

function clampNum(n, min, max) {
  const x = Number.isFinite(n) ? n : min;
  return Math.max(min, Math.min(max, x));
}

async function handleRealtimeEvent(event) {
  const { type, data } = event;

  // The scheduled sprite is for everybody.
  if (type === "job.completed" && data.queueName === QUEUE_PUBLIC) {
    const result = data.result ?? (await client.jobs.get(data.jobId)).result;
    lastPublicSprite = { type, data: { ...data, result }, at: nowIso() };
    broadcastAll("public.sprite", lastPublicSprite);
    return;
  }

  // All other events go to the browser that started the job, if any. An
  // event tells what changed; the book adds what is known about the job.
  const job = await forgeBook.apply(event);
  if (!job) return;
  broadcastSession(job.sessionId, "spooled", {
    type,
    data: {
      ...data,
      status: job.status,
      retryCount: job.retryCount,
      ...(job.result ? { result: job.result } : {}),
    },
    meta: { key: job.key },
  });
}

/** Set the schedule up; after an outage or a limit, try again until it is. */
async function keepSchedule(delayMs = 5_000) {
  try {
    const done = await syncSchedule(client, PUBLIC_SCHEDULE, {
      enabled: ENABLE_PUBLIC_SCHEDULE,
    });
    // eslint-disable-next-line no-console
    console.log(`[schedule] "${PUBLIC_SCHEDULE.name}": ${done}`);
  } catch (err) {
    // A 4xx (plan limit, bad cron expression) does not clear within seconds.
    const wait = err?.statusCode >= 400 && err.statusCode < 500 ? 10 * 60_000 : delayMs;
    // eslint-disable-next-line no-console
    console.warn(
      `[schedule] could not set up "${PUBLIC_SCHEDULE.name}": ${err?.message || err} -- trying again in ${wait / 1000}s`,
    );
    setTimeout(() => keepSchedule(Math.min(delayMs * 2, 60_000)), wait);
  }
}

// ---- HTTP routes ----

function handleSse(req, res, url) {
  const slot = sseLimiter.acquire(visitorOf(req));
  if (!slot.ok) {
    res.writeHead(slot.status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": "15",
    });
    res.end(JSON.stringify({ error: slot.code, message: slot.message }));
    return;
  }
  const sseHeaders = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  };
  if (req.method === "HEAD") {
    // A probe answers like GET (same status, same headers) but opens no
    // stream: give the slot back and send no body (and no keep-alive, the
    // connection is not a stream).
    slot.release();
    res.writeHead(200, sseHeaders);
    res.end();
    return;
  }
  const sessionId = normalizeSessionId(
    url.searchParams.get("sessionId"),
    () => crypto.randomUUID(),
  );

  res.writeHead(200, { ...sseHeaders, Connection: "keep-alive" });

  // Register
  if (!sseClientsBySession.has(sessionId))
    sseClientsBySession.set(sessionId, new Set());
  sseClientsBySession.get(sessionId).add(res);

  // Hello event with config + palette list + last public sprite
  sseWrite(res, "hello", {
    sessionId,
    serverTime: nowIso(),
    queues: {
      frames: QUEUE_FRAMES,
      assemble: QUEUE_ASSEMBLE,
      public: QUEUE_PUBLIC,
    },
    palettes: PALETTES.map((p) => ({ name: p.name, colors: p.colors })),
    lastPublicSprite,
  });

  const heartbeat = setInterval(() => {
    sseWrite(res, "ping", { t: Date.now() });
  }, 15000);

  req.on("close", () => {
    slot.release();
    clearInterval(heartbeat);
    const set = sseClientsBySession.get(sessionId);
    if (set) {
      set.delete(res);
      if (set.size === 0) sseClientsBySession.delete(sessionId);
    }
  });
}

/** The sprite a visitor asks for. It is copied into every job, so nothing else gets in. */
function forgeParams(body) {
  for (const name of [
    "seed",
    "paletteName",
    "animation",
    "frameCount",
    "width",
    "height",
    "failChance",
  ]) {
    if (!["undefined", "string", "number"].includes(typeof (body[name] ?? undefined))) {
      return { problem: `${name} must be a text or a number` };
    }
  }
  const paletteName = body.paletteName || "neon";
  if (!PALETTES.some((p) => p.name === paletteName)) {
    return {
      problem: `paletteName must be one of ${PALETTES.map((p) => p.name).join(", ")}`,
    };
  }
  const animation = body.animation || "walk";
  if (!ANIMATIONS.includes(animation)) {
    return { problem: `animation must be one of ${ANIMATIONS.join(", ")}` };
  }
  const seed = String(body.seed || "")
    // eslint-disable-next-line no-control-regex -- the API stores no NUL
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, 64)
    .toWellFormed();
  return {
    params: {
      seed: seed || crypto.randomUUID().slice(0, 8),
      paletteName,
      animation,
      frameCount: clampInt(Number(body.frameCount || 8), 2, MAX_FRAMES),
      width: clampInt(Number(body.width || 24), 16, 32),
      height: clampInt(Number(body.height || 24), 16, 32),
      // The slider of the page ends at 50 %.
      failChance: clampNum(Number(body.failChance || 0), 0, 0.5),
    },
  };
}

/** Whether `created` is what the API answers when it has created a workflow. */
function isWorkflow(created) {
  return (
    typeof created?.workflowId === "string" &&
    created.workflowId !== "" &&
    Array.isArray(created.jobIds) &&
    created.jobIds.length > 0 &&
    created.jobIds.every((job) => typeof job?.jobId === "string" && typeof job.key === "string")
  );
}

async function handleForge(req, res) {
  const visitor = visitorOf(req);
  const body = await readJson(req);
  const sessionProblem = sessionIdProblem(body.sessionId);
  if (sessionProblem) {
    sendJson(res, 400, { error: sessionProblem });
    return;
  }
  const sessionId = body.sessionId;

  if (stopping) {
    sendJson(
      res,
      503,
      { error: "restarting", message: "The demo server is restarting. Try again in a few seconds." },
      { "Retry-After": "10", "Cache-Control": "no-store" },
    );
    return;
  }

  // No point creating a workflow nobody will run: while the frames or the
  // assemble worker is not registered (API outage, plan limit) the jobs would
  // sit pending and the browser would wait on them forever.
  const workersDown = missingWorkers(stats.workers);
  if (workersDown.length > 0) {
    sendJson(
      res,
      503,
      {
        error: "workers_unavailable",
        message:
          `Forge is paused: the ${workersDown.join(" and ")} worker${workersDown.length > 1 ? "s are" : " is"} not running, so new sprites cannot be built. ` +
          (workersDown.some((n) => stats.workers[n] === "quota_exceeded")
            ? "The Spooled plan's worker limit is reached (see the README, Plan requirements). "
            : "") +
          "The server keeps retrying; try again in a minute (see /health).",
        missingWorkers: workersDown,
      },
      { "Retry-After": "15", "Cache-Control": "no-store" },
    );
    return;
  }

  const { problem, params } = forgeParams(body);
  if (problem) {
    sendJson(res, 400, { error: "invalid_request", message: problem });
    return;
  }
  const { seed, paletteName, animation, frameCount, width, height, failChance } =
    params;

  const place = forgeLimiter.admit(visitor, frameCount + 1);
  if (!place.ok) {
    sendJson(
      res,
      place.status,
      { error: place.code, message: place.message },
      { "Retry-After": String(place.retryAfter), "Cache-Control": "no-store" },
    );
    return;
  }
  const { priority } = place;

  // Calculate expiration time for jobs (demo jobs should auto-cleanup)
  const expiresAt = new Date(
    Date.now() + JOB_RETENTION_HOURS * 60 * 60 * 1000,
  ).toISOString();

  const jobs = [];
  for (let i = 0; i < frameCount; i++) {
    jobs.push({
      key: `frame-${i}`,
      queueName: QUEUE_FRAMES,
      payload: {
        kind: "frame",
        sessionId,
        seed,
        paletteName,
        animation,
        frameIndex: i,
        frameCount,
        width,
        height,
        failChance,
      },
      priority,
      maxRetries: 5,
      timeoutSeconds: 30,
      expiresAt,
    });
  }

  jobs.push({
    key: "assemble",
    queueName: QUEUE_ASSEMBLE,
    dependsOn: jobs.filter((j) => j.key.startsWith("frame-")).map((j) => j.key),
    payload: {
      kind: "assemble",
      sessionId,
      seed,
      paletteName,
      animation,
      frameCount,
      width,
      height,
    },
    priority,
    maxRetries: 5,
    timeoutSeconds: 60,
    expiresAt,
  });

  const workflowName = `${WORKFLOW_NAME_PREFIX}${sessionId}-${seed}`
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .slice(0, 120);

  let created;
  try {
    created = await client.workflows.create({
      name: workflowName,
      jobs,
      metadata: {
        demo: "spriteforge",
        sessionId,
        seed,
      },
    });
    // A web page with status 200 comes from a proxy: nothing was created.
    if (!isWorkflow(created)) {
      throw new SpooledError("The answer names no workflow and no jobs", 200, "INVALID_RESPONSE");
    }
    forgeBook.add(created, { sessionId, release: place.release });
  } catch (err) {
    place.release({ unused: true });
    throw err;
  }

  // Update stats
  stats.totalWorkflows++;
  stats.totalJobs += created.jobIds.length;

  sendJson(res, 200, {
    workflowId: created.workflowId,
    jobIds: created.jobIds,
  });
}

async function handleJobsBatch(req, res) {
  const visitor = visitorOf(req);
  if (!statusLimiter.take(visitor)) {
    sendJson(
      res,
      429,
      { error: "rate_limited", message: "Too many status requests" },
      { "Retry-After": "1", "Cache-Control": "no-store" },
    );
    return;
  }

  const body = await readJson(req);
  const sessionProblem = sessionIdProblem(body.sessionId);
  if (sessionProblem) {
    sendNoCacheJson(res, 400, { error: sessionProblem });
    return;
  }
  // Only jobs of this session: nobody can look at the jobs of somebody else.
  const ids = Array.isArray(body.jobIds) ? body.jobIds.slice(0, 50) : [];
  sendNoCacheJson(res, 200, {
    jobs: forgeBook.view(body.sessionId, ids, {
      includeResult: Boolean(body.includeResult),
    }),
  });
}

const REQUEST_PROBLEMS = {
  payload_too_large: "The request is too large",
  invalid_json: "The request body must be a JSON object",
  bad_path: "Bad request",
};

/** What a visitor is told about an error. The details are for the log only. */
function problemOf(error) {
  const own = REQUEST_PROBLEMS[error?.message];
  if (own) {
    return { status: error.statusCode, error: error.message, message: own };
  }
  if (error?.isQuota) {
    return {
      status: 429,
      error: "plan_limit",
      message: "The demo has reached a limit of its Spooled plan. Try again in a few minutes.",
      retryAfter: 60,
    };
  }
  if (error?.statusCode === 429) {
    return {
      status: 503,
      error: "busy",
      message: "The demo is busy. Try again in a few seconds.",
      retryAfter: 5,
    };
  }
  if (error instanceof SpooledError) {
    return {
      status: 503,
      error: "api_unavailable",
      message: "The demo cannot reach Spooled right now. It keeps trying: forge again in a minute.",
      retryAfter: 30,
    };
  }
  return {
    status: 500,
    error: "internal_error",
    message: "Something went wrong on the demo server",
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const method = req.method || "GET";
    applySecurityHeaders(res);
    const url = URL.parse(req.url ?? "/", "http://localhost");
    if (!url) {
      sendText(res, 400, "Bad request");
      return;
    }
    // HEAD is GET without a body (monitors, link checkers and load balancers
    // probe with it); Node drops the body of a HEAD response by itself.
    const isRead = method === "GET" || method === "HEAD";

    // For the probes of an orchestrator: this process answers. An outage of the
    // API is no reason to restart it or to take the page away from visitors.
    if (isRead && url.pathname === "/livez") {
      sendText(res, 200, "ok");
      return;
    }

    if (isRead && url.pathname === "/health") {
      // Healthy = the API answers AND the workers a Forge needs (frames,
      // assemble) are registered; otherwise 503 so that monitors see the app
      // cannot do its job (the UI itself still serves).
      const workersDown = missingWorkers(stats.workers);
      const isHealthy =
        stats.healthCheckFailures < MAX_HEALTH_CHECK_FAILURES &&
        workersDown.length === 0;

      sendJson(res, isHealthy ? 200 : 503, {
        ok: isHealthy,
        at: nowIso(),
        app: {
          name: PACKAGE_JSON.name || "spooled-example-spriteforge",
          version: APP_VERSION,
          commit: APP_COMMIT,
          imageDigest: APP_IMAGE_DIGEST,
        },
        api: {
          status: stats.lastHealthCheckStatus,
          lastCheckAt: stats.lastHealthCheckAt,
          consecutiveFailures: stats.healthCheckFailures,
          circuitBreakerState: client.getCircuitBreakerStats().state,
        },
        workers: stats.workers,
        missingWorkers: workersDown,
        sse: sseLimiter.stats(),
        stats: {
          activeSessions: sseClientsBySession.size,
          activeForges: forgeLimiter.stats().active,
          maxActiveForges: forgeLimiter.stats().maxActive,
          trackedJobs: forgeBook.stats().jobs,
          trackedWorkflows: forgeBook.stats().workflows,
          totalWorkflows: stats.totalWorkflows,
          totalJobs: stats.totalJobs,
          cleanedMappings: stats.cleanedMappings,
          cancelledLeftovers: stats.cancelledLeftovers,
        },
      });
      return;
    }

    const api = [
      [isRead, "/api/events", handleSse],
      [method === "POST", "/api/forge", handleForge],
      [method === "POST", "/api/jobs/batch", handleJobsBatch],
    ].find(([fits, path]) => fits && path === url.pathname);
    if (api) {
      const problem = apiProblem(method, req.headers);
      if (problem) {
        const { status, ...body } = problem;
        sendJson(res, status, body);
        return;
      }
      await api[2](req, res, url);
      return;
    }

    // Static UI
    if (isRead) {
      serveStatic(req, res, url);
      return;
    }

    sendText(res, 404, "Not found");
  } catch (error) {
    // The plan does not include this feature (Free + workflows): say so
    // instead of the SDK's UNKNOWN_ERROR.
    const disabled = featureDisabledInfo(error);
    if (disabled) {
      sendJson(res, 403, {
        error: "feature_disabled",
        message: disabled.message,
        feature: disabled.feature,
        plan: disabled.plan,
      });
      return;
    }

    const { status, retryAfter, ...body } = problemOf(error);
    if (status >= 500) {
      // eslint-disable-next-line no-console
      console.error(`[http] ${req.method} ${body.error}:`, error?.message || error);
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, status, body, retryAfter ? { "Retry-After": String(retryAfter) } : {});
  }
});

// ---- shutdown ----

/** @type {{ stop: () => void } | null} */
let realtime = null;

/**
 * Finish what is running, then leave: the workers stop claiming, let their jobs
 * end (up to WORKER_SHUTDOWN_TIMEOUT_MS) and sign off, while the pages that
 * wait for a sprite are still answered. Then the connections are closed.
 */
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  // eslint-disable-next-line no-console
  console.log(`[shutdown] ${signal}: finishing the running jobs`);
  // An API that does not answer must not hold this up until SIGKILL.
  setTimeout(() => process.exit(1), WORKER_SHUTDOWN_TIMEOUT_MS + 5_000).unref();

  await Promise.allSettled(supervisors.map((s) => s.stop()));
  realtime?.stop();
  forgeBook.stop();
  client.close();
  server.close();
  server.closeAllConnections();
  // eslint-disable-next-line no-console
  console.log("[shutdown] done");
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// ---- bootstrap ----

(async function main() {
  // eslint-disable-next-line no-console
  console.log(
    "═══════════════════════════════════════════════════════════════",
  );
  // eslint-disable-next-line no-console
  console.log("  SpriteForge — Spooled Cloud Demo");
  // eslint-disable-next-line no-console
  console.log(
    "═══════════════════════════════════════════════════════════════",
  );
  // eslint-disable-next-line no-console
  console.log(`  API: ${SPOOLED_BASE_URL}`);
  // eslint-disable-next-line no-console
  console.log(`  Job retention: ${JOB_RETENTION_HOURS} hours`);
  // eslint-disable-next-line no-console
  console.log(
    "───────────────────────────────────────────────────────────────",
  );

  server.listen(PORT, HOST, () => {
    // eslint-disable-next-line no-console
    console.log(
      "───────────────────────────────────────────────────────────────",
    );
    // eslint-disable-next-line no-console
    console.log(`✓ Server listening on http://${HOST}:${PORT}`);
    // eslint-disable-next-line no-console
    console.log(
      "═══════════════════════════════════════════════════════════════",
    );
  });

  cleanUp();
  setInterval(cleanUp, CLEANUP_INTERVAL_MS);

  void keepCheckingApi();
  void keepSchedule();
  realtime = keepRealtime({
    client,
    onEvent: handleRealtimeEvent,
    onState: (state) => broadcastAll("server.realtime", { state, at: nowIso() }),
  });
  await startWorkers();
})().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("Fatal error during startup:", err);
  process.exit(1);
});
