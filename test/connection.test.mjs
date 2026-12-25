import test, { after } from "node:test";
import assert from "node:assert/strict";
import { SpooledClient } from "@spooled/sdk";

import { keepRealtime } from "../server/realtime.mjs";
import { syncSchedule } from "../server/schedule.mjs";
import { TEST_API_KEY, waitUntil } from "./helpers/app.mjs";
import { startMockSpooled } from "./helpers/mock-spooled.mjs";

const quiet = { log() {}, warn() {} };
const stoppers = [];
after(async () => {
  for (const stop of stoppers) await stop();
});
function clientOf(mock) {
  const client = new SpooledClient({
    apiKey: TEST_API_KEY,
    baseUrl: mock.url,
    wsUrl: mock.url.replace("http", "ws"),
  });
  stoppers.push(() => client.close());
  return client;
}

// ---- realtime ---------------------------------------------------------------------

test("events come again after the API was away, once each", async () => {
  const mock = await startMockSpooled();
  const events = [];
  const states = [];
  const connection = keepRealtime({
    client: clientOf(mock),
    onEvent: (e) => events.push(e.data.jobId),
    onState: (s) => states.push(s),
    log: quiet,
  });
  stoppers.push(() => connection.stop());
  await waitUntil(() => states.at(-1) === "connected", { every: 20 });
  mock.publish("JobCompleted", { job_id: "before", queue_name: "q" });
  await waitUntil(() => events.length === 1, { every: 20 });

  await mock.close();
  // Longer than the first attempt of the SDK to connect again: it is refused.
  await new Promise((r) => setTimeout(r, 1800));
  const again = await startMockSpooled({ port: mock.port });
  stoppers.push(() => again.close());
  await waitUntil(() => again.sockets.size > 0, { ms: 15_000, every: 50 });
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(again.sockets.size, 1, "one connection, not one more for every attempt");
  again.publish("JobCompleted", { job_id: "after", queue_name: "q" });
  await waitUntil(() => events.length > 1, { every: 20 });
  assert.deepEqual(events, ["before", "after"]);
});

test("a server that starts while the API is away gets its events later", async () => {
  const first = await startMockSpooled();
  const port = first.port;
  const client = clientOf(first);
  await first.close();
  const events = [];
  const connection = keepRealtime({ client, onEvent: (e) => events.push(e.data.jobId), log: quiet });
  stoppers.push(() => connection.stop());
  await new Promise((r) => setTimeout(r, 300)); // the first attempt is refused

  const mock = await startMockSpooled({ port });
  stoppers.push(() => mock.close());
  await waitUntil(() => mock.sockets.size > 0, { ms: 15_000, every: 50 });
  mock.publish("JobCompleted", { job_id: "later", queue_name: "q" });
  await waitUntil(() => events.length > 0, { every: 20 });
  assert.deepEqual(events, ["later"]);

  connection.stop();
  await waitUntil(() => mock.sockets.size === 0, { every: 20 });
});

test("stop() before the connection exists ends it for good", async () => {
  let connected = 0;
  let give;
  const client = { realtime: () => new Promise((r) => (give = r)) };
  const connection = keepRealtime({ client, onEvent() {}, log: quiet });
  connection.stop();
  give({ onStateChange() {}, onEvent() {}, connect: async () => void connected++, disconnect() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(connected, 0);
});

// ---- schedule ------------------------------------------------------------------------

const WANTED = {
  name: "spriteforge-public-sprite",
  description: "A new public sprite",
  cronExpression: "0 * * * * *",
  timezone: "UTC",
  queueName: "spriteforge-public",
  payloadTemplate: { kind: "publicSprite", animation: "dance", frameCount: 8, size: { w: 24, h: 24 } },
  maxRetries: 3,
  timeoutSeconds: 60,
};
async function schedules() {
  const mock = await startMockSpooled();
  stoppers.push(() => mock.close());
  const client = clientOf(mock);
  return {
    sync: (enabled, wanted = WANTED) => syncSchedule(client, wanted, { enabled }),
    all: () => [...mock.schedules.values()],
    writes: () => mock.calls.filter((c) => !c.startsWith("GET") && c.includes("/schedules")).length,
  };
}

test("a restart leaves a schedule alone that is as it should be", async () => {
  const { sync, all, writes } = await schedules();
  assert.equal(await sync(true), "created");
  assert.equal(await sync(true), "unchanged");
  assert.equal(writes(), 1);
  assert.equal(all().length, 1);
});

test("a schedule somebody paused stays paused, also when its settings change", async () => {
  const { sync, all } = await schedules();
  await sync(true);
  all()[0].is_active = false;
  assert.equal(await sync(true), "unchanged, it is paused in Spooled");
  assert.equal(await sync(true, { ...WANTED, cronExpression: "0 */5 * * * *" }), "updated (cronExpression)");
  assert.equal(all()[0].cron_expression, "0 */5 * * * *");
  assert.equal(all()[0].is_active, false);
  // Switched off and on by the setting: that was not this app's pause either.
  assert.equal(await sync(false), "off");
  await sync(true);
  assert.equal(all()[0].is_active, false);
});

test("ENABLE_PUBLIC_SCHEDULE=false pauses the schedule, and true starts it again", async () => {
  const { sync, all } = await schedules();
  assert.equal(await sync(false), "off");
  assert.equal(all().length, 0, "nothing is made to be paused");
  await sync(true);
  assert.equal(await sync(false), "paused");
  assert.equal(all()[0].is_active, false);
  assert.match(all()[0].description, /paused: ENABLE_PUBLIC_SCHEDULE=false/);
  assert.equal(await sync(false), "off");
  await sync(true);
  assert.equal(all()[0].is_active, true);
  assert.equal(all()[0].description, WANTED.description);
});

test("another queue means another schedule", async () => {
  const { sync, all } = await schedules();
  await sync(true);
  assert.equal(await sync(true, { ...WANTED, queueName: "other" }), "created");
  assert.deepEqual(all().map((s) => s.queue_name), ["other"]);
});
