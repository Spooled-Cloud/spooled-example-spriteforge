import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import { startApp, waitUntil } from "./helpers/app.mjs";
import { startMockSpooled } from "./helpers/mock-spooled.mjs";

const SESSION = "123e4567-e89b-12d3-a456-426614174000";
let mock;
let app;
before(async () => {
  mock = await startMockSpooled();
  app = await startApp(mock.url);
  await waitUntil(async () => (await app.health()).status === 200);
});
after(async () => {
  app?.stop();
  await mock?.close();
});

const created = () => mock.calls.filter((c) => c === "POST /api/v1/workflows").length;
let ip = 0;
async function forge(body, headers = {}, base = app.base) {
  const res = await fetch(`${base}/api/forge`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": `192.0.2.${++ip}`, ...headers },
    body: JSON.stringify({ sessionId: SESSION, frameCount: 2, ...body }),
  });
  return { status: res.status, body: await res.json() };
}

test("another website cannot forge from its visitors' browsers", async () => {
  const before = created();
  const evil = { origin: "https://evil.example" };
  for (const headers of [
    { ...evil, "content-type": "text/plain" }, // no preflight: the browser just sends it
    { ...evil, "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    evil,
    { origin: "null" },
  ]) {
    const r = await forge({}, headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(r.body.error, "cross_site");
  }
  assert.equal(created(), before, "no workflow was created");
});

test("another website cannot hold live streams open", async () => {
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }]) {
    const res = await fetch(`${app.base}/api/events`, { headers });
    assert.equal(res.status, 403, JSON.stringify(headers));
    await res.body.cancel();
  }
  assert.equal((await app.health()).body.sse.clients, 0);
});

test("the page itself and a program without a browser can forge", async () => {
  for (const headers of [
    { origin: app.base, "sec-fetch-site": "same-origin" },
    { origin: app.base }, // a browser that sends no Sec-Fetch-Site
    // a proxy that sends another Host on: the browser knows better
    { origin: "https://example.spooled.cloud", "sec-fetch-site": "same-origin" },
    {},
    { "content-type": "Application/JSON; charset=utf-8" },
  ]) {
    const r = await forge({}, headers);
    assert.equal(r.status, 200, JSON.stringify([headers, r.body]));
  }
});

test("a body that is not sent as JSON is refused", async () => {
  const r = await forge({}, { "content-type": "text/plain" });
  assert.equal(r.status, 415);
  assert.equal(r.body.error, "json_required");
});

test("palette and motion are one of the known ones, and no job stores anything else", async () => {
  const before = created();
  for (const [field, value] of [
    ["animation", "x".repeat(200_000)],
    ["animation", "moonwalk"],
    ["paletteName", "x".repeat(200_000)],
    ["paletteName", "constructor"],
  ]) {
    const r = await forge({ [field]: value });
    assert.equal(r.status, 400, field);
    assert.equal(r.body.error, "invalid_request");
    assert.match(r.body.message, new RegExp(`^${field} must be one of `));
  }
  assert.equal(created(), before);
});

test("a value of another type is a 400 that names the field", async () => {
  for (const field of ["seed", "paletteName", "animation", "frameCount", "width", "height", "failChance"]) {
    for (const value of [{ toString: 1, valueOf: 1 }, ["neon"], true]) {
      const r = await forge({ [field]: value });
      assert.equal(r.status, 400, `${field}: ${JSON.stringify([value, r.body])}`);
      assert.match(r.body.message, new RegExp(`^${field} `));
    }
  }
});

test("the name is stored without characters the API refuses", async () => {
  const r = await forge({ seed: "a\u0000b\ud800" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const job = mock.jobs.get(r.body.jobIds[0].jobId);
  assert.equal(job.payload.seed, "ab\ufffd");
});

test("a retention that is no number does not break every forge", async () => {
  const other = await startApp(mock.url, { JOB_RETENTION_HOURS: "a day" });
  try {
    await waitUntil(async () => (await other.health()).status === 200);
    assert.equal((await forge({}, {}, other.base)).status, 200);
  } finally {
    other.stop();
  }
});

test("a request target that is no URL is a 400", async () => {
  const answer = await new Promise((resolve, reject) => {
    const s = net.connect(app.port, "127.0.0.1", () => s.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
    let text = "";
    s.on("data", (d) => (text += d)).on("error", reject).on("close", () => resolve(text));
  });
  assert.match(answer, /^HTTP\/1\.1 400 /);
  assert.ok(!answer.includes("Invalid URL"));
});
