import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";

import { startApp, waitUntil } from "./helpers/app.mjs";
import { startMockSpooled } from "./helpers/mock-spooled.mjs";
import { openPage } from "./helpers/page.mjs";

let mock;
let app;
const pages = [];
before(async () => {
  mock = await startMockSpooled();
  app = await startApp(mock.url);
  await waitUntil(async () => (await app.health()).status === 200);
  await waitUntil(() => mock.sockets.size === 1, { every: 20 });
});
afterEach(() => {
  pages.forEach((p) => p.close());
  Object.assign(mock.state, { hold: false, quota: false, silent: false, down: false });
});
after(async () => {
  app?.stop();
  await mock?.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let address = 0;
async function open(on = app) {
  const page = openPage(on.base, `203.0.113.${++address}`);
  pages.push(page);
  await waitUntil(() => page.el("conn-pill").inner?.textContent === "Connected", { every: 20 });
  return page;
}
const forges = (page) => page.asked("/api/forge").length;
const polls = (page) => page.asked("/api/jobs/batch").length;
const jobIds = async (page) => (await waitUntil(() => page.asked("/api/jobs/batch")[0], { every: 20 })).body.jobIds;
const finished = (page) => waitUntil(() => page.status().includes("Complete!"), { ms: 15_000, every: 20 });

/** What the page shows when a sprite is there. */
function assertComplete(page) {
  assert.equal(page.status(), "✅ Complete!");
  assert.equal(page.message(), "Done! 4 frames • 8 colors");
  assert.equal(page.el("progress-text").textContent, "✅ Complete! 4 frames");
  assert.equal(page.step(), 5);
  assert.equal(page.el("job-counter").textContent, "5/5");
  assert.equal(page.el("download").disabled, false);
  assert.equal(page.el("forge").disabled, false);
}

test("a double click and the shortcut start one sprite, not three", async () => {
  const page = await open();
  page.el("forge").fire("click");
  assert.equal(page.el("forge").disabled, true);
  page.el("forge").fire("click");
  page.el("forge-sticky").fire("click");
  page.pressShortcut();
  await finished(page);
  assert.equal(forges(page), 1);
  assert.equal(page.rows(), 5);
  assertComplete(page);
  page.pressShortcut();
  await waitUntil(() => forges(page) === 2, { every: 20 });
});

test("a sprite that only the poll brings leaves the page as complete as a live one", async () => {
  const page = await open();
  page.live = false;
  page.el("forge").fire("click");
  await finished(page);
  assertComplete(page);
  const asked = polls(page);
  await sleep(1500);
  assert.equal(polls(page), asked, "nothing is asked for any more");
});

test("an event that comes after the sprite changes nothing", async () => {
  const page = await open();
  page.el("forge").fire("click");
  const [frame] = await jobIds(page);
  await finished(page);
  mock.publish("JobCompleted", {
    job_id: frame,
    queue_name: "spriteforge-frames",
    result: { kind: "frame", frameIndex: 0, frameCount: 4, pixels: [], palette: [] },
  });
  mock.publish("JobFailed", { job_id: frame, queue_name: "spriteforge-frames", error: "late", retry_count: 1 });
  await sleep(300);
  assertComplete(page);
});

test("a retry says so, and a job that failed for good ends the forge", async () => {
  mock.state.hold = true;
  const page = await open();
  page.el("forge").fire("click");
  const [frame] = await jobIds(page);
  const fail = (status, count) => {
    const job = mock.jobs.get(frame);
    Object.assign(job, { status, retry_count: count });
    const about = { job_id: frame, queue_name: "spriteforge-frames" };
    mock.publish("JobStatusChange", { ...about, old_status: "processing", new_status: status });
    mock.publish("JobFailed", { ...about, error: "glitch", retry_count: count });
  };
  fail("scheduled", 1);
  await waitUntil(() => page.log().some((l) => l.includes("FAILED frame-0 — glitch (retry #1)")), { every: 20 });
  assert.ok(page.log().some((l) => l.includes("Status: frame-0 processing → retrying")), page.log().join("\n"));
  assert.equal(page.el("jobs").children[0].className, "job failed", "red, as Retry in the legend");
  assert.equal(page.el("forge").disabled, true, "still at work");

  fail("deadletter", 5);
  await waitUntil(() => page.status() === "Failed", { every: 20 });
  await waitUntil(() => page.log().some((l) => l.includes("glitch (no more retries)")), { every: 20 });
  assert.match(page.message(), /failed for good/);
  assert.equal(page.el("forge").disabled, false);
  const asked = polls(page);
  await sleep(1500);
  assert.equal(polls(page), asked);
});

test("a refusal is shown in the words of the server, where the visitor looks", async () => {
  mock.state.quota = true;
  const page = await open();
  page.el("forge").fire("click");
  await waitUntil(() => page.status() === "Busy", { every: 20 });
  assert.match(page.message(), /^The demo has reached a limit of its Spooled plan/);
  assert.equal(page.el("forge").disabled, false);
  assert.equal(page.step(), 0);
  await sleep(1300);
  assert.equal(polls(page), 0);
});

test("a sprite the server cancelled ends the forge and says why", async () => {
  mock.state.hold = true;
  const page = await open();
  page.el("forge").fire("click");
  const ids = await jobIds(page);
  for (const id of ids) mock.jobs.get(id).status = "cancelled";
  await waitUntil(() => page.status() === "Cancelled", { ms: 5000, every: 20 });
  assert.match(page.message(), /too busy to finish/);
});

test("a server that restarted in the middle: the page says so and can go on", async () => {
  const first = await startApp(mock.url);
  await waitUntil(async () => (await first.health()).status === 200);
  mock.state.hold = true;
  const page = await open(first);
  page.el("forge").fire("click");
  await jobIds(page);
  first.stop();
  await first.exited;
  await sleep(1200);
  assert.notEqual(page.status(), "Lost", "away is not lost");
  mock.state.hold = false;
  page.base = app.base;
  await waitUntil(() => page.status() === "Lost", { ms: 6000, every: 20 });
  assert.match(page.message(), /has restarted/);
  page.el("forge").fire("click");
  await finished(page);
  assertComplete(page);
});

// Last: after this the SDK does not ask the API again for half a minute.
test("an outage of the API is shown as one", async () => {
  const page = await open();
  mock.state.down = true;
  page.el("forge").fire("click");
  await waitUntil(() => page.status() === "Not available", { every: 20 });
  assert.match(page.message(), /cannot reach Spooled right now/);
  assert.equal(page.el("forge").disabled, false);
});
