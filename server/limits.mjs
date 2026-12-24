/**
 * What keeps this public demo usable for everybody.
 *
 * Every sprite is up to 13 jobs for a handful of worker slots, and nobody has
 * to sign in. The limits are far above what a person does by hand; they are
 * there for a script, or for a hundred visitors in the same minute.
 */

/** Token buckets by key: `capacity` at once, then `perSec` more every second. */
export function createBuckets({ capacity, perSec, now = Date.now }) {
  /** @type {Map<string, { tokens: number, at: number }>} */
  const buckets = new Map();
  const tokensOf = (key) => {
    const b = buckets.get(key);
    if (!b) return capacity;
    return Math.min(capacity, b.tokens + ((now() - b.at) / 1000) * perSec);
  };
  const set = (key, tokens) => buckets.set(key, { tokens, at: now() });
  return {
    take(key, n = 1) {
      const tokens = tokensOf(key);
      if (tokens < n) return false;
      set(key, tokens - n);
      return true;
    },
    give(key, n) {
      set(key, Math.min(capacity, tokensOf(key) + n));
    },
    /** Seconds until `n` tokens are there. */
    wait(key, n = 1) {
      return Math.max(1, Math.ceil((n - tokensOf(key)) / perSec));
    },
    /** Forget the keys that are back at full: they need no entry. */
    sweep() {
      for (const key of buckets.keys()) {
        if (tokensOf(key) >= capacity) buckets.delete(key);
      }
    },
    size: () => buckets.size,
  };
}

const refusal = (status, code, message, retryAfter) => ({
  ok: false,
  status,
  code,
  message,
  retryAfter,
});

function inWords(seconds) {
  if (seconds < 90) return "in a minute";
  if (seconds < 5400) return `in ${Math.ceil(seconds / 60)} minutes`;
  return `in ${Math.ceil(seconds / 3600)} hours`;
}

/**
 * Decides whether a visitor may start a sprite now.
 *
 * - One visitor starts one a second, six at once.
 * - At most `maxActive` sprites are in the making. A visitor who already has
 *   one gets a further place only while less than half are taken, so nobody
 *   can take the places of those who come after.
 * - Each further sprite of a visitor gets a lower job priority, so Spooled
 *   hands out the jobs of the others first.
 * - At most `jobsPerDay` jobs in 24 hours, and a tenth of that per visitor.
 *   Half of it is there at once, the other half comes in over the day.
 */
export function createForgeLimiter({ maxActive, jobsPerDay, now = Date.now }) {
  const half = jobsPerDay / 2;
  const share = half / 10;
  const day = 24 * 60 * 60;
  const pace = createBuckets({ capacity: 6, perSec: 1, now });
  const budget = createBuckets({ capacity: half, perSec: half / day, now });
  const shares = createBuckets({ capacity: share, perSec: share / day, now });
  /** @type {Map<string, number>} */
  const activeOf = new Map();
  let active = 0;

  return {
    admit(visitor, jobs) {
      if (!pace.take(visitor)) {
        return refusal(429, "rate_limited", "Too many sprites at once from your address. Wait a second, then forge again.", 1);
      }
      const mine = activeOf.get(visitor) ?? 0;
      if (active >= maxActive) {
        return refusal(
          503,
          "busy",
          `The demo is busy: ${active === 1 ? "a sprite is" : `${active} sprites are`} being made right now. Try again in a few seconds.`,
          5,
        );
      }
      if (mine > 0 && active >= maxActive / 2) {
        return refusal(
          429,
          "busy",
          "The demo is busy and your last sprite is still being made. Try again when it is done.",
          5,
        );
      }
      if (!shares.take(visitor, jobs)) {
        const wait = shares.wait(visitor, jobs);
        return refusal(
          429,
          "share_used",
          `You have made a lot of sprites today. The next one is possible ${inWords(wait)}.`,
          wait,
        );
      }
      if (!budget.take("all", jobs)) {
        shares.give(visitor, jobs);
        const wait = budget.wait("all", jobs);
        return refusal(
          503,
          "budget_used",
          `The demo has made all its sprites for now. The next one is possible ${inWords(wait)}.`,
          wait,
        );
      }

      active++;
      activeOf.set(visitor, mine + 1);
      let released = false;
      return {
        ok: true,
        priority: 0 - Math.min(mine, 100),
        /** The sprite is done, or (`unused`) none of its jobs was created. */
        release({ unused = false } = {}) {
          if (released) return;
          released = true;
          active--;
          const left = activeOf.get(visitor) - 1;
          if (left > 0) activeOf.set(visitor, left);
          else activeOf.delete(visitor);
          if (unused) {
            shares.give(visitor, jobs);
            budget.give("all", jobs);
          }
        },
      };
    },
    sweep() {
      pace.sweep();
      shares.sweep();
    },
    stats: () => ({ active, maxActive, jobsPerDay }),
  };
}
