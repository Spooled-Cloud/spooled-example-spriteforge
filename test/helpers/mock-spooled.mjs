// A small in-process stand-in for the Spooled API: just enough for SpriteForge
// to register workers, create a workflow, run its jobs and hear about them.
// Answers and events have the shape a real backend sent for the same calls.
// Test-only; never talks to a real Spooled deployment.
import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";

const FINISHED = ["completed", "deadletter", "cancelled"];

/** JSONB gives the keys of an object back in another order than they came in. */
function sortKeys(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
}

/**
 * options:
 *  - mode: "ok" | "free_workflow" (POST /workflows answers 403 feature_disabled
 *    without a `code`, like older API builds) | "quota_workers" (only the first
 *    worker registers, the rest get 429 QUOTA_EXCEEDED)
 *  - failRegisters: the first N register calls answer 503
 *  - conflictWorkerIds: a register with one of the stable ids answers 409
 *  - schedules: the schedules that are there from the start
 *  - refuseKey: every answer is 401
 *  - port: listen here instead of on a free port
 *  - registerMs: how long a worker registration takes
 *  - slowDeregister: the worker ("frames") whose sign-off takes 1.5 s
 *  - eventsWithoutResult: job.completed does not carry the result (older API)
 *
 * What a test can change while it runs, in `state`:
 *  - down: every answer is 503
 *  - hold: a claim gets no jobs
 *  - silent: no realtime events
 *  - retryMs: how long a failed job waits for its next attempt
 *  - quota: creating a workflow answers 429 QUOTA_EXCEEDED
 *  - created: creating a workflow creates none and answers 200 with this text
 */
export async function startMockSpooled(options = {}) {
  const state = {
    mode: options.mode || "ok",
    failRegisters: options.failRegisters || 0,
    conflictWorkerIds: Boolean(options.conflictWorkerIds),
    down: false,
    hold: false,
    quota: false,
    created: null,
    silent: false,
    retryMs: 50,
  };
  const schedules = new Map((options.schedules || []).map((s) => [s.id, s]));
  const workflows = new Map();
  const purges = [];
  const jobs = new Map();
  const registers = [];
  const calls = [];
  const sockets = new Set();
  /** Send an event to every connected client, as the backend writes it. */
  const publish = (type, data) => {
    if (state.silent) return;
    const text = JSON.stringify({ type, data: { ...data, timestamp: new Date().toISOString() } });
    for (const s of sockets) s.send(text);
  };
  const statusOf = (wf) => {
    if (wf.cancelled) return "cancelled";
    const all = wf.jobs.map((id) => jobs.get(id).status);
    if (all.every((s) => FINISHED.includes(s))) return "completed";
    return all.every((s) => s === "pending") ? "pending" : "running";
  };

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const u = req.url.split("?")[0];
      let b = {};
      try {
        b = body ? JSON.parse(body) : {};
      } catch {
        // not JSON: leave empty
      }
      calls.push(`${req.method} ${u}`);
      const json = (code, obj) => {
        const t = JSON.stringify(obj);
        res.writeHead(code, { "content-type": "application/json" });
        res.end(t);
      };
      let m;
      if (options.refuseKey) return json(401, { code: "UNAUTHORIZED", message: "Invalid API key sp_test" });
      if (state.down) return json(503, { code: "SERVICE_UNAVAILABLE", message: "maintenance" });

      if (u === "/api/v1/workers/register") {
        registers.push({ queue: b.queue_name, workerId: b.worker_id ?? null });
        if (options.registerMs) await new Promise((r) => setTimeout(r, options.registerMs));
        if (registers.length <= state.failRegisters) {
          return json(503, { code: "SERVICE_UNAVAILABLE", message: "maintenance" });
        }
        if (state.conflictWorkerIds && b.worker_id?.startsWith("spriteforge-")) {
          return json(409, {
            code: "CONFLICT",
            message:
              "This worker_id cannot be used: register with a different worker_id, or omit it to get a generated one",
          });
        }
        if (state.mode === "quota_workers" && registers.length > 1) {
          return json(429, {
            error: "limit_exceeded",
            code: "QUOTA_EXCEEDED",
            message: "workers limit reached (1/1)",
          });
        }
        return json(201, {
          id: b.worker_id || `generated-${registers.length}`,
          queue_name: b.queue_name,
          lease_duration_secs: 30,
          heartbeat_interval_secs: 10,
        });
      }
      if (/\/workers\/.*\/(heartbeat|deregister)$/.test(u)) {
        if (options.slowDeregister && u.endsWith(`${options.slowDeregister}/deregister`)) {
          await new Promise((r) => setTimeout(r, 1500));
        }
        res.writeHead(204);
        return res.end();
      }
      if (u === "/api/v1/queues") return json(200, []);
      if (u === "/api/v1/schedules" && req.method === "GET") return json(200, [...schedules.values()]);
      if (u === "/api/v1/schedules" && req.method === "POST") {
        const s = { id: crypto.randomUUID(), is_active: true, next_run_at: null, ...sortKeys(b) };
        schedules.set(s.id, s);
        return json(201, s);
      }
      if ((m = /^\/api\/v1\/schedules\/([^/]+)$/.exec(u))) {
        const s = schedules.get(m[1]);
        if (!s) return json(404, { code: "NOT_FOUND", message: "no such schedule" });
        if (req.method === "PUT") Object.assign(s, sortKeys(b));
        if (req.method === "DELETE") schedules.delete(s.id);
        return json(200, s);
      }
      if (u === "/api/v1/jobs/dlq/purge") {
        purges.push(b);
        return json(200, { purged_count: 0 });
      }
      if (u === "/api/v1/workflows" && req.method === "GET") {
        const status = new URL(req.url, "http://x").searchParams.get("status");
        const list = [...workflows.values()].filter((w) => statusOf(w) === status);
        return json(200, list.slice(0, 100).map((w) => ({ id: w.id, name: w.name, status, created_at: w.createdAt })));
      }
      if ((m = /^\/api\/v1\/workflows\/([^/]+)\/cancel$/.exec(u))) {
        const w = workflows.get(m[1]);
        w.cancelled = true;
        for (const id of w.jobs) {
          const j = jobs.get(id);
          if (["pending", "scheduled"].includes(j.status)) j.status = "cancelled";
        }
        return json(200, { id: w.id, name: w.name, status: "cancelled" });
      }
      if (u === "/api/v1/jobs/status") {
        const ids = new URL(req.url, "http://x").searchParams.get("ids").split(",");
        return json(200, ids.filter((id) => jobs.has(id)).map((id) => {
          const j = jobs.get(id);
          return { id, status: j.status, queue_name: j.queue_name, retry_count: j.retry_count, completed_at: null };
        }));
      }
      if (u === "/api/v1/auth/login") {
        return json(200, { access_token: "a.b.c", refresh_token: "r", expires_in: 86400, token_type: "Bearer" });
      }
      if (u === "/api/v1/workflows" && req.method === "POST") {
        if (state.mode === "free_workflow") {
          return json(403, {
            error: "feature_disabled",
            message: "workflows is not available on the Free plan. Upgrade to unlock this feature.",
            feature: "workflows",
            plan: "free",
            upgrade_to: "starter",
          });
        }
        if (state.created !== null) {
          res.writeHead(200, { "content-type": state.created.startsWith("<") ? "text/html" : "application/json" });
          return res.end(state.created);
        }
        if (state.quota) {
          return json(429, { error: "limit_exceeded", code: "QUOTA_EXCEEDED", message: "workflows limit reached (5/5)" });
        }
        const idByKey = {};
        for (const j of b.jobs) idByKey[j.key] = crypto.randomUUID();
        for (const j of b.jobs) {
          jobs.set(idByKey[j.key], {
            id: idByKey[j.key],
            key: j.key,
            queue_name: j.queue_name,
            payload: j.payload,
            priority: j.priority ?? 0,
            at: 0,
            status: "pending",
            retry_count: 0,
            max_retries: j.max_retries ?? 3,
            timeout_seconds: j.timeout_seconds ?? 30,
            deps: (j.depends_on || []).map((k) => idByKey[k]),
            result: null,
            lease_id: null,
          });
        }
        const wf = { id: crypto.randomUUID(), name: b.name, createdAt: new Date().toISOString(), jobs: Object.values(idByKey) };
        workflows.set(wf.id, wf);
        return json(201, {
          workflow_id: wf.id,
          job_ids: b.jobs.map((j) => ({ key: j.key, job_id: idByKey[j.key] })),
        });
      }
      if (u === "/api/v1/jobs/claim") {
        const out = [];
        const queue = state.hold ? [] : [...jobs.values()].sort((x, y) => y.priority - x.priority);
        for (const j of queue) {
          if (out.length >= (b.limit || 1)) break;
          if (j.queue_name !== b.queue_name || !["pending", "scheduled"].includes(j.status)) continue;
          if (j.at > Date.now()) continue;
          if (!j.deps.every((d) => jobs.get(d).status === "completed")) continue;
          j.status = "processing";
          j.lease_id = crypto.randomUUID();
          out.push({
            id: j.id,
            queue_name: j.queue_name,
            payload: j.payload,
            retry_count: j.retry_count,
            max_retries: j.max_retries,
            timeout_seconds: j.timeout_seconds,
            lease_id: j.lease_id,
          });
        }
        return json(200, { jobs: out });
      }
      if ((m = /^\/api\/v1\/jobs\/([^/]+)\/complete$/.exec(u))) {
        const j = jobs.get(m[1]);
        j.status = "completed";
        j.result = b.result;
        publish("JobCompleted", {
          job_id: j.id,
          queue_name: j.queue_name,
          duration_ms: 1,
          ...(options.eventsWithoutResult ? {} : { result: j.result }),
        });
        return json(200, { success: true });
      }
      if ((m = /^\/api\/v1\/jobs\/([^/]+)\/fail$/.exec(u))) {
        const j = jobs.get(m[1]);
        const last = j.retry_count >= j.max_retries;
        if (!last) j.retry_count++;
        j.status = last ? "deadletter" : "scheduled";
        j.at = Date.now() + state.retryMs;
        const about = { job_id: j.id, queue_name: j.queue_name };
        publish("JobStatusChange", { ...about, old_status: "processing", new_status: j.status });
        publish("JobFailed", { ...about, error: b.error, retry_count: j.retry_count });
        if (last) for (const d of jobs.values()) if (d.deps.includes(j.id)) d.status = "cancelled";
        return json(200, { success: true });
      }
      if ((m = /^\/api\/v1\/jobs\/([^/]+)\/dependencies$/.exec(u))) {
        const j = jobs.get(m[1]);
        return json(200, {
          job_id: j.id,
          dependencies: j.deps.map((d) => ({
            job_id: d,
            queue_name: jobs.get(d).queue_name,
            status: jobs.get(d).status,
          })),
          dependents: [],
          dependencies_met: true,
        });
      }
      if ((m = /^\/api\/v1\/jobs\/([^/]+)$/.exec(u))) {
        const j = jobs.get(m[1]);
        if (!j) return json(404, { code: "NOT_FOUND", message: "no such job" });
        return json(200, {
          id: j.id,
          queue_name: j.queue_name,
          status: j.status,
          payload: j.payload,
          result: j.result,
          retry_count: j.retry_count,
          max_retries: j.max_retries,
        });
      }
      json(404, { code: "NOT_FOUND", message: `no ${u}` });
    });
  });

  const wss = new WebSocketServer({ server, path: "/api/v1/ws" });
  wss.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(options.port || 0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    state,
    registers,
    calls,
    jobs,
    workflows,
    schedules,
    purges,
    sockets,
    publish,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.terminate();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
