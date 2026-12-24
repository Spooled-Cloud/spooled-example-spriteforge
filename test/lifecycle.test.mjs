import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import net from "node:net";

import { startApp, waitUntil } from "./helpers/app.mjs";
import { startMockSpooled } from "./helpers/mock-spooled.mjs";

const SESSION = "123e4567-e89b-12d3-a456-426614174000";
const stoppers = [];
after(async () => {
  for (const stop of stoppers) await stop();
});
async function boot(mockOptions, env) {
  const mock = await startMockSpooled(mockOptions);
  const app = await startApp(mock.url, env);
  stoppers.push(() => app.stop(), () => mock.close());
  return { mock, app };
}
const running = (app) => waitUntil(async () => (await app.health()).body.workers.public === "running", { every: 50 });

test("SIGTERM: running jobs end, new sprites are refused, the workers sign off", async () => {
  const { mock, app } = await boot();
  await running(app);
  const forge = await app.post("/api/forge", { sessionId: SESSION, frameCount: 8 });
  assert.equal(forge.status, 200);
  const status = (s) => [...mock.jobs.values()].filter((j) => j.status === s).length;
  await waitUntil(() => status("processing") > 0, { every: 10 });
  app.signal("SIGTERM");
  await waitUntil(() => app.logs().includes("[shutdown]"), { every: 10 });
  const refused = await app.post("/api/forge", { sessionId: SESSION });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error, "restarting");
  assert.equal(await app.exited, 0);
  assert.equal(status("processing"), 0, "no job was left behind");
  assert.ok(status("completed") > 0);
  const deregistered = mock.calls.filter((c) => c.endsWith("/deregister"));
  assert.equal(new Set(deregistered).size, 3);
});

test("SIGTERM during the start: no further worker registers", async () => {
  const { mock, app } = await boot({ registerMs: 300, slowDeregister: "frames" });
  await waitUntil(() => mock.registers.length === 2, { every: 10 });
  app.signal("SIGTERM");
  assert.equal(await app.exited, 0);
  assert.deepEqual(mock.registers.map((r) => r.queue), ["spriteforge-frames", "spriteforge-assemble"]);
  assert.equal(mock.calls.filter((c) => c.endsWith("/deregister")).length, 2);
});

/** The app's schedule as the API returns it: JSONB sorts the keys of the payload. */
const storedSchedule = (isActive) => ({
  id: "s1",
  name: "spriteforge-public-sprite",
  description: "SpriteForge demo: generate a new public sprite periodically",
  cron_expression: "0 * * * * *",
  timezone: "UTC",
  queue_name: "spriteforge-public",
  payload_template: { animation: "dance", frameCount: 8, height: 24, kind: "publicSprite", width: 24 },
  max_retries: 3,
  timeout_seconds: 60,
  is_active: isActive,
});
const scheduleWrites = (mock) => mock.calls.filter((c) => /^(PUT|POST|DELETE) .*\/schedules/.test(c));

test("a start leaves a schedule paused that somebody paused", async () => {
  const { mock, app } = await boot({ schedules: [storedSchedule(false)] }, { ENABLE_PUBLIC_SCHEDULE: "true" });
  await running(app);
  await waitUntil(() => mock.calls.includes("GET /api/v1/schedules"), { every: 20 });
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(scheduleWrites(mock), []);
  assert.equal(mock.schedules.get("s1").is_active, false);
});

test("ENABLE_PUBLIC_SCHEDULE=false stops the schedule of an earlier run", async () => {
  const { mock } = await boot({ schedules: [storedSchedule(true)] }, { ENABLE_PUBLIC_SCHEDULE: "false" });
  await waitUntil(() => mock.schedules.get("s1").is_active === false, { ms: 5000, every: 20 });
});

test("/livez answers while the API is away, /health tells it without internals", async () => {
  const app = await startApp("http://127.0.0.1:9");
  stoppers.push(() => app.stop());
  const live = await fetch(`${app.base}/livez`);
  assert.equal(live.status, 200);
  const { status, body } = await waitUntil(async () => {
    const h = await app.health();
    return h.body.api.status === "unreachable" ? h : null;
  });
  assert.equal(status, 503);
  assert.match(body.workers.frames, /^(failed|starting)$/);
  assert.ok(!/breaker is|fetch|127\.0\.0\.1/i.test(JSON.stringify(body)), JSON.stringify(body));
});

test("a key the API refuses shows in /health", async () => {
  const mock = await startMockSpooled({ refuseKey: true });
  const app = await startApp(mock.url);
  stoppers.push(() => app.stop(), () => mock.close());
  await waitUntil(async () => (await app.health()).body.api.status === "key refused");
});

/** Files, sockets and pipes the process has open. */
function descriptors(pid) {
  if (process.platform === "linux") return readdirSync(`/proc/${pid}/fd`).length;
  return execFileSync("lsof", ["-p", String(pid), "-F", "f"], { encoding: "utf8" }).split("\n").filter((l) => /^f\d/.test(l)).length;
}

test("visitors who leave in the middle of a download leave no file open", async () => {
  const { app } = await boot();
  await running(app);
  const before = descriptors(app.pid);
  for (let round = 0; round < 10; round++) {
    await Promise.all(
      Array.from({ length: 20 }, () =>
        new Promise((resolve) => {
          const s = net.connect(app.port, "127.0.0.1", () => {
            s.write("GET /web-app-manifest-512x512.png HTTP/1.1\r\nHost: x\r\n\r\n");
            s.once("data", () => s.destroy());
          });
          s.on("close", resolve).on("error", () => {});
        }),
      ),
    );
  }
  await new Promise((r) => setTimeout(r, 500));
  const left = descriptors(app.pid) - before;
  assert.ok(left <= 3, `${left} more than before`);
});

test("a page that stops reading is disconnected instead of filling the memory", async () => {
  const { mock, app } = await boot();
  await running(app);
  await waitUntil(() => mock.sockets.size === 1, { every: 20 });
  mock.state.hold = true;
  const { body } = await app.post("/api/forge", { sessionId: SESSION, frameCount: 2 });
  const stalled = net.connect(app.port, "127.0.0.1", () => {
    stalled.write(`GET /api/events?sessionId=${SESSION} HTTP/1.1\r\nHost: x\r\n\r\n`);
  });
  stalled.on("error", () => {});
  stalled.pause();
  const clients = async () => (await app.health()).body.sse.clients;
  await waitUntil(async () => (await clients()) === 1, { every: 20 });
  const text = "x".repeat(200_000);
  for (let i = 0; i < 60; i++) {
    mock.publish("JobFailed", { job_id: body.jobIds[0].jobId, queue_name: "q", error: text, retry_count: 1 });
  }
  await waitUntil(async () => (await clients()) === 0, { ms: 5000, every: 50 });
  stalled.destroy();
});
