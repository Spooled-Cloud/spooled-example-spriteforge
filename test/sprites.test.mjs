import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createForgeBook } from "../server/forges.mjs";
import { startApp, waitUntil } from "./helpers/app.mjs";
import { startMockSpooled } from "./helpers/mock-spooled.mjs";

let mock;
let app;
const stoppers = [];
async function boot(mockOptions = {}, env = {}) {
  const m = await startMockSpooled(mockOptions);
  const a = await startApp(m.url, env);
  stoppers.push(() => a.stop(), () => m.close());
  await waitUntil(async () => (await a.health()).status === 200);
  await waitUntil(() => m.sockets.size === 1, { every: 20 });
  return { mock: m, app: a };
}
before(async () => {
  ({ mock, app } = await boot());
});
beforeEach(() => Object.assign(mock.state, { down: false, hold: false, quota: false, created: null, silent: false }));
after(async () => {
  for (const stop of stoppers) await stop();
});

/** A browser: a session, an address, the event stream and the two calls of the page. */
let visitors = 0;
async function visitor({ on = app, address = `192.0.2.${++visitors}` } = {}) {
  const sessionId = crypto.randomUUID();
  const headers = { "content-type": "application/json", "cf-connecting-ip": address };
  const events = [];
  const stream = new AbortController();
  const res = await fetch(`${on.base}/api/events?sessionId=${sessionId}`, { headers, signal: stream.signal });
  (async () => {
    let text = "";
    for await (const chunk of res.body) {
      text += Buffer.from(chunk).toString();
      const parts = text.split("\n\n");
      text = parts.pop();
      for (const part of parts) {
        const [, name, data] = /^event: (.*)\ndata: (.*)$/s.exec(part);
        if (name === "spooled") events.push(JSON.parse(data));
      }
    }
  })().catch(() => {});
  stoppers.unshift(() => stream.abort());
  const post = async (route, body) => {
    const r = await fetch(on.base + route, { method: "POST", headers, body: JSON.stringify({ sessionId, ...body }) });
    return { status: r.status, retryAfter: Number(r.headers.get("retry-after")), body: await r.json() };
  };
  const v = {
    sessionId,
    events,
    forge: async (options = {}) => {
      const r = await post("/api/forge", { frameCount: 3, ...options });
      if (r.status === 200) v.jobs = r.body.jobIds;
      return r;
    },
    status: async (ids = v.jobs.map((j) => j.jobId)) =>
      (await post("/api/jobs/batch", { jobIds: ids, includeResult: true })).body.jobs,
    sprite: () =>
      waitUntil(async () => (await v.status()).find((j) => j.result?.kind === "sprite")?.result, { ms: 10_000, every: 50 }),
  };
  return v;
}
const count = (what) => mock.calls.filter((c) => what.test(c)).length;
const allDone = () => waitUntil(async () => (await app.health()).body.stats.activeForges === 0, { every: 100 });

test("live events: a retry, a last failure and a result arrive as what they are", async () => {
  mock.state.hold = true;
  const v = await visitor();
  await v.forge();
  const [frame, other, , assemble] = v.jobs;
  const about = (job) => ({ job_id: job.jobId, queue_name: "spriteforge-frames" });
  mock.publish("JobStatusChange", { ...about(frame), old_status: "processing", new_status: "scheduled" });
  mock.publish("JobFailed", { ...about(frame), error: "glitch", retry_count: 1 });
  mock.publish("JobStatusChange", { ...about(other), old_status: "processing", new_status: "deadletter" });
  mock.publish("JobFailed", { ...about(other), error: "over", retry_count: 5 });
  mock.publish("JobCompleted", { ...about(assemble), result: { kind: "sprite" } });
  await waitUntil(() => v.events.length === 5, { every: 20 });
  assert.deepEqual(
    v.events.map((e) => [e.type, e.meta.key, e.data.status, e.data.retryCount, e.data.newStatus]),
    [
      ["job.status_changed", "frame-0", "scheduled", 0, "scheduled"],
      ["job.failed", "frame-0", "scheduled", 1, undefined],
      ["job.status_changed", "frame-1", "deadletter", 0, "deadletter"],
      ["job.failed", "frame-1", "deadletter", 5, undefined],
      ["job.completed", "assemble", "completed", 0, undefined],
    ],
  );
  assert.equal(v.events[1].data.error, "glitch");
  assert.deepEqual(v.events[4].data.result, { kind: "sprite" });
});

test("nobody sees the jobs of another session, neither by asking nor live", async () => {
  const mine = await visitor();
  const other = await visitor();
  assert.equal((await mine.forge()).status, 200);
  await mine.sprite();
  assert.deepEqual(await other.status(mine.jobs.map((j) => j.jobId)), []);
  assert.ok(mine.events.length >= 4, `${mine.events.length} events`);
  assert.equal(other.events.length, 0);
});

test("however often pages ask, the API is asked once a second for all of them", async () => {
  mock.state.hold = true;
  const v = await visitor();
  await v.forge();
  await new Promise((r) => setTimeout(r, 300));
  const calls = count(/^GET \/api\/v1\/jobs\//);
  const ids = Array(50).fill(v.jobs[0].jobId);
  const until = Date.now() + 2000;
  let asked = 0;
  while (Date.now() < until) {
    const jobs = await v.status(ids);
    assert.equal(jobs.length, 1, "each job once");
    asked++;
    await new Promise((r) => setTimeout(r, 40));
  }
  const made = count(/^GET \/api\/v1\/jobs\//) - calls;
  assert.ok(asked > 20 && made <= 3, `${made} calls to the API for ${asked} from the page`);

  mock.state.hold = false;
  await v.sprite();
  await allDone();
  const done = count(/^GET \/api\/v1\/jobs\//);
  for (let i = 0; i < 20; i++) await v.status();
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(count(/^GET \/api\/v1\/jobs\//), done, "a finished sprite is not asked for again");
});

test("a sprite arrives when no event does, and when events carry no result", async () => {
  mock.state.silent = true;
  const v = await visitor();
  await v.forge();
  assert.equal((await v.sprite()).frames.length, 3);
  assert.equal(v.events.length, 0);

  const older = await boot({ eventsWithoutResult: true });
  const w = await visitor({ on: older.app });
  await w.forge();
  await waitUntil(() => w.events.find((e) => e.data.result?.kind === "sprite"), { every: 50 });
});

test("one visitor who forges without a pause leaves room, and others go first", async () => {
  await allDone();
  mock.state.hold = true;
  const loop = await visitor();
  const answers = [];
  for (let i = 0; i < 12; i++) {
    answers.push(await loop.forge({ frameCount: 12 }));
    await new Promise((r) => setTimeout(r, i < 5 ? 0 : 1000));
  }
  assert.equal(answers.filter((r) => r.status === 200).length, 8);
  const refused = answers.at(-1);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, "busy");
  assert.ok(refused.retryAfter > 0);

  const v = await visitor();
  assert.equal((await v.forge()).status, 200);
  const priority = (jobs) => [...new Set(jobs.map((j) => mock.jobs.get(j.jobId).priority))];
  assert.deepEqual(priority(v.jobs), [0]);
  assert.deepEqual(priority(loop.jobs), [-7]);

  // and when every place is taken, the page is told so
  for (let i = 0; i < 7; i++) assert.equal((await (await visitor()).forge()).status, 200);
  const late = await (await visitor()).forge();
  assert.equal(late.status, 503);
  assert.equal(late.body.error, "busy");
  assert.match(late.body.message, /demo is busy: 16 sprites/);

  mock.state.hold = false;
  await v.sprite();
  await allDone();
  assert.equal((await (await visitor()).forge()).status, 200, "places are free again");
});

test("a limit of the plan and an outage are told in plain words, without internals", async () => {
  await allDone();
  const v = await visitor();
  mock.state.quota = true;
  const quota = await v.forge();
  assert.equal(quota.status, 429);
  assert.equal(quota.body.error, "plan_limit");
  assert.match(quota.body.message, /limit of its Spooled plan/);
  mock.state.quota = false;
  assert.equal((await app.health()).body.stats.activeForges, 0, "a refused sprite holds no place");

  mock.state.down = true;
  const down = await v.forge();
  assert.equal(down.status, 503);
  assert.equal(down.body.error, "api_unavailable");
  assert.match(down.body.message, /cannot reach Spooled right now/);
  assert.ok(!/maintenance|breaker/i.test(JSON.stringify(down.body)));
});

test("an answer that is no workflow is an outage and holds no place", async () => {
  const { mock: m, app: one } = await boot({}, { MAX_ACTIVE_FORGES: "1" });
  const v = await visitor({ on: one });
  for (const answer of ["<h1>Maintenance</h1>", "{}", '{"workflow_id":"w","job_ids":[]}', '{"workflow_id":"w","job_ids":[{"key":"assemble"}]}']) {
    m.state.created = answer;
    const { status, body } = await v.forge();
    assert.equal(status, 503, answer);
    assert.equal(body.error, "api_unavailable", answer);
    assert.equal((await one.health()).body.stats.activeForges, 0, answer);
  }
  m.state.created = null;
  assert.equal((await v.forge()).status, 200, "the only place is free");
  assert.equal((await one.health()).body.stats.activeForges, 1);
});

test("workflows an earlier run left behind are cancelled at the start, others are not", async () => {
  const m = await startMockSpooled();
  stoppers.push(() => m.close());
  const add = (name, minutes) => {
    const id = crypto.randomUUID();
    m.jobs.set(id, { id, status: "pending", queue_name: "nobody", deps: [] });
    m.workflows.set(name, { id: name, name, jobs: [id], createdAt: new Date(Date.now() - minutes * 60_000).toISOString() });
    return m.jobs.get(id);
  };
  const left = add("spriteforge-left", 30);
  const many = Array.from({ length: 150 }, (_, i) => add(`spriteforge-left-${i}`, 30));
  const young = add("spriteforge-young", 1);
  const foreign = add("invoices", 30);
  const a = await startApp(m.url, { JOB_RETENTION_HOURS: "2" });
  stoppers.push(() => a.stop());
  await waitUntil(() => m.purges.length === 3, { every: 50 });
  assert.ok(many.every((j) => j.status === "cancelled"), "more than one page of them");
  assert.deepEqual([left.status, young.status, foreign.status], ["cancelled", "pending", "pending"]);
  assert.deepEqual(m.purges.map((p) => p.queue_name).sort(), ["spriteforge-assemble", "spriteforge-frames", "spriteforge-public"]);
  const age = Date.now() - Date.parse(m.purges[0].older_than);
  assert.ok(Math.abs(age - 2 * 3600_000) < 60_000 && m.purges[0].confirm === true);
});

test("a sprite that is not done in time is cancelled and gives its place back", async () => {
  const cancelled = [];
  let released = 0;
  let outage = true;
  const book = createForgeBook({
    refreshMs: 5,
    deadlineMs: 60,
    log: { warn() {} },
    client: {
      jobs: { batchStatus: async (ids) => ids.map((id) => ({ id, status: id === "f" ? "processing" : "pending", retryCount: 0 })) },
      workflows: {
        cancel: async (id) => {
          if (outage) {
            outage = false;
            throw Object.assign(new Error("down"), { statusCode: 503 });
          }
          cancelled.push(id);
        },
      },
    },
  });
  book.add({ workflowId: "w", jobIds: [{ jobId: "f", key: "frame-0" }, { jobId: "a", key: "assemble" }] }, { sessionId: "s", release: () => released++ });
  await waitUntil(() => released, { ms: 3000, every: 5 });
  assert.deepEqual(cancelled, ["w"]);
  assert.deepEqual(book.view("s", ["f", "a"]).map((j) => j.status), ["cancelled", "cancelled"]);
  assert.equal(book.forget(0), 2);
  book.stop();
});

test("a sprite whose result cannot be read ends at the deadline and does not hold up the others", async () => {
  const released = [];
  const book = createForgeBook({
    refreshMs: 5,
    deadlineMs: 60,
    log: { warn() {} },
    client: {
      jobs: {
        batchStatus: async (ids) => ids.map((id) => ({ id, status: "completed", retryCount: 0 })),
        get: async (id) => {
          if (id.startsWith("lost")) throw Object.assign(new Error("not found"), { statusCode: 404 });
          return { result: { kind: "sprite" } };
        },
      },
      workflows: { cancel: async () => { throw Object.assign(new Error("already completed"), { statusCode: 409 }); } },
    },
  });
  for (const id of ["lost", "good"]) {
    book.add({ workflowId: id, jobIds: [{ jobId: `${id}-a`, key: "assemble" }] }, { sessionId: "s", release: () => released.push(id) });
  }
  await waitUntil(() => released.length === 2, { ms: 3000, every: 5 }).finally(() => book.stop());
  assert.deepEqual(released, ["good", "lost"]);
});
