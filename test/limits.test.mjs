import test from "node:test";
import assert from "node:assert/strict";

import { createBuckets, createForgeLimiter } from "../server/limits.mjs";

function clock() {
  let t = 1_000_000;
  const now = () => t;
  now.pass = (seconds) => (t += seconds * 1000);
  return now;
}
const HOUR = 3600;

/** Take places for one visitor, a second apart, until one is refused. */
function fill(limiter, now, visitor, jobs = 13) {
  const places = [];
  for (;;) {
    now.pass(1);
    const p = limiter.admit(visitor, jobs);
    if (!p.ok) return { places, refused: p };
    places.push(p);
  }
}

test("a visitor who forges by hand never meets a limit", () => {
  const now = clock();
  const l = createForgeLimiter({ maxActive: 16, jobsPerDay: 50_000, now });
  for (let i = 0; i < 200; i++) {
    const p = l.admit("a", 9);
    assert.equal(p.ok, true, `sprite ${i}: ${p.message}`);
    assert.equal(p.priority, 0);
    now.pass(4);
    p.release();
  }
});

test("a class behind one address can forge at the same time", () => {
  const l = createForgeLimiter({ maxActive: 16, jobsPerDay: 50_000, now: clock() });
  for (let i = 0; i < 6; i++) assert.equal(l.admit("school", 9).ok, true);
});

test("one visitor cannot take the places of the others", () => {
  const now = clock();
  const l = createForgeLimiter({ maxActive: 16, jobsPerDay: 50_000, now });
  const { places, refused } = fill(l, now, "loop");
  assert.equal(places.length, 8);
  assert.equal(refused.status, 429);
  assert.equal(refused.code, "busy");
  for (let i = 0; i < 8; i++) {
    const p = l.admit(`visitor-${i}`, 9);
    assert.equal(p.ok, true, `visitor ${i}`);
    assert.equal(p.priority, 0, "ahead of what the loop has queued");
  }
  const full = l.admit("one more", 9);
  assert.equal(full.status, 503);
  assert.match(full.message, /The demo is busy: 16 sprites/);
});

test("two visitors who forge without a pause leave room for others too", () => {
  const now = clock();
  const l = createForgeLimiter({ maxActive: 16, jobsPerDay: 50_000, now });
  fill(l, now, "loop-1");
  fill(l, now, "loop-2");
  assert.equal(l.admit("visitor", 9).ok, true);
});

test("each further sprite of a visitor queues behind the others", () => {
  const now = clock();
  const l = createForgeLimiter({ maxActive: 16, jobsPerDay: 50_000, now });
  const { places } = fill(l, now, "loop");
  assert.deepEqual(places.map((p) => p.priority), [0, -1, -2, -3, -4, -5, -6, -7]);
  places.forEach((p) => p.release());
  places[0].release(); // a second time changes nothing
  assert.equal(l.stats().active, 0);
  now.pass(60);
  assert.equal(l.admit("loop", 13).priority, 0);
});

test("a visitor can use a tenth of the day's jobs, all together no more than all", () => {
  const now = clock();
  const l = createForgeLimiter({ maxActive: 16, jobsPerDay: 10_000, now });
  const spend = (visitor) => {
    for (let jobs = 0; ; jobs += 10) {
      now.pass(1);
      const p = l.admit(visitor, 10);
      if (!p.ok) return { jobs, refused: p };
      p.release();
    }
  };
  const one = spend("loop-0");
  assert.ok(one.jobs >= 500 && one.jobs < 520, `${one.jobs}`);
  assert.equal(one.refused.code, "share_used");
  assert.match(one.refused.message, /possible in \d+ minutes/);
  assert.equal(l.admit("visitor", 10).ok, true);

  let total = one.jobs;
  let last;
  for (let i = 1; i < 12; i++) {
    last = spend(`loop-${i}`);
    total += last.jobs;
  }
  assert.equal(last.refused.code, "budget_used");
  assert.equal(last.refused.status, 503);
  now.pass(24 * HOUR - 6000);
  total += spend("late-1").jobs;
  assert.ok(total <= 10_000, `${total} jobs in 24 hours`);
});

test("a sprite the API refused costs nothing", () => {
  const now = clock();
  const l = createForgeLimiter({ maxActive: 1, jobsPerDay: 260, now });
  for (let i = 0; i < 100; i++) {
    now.pass(1);
    const p = l.admit("a", 13);
    assert.equal(p.ok, true, `${i}: ${p.message}`);
    if (i === 99) assert.match(l.admit("b", 13).message, /busy: a sprite is being made/);
    p.release({ unused: true });
  }
});

test("buckets: full ones are forgotten", () => {
  const now = clock();
  const b = createBuckets({ capacity: 2, perSec: 1, now });
  assert.deepEqual([b.take("a"), b.take("a"), b.take("a")], [true, true, false]);
  assert.equal(b.wait("a"), 1);
  b.sweep();
  assert.equal(b.size(), 1);
  now.pass(2);
  b.sweep();
  assert.equal(b.size(), 0);
});
