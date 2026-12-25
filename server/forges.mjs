/**
 * The sprites in the making: which jobs belong to which browser session, and
 * how far they are.
 *
 * Browsers are answered from here, so the number of open pages makes no
 * difference to the Spooled API. Two sources keep it up to date: realtime
 * events, and one shared `jobs.batchStatus()` a second for what is unfinished,
 * because an event can be missed.
 */

const FINISHED = new Set(["completed", "failed", "deadletter", "cancelled"]);
const BATCH_STATUS_MAX = 100; // ids per call

/** @typedef {{ jobId: string, key: string, status: string, retryCount: number, result: any, forge: Forge }} Job */
/** @typedef {{ workflowId: string, sessionId: string, createdAt: number, ended: boolean, release: () => void, jobs: Job[] }} Forge */

export function createForgeBook({
  client,
  log = console,
  refreshMs = 1_000,
  deadlineMs = 5 * 60_000,
  now = Date.now,
}) {
  /** @type {Map<string, Forge>} */
  const forges = new Map();
  /** @type {Map<string, Job>} */
  const jobs = new Map();
  let timer = null;
  let refreshing = false;
  let failures = 0;
  let stopped = false;

  const unfinished = () => [...forges.values()].filter((f) => !f.ended);

  function setStatus(job, status, retryCount) {
    // An answer that was on its way when the job finished is out of date.
    if (FINISHED.has(job.status)) return;
    if (status) job.status = status;
    if (Number.isInteger(retryCount)) job.retryCount = retryCount;
  }

  /** The assemble job ends a forge; it is the last one, and needs all others. */
  function settle(forge) {
    const last = forge.jobs.at(-1);
    if (forge.ended || !FINISHED.has(last.status)) return;
    if (last.status === "completed" && !last.result) return;
    forge.ended = true;
    forge.release();
    // The sprite holds every frame, so the single ones are not needed any more.
    if (last.result) for (const job of forge.jobs) if (job !== last) job.result = null;
  }

  async function loadResult(job) {
    job.result ??= (await client.jobs.get(job.jobId)).result ?? {};
    settle(job.forge);
  }

  async function refresh() {
    const open = unfinished().flatMap((f) => f.jobs.filter((j) => !FINISHED.has(j.status)));
    for (let i = 0; i < open.length; i += BATCH_STATUS_MAX) {
      const part = open.slice(i, i + BATCH_STATUS_MAX);
      const rows = await client.jobs.batchStatus(part.map((j) => j.jobId));
      const rowOf = new Map(rows.map((row) => [row.id, row]));
      for (const job of part) {
        const row = rowOf.get(job.jobId);
        // No row: the job expired, or somebody removed it.
        setStatus(job, row ? row.status : "cancelled", row?.retryCount);
      }
    }
    let unread;
    for (const forge of unfinished()) {
      const missing = forge.jobs.filter((j) => j.status === "completed" && !j.result);
      // A result that cannot be read holds up neither the other sprites nor the deadline.
      for (const { reason } of await Promise.allSettled(missing.map(loadResult))) unread ??= reason;
      settle(forge);
      if (!forge.ended && now() - forge.createdAt > deadlineMs) await giveUp(forge);
    }
    if (unread) throw unread;
  }

  /** A sprite nobody waits for any more must not hold up the others. */
  async function giveUp(forge) {
    log.warn(`[forge] ${forge.workflowId.slice(0, 8)} is not done in time: cancelling it`);
    try {
      await client.workflows.cancel(forge.workflowId);
    } catch (err) {
      // Nothing left to cancel is as good. Anything else: again next time.
      if (![400, 404, 409].includes(err?.statusCode)) return;
    }
    for (const job of forge.jobs) setStatus(job, "cancelled");
    const last = forge.jobs.at(-1);
    if (last.status === "completed") last.result ??= {}; // it could not be read
    settle(forge);
  }

  function schedule() {
    if (timer || refreshing || stopped || unfinished().length === 0) return;
    timer = setTimeout(async () => {
      timer = null;
      refreshing = true;
      try {
        await refresh();
        failures = 0;
      } catch (err) {
        failures++;
        if (failures === 1) log.warn("[forge] could not read job status:", err?.message || err);
      }
      refreshing = false;
      schedule();
    }, Math.min(10_000, refreshMs * 2 ** Math.min(failures, 5)));
  }

  return {
    /** Remember what `workflows.create()` returned. `release` is called once, at the end. */
    add({ workflowId, jobIds }, { sessionId, release }) {
      const forge = { workflowId, sessionId, createdAt: now(), ended: false, release, jobs: [] };
      for (const { jobId, key } of jobIds) {
        const job = { jobId, key, status: "pending", retryCount: 0, result: null, forge };
        forge.jobs.push(job);
        jobs.set(jobId, job);
      }
      forges.set(workflowId, forge);
      schedule();
    },

    /**
     * Take over a realtime event. Returns the job as it is after that event,
     * or null when it is not one of ours.
     */
    async apply({ type, data }) {
      const job = jobs.get(data?.jobId);
      if (!job) return null;
      if (type === "job.status_changed") setStatus(job, data.newStatus);
      if (type === "job.failed") job.retryCount = data.retryCount ?? job.retryCount;
      if (type === "job.completed") {
        setStatus(job, "completed");
        if (data.result && !job.forge.ended) job.result ??= data.result;
        if (!job.forge.ended) await loadResult(job);
      }
      settle(job.forge);
      const { key, status, retryCount, result, forge } = job;
      return { sessionId: forge.sessionId, key, status, retryCount, result };
    },

    /** The jobs among `ids` that belong to this session. */
    view(sessionId, ids, { includeResult = false } = {}) {
      return [...new Set(ids)]
        .map((id) => jobs.get(id))
        .filter((job) => job?.forge.sessionId === sessionId)
        .map(({ jobId, status, retryCount, result }) => ({
          jobId,
          status,
          retryCount,
          result: includeResult ? result : null,
        }));
    },

    knows: (workflowId) => forges.has(workflowId),

    /** Forget what ended, or began, longer than `maxAgeMs` ago. Returns the number of jobs. */
    forget(maxAgeMs) {
      const before = jobs.size;
      for (const [id, forge] of forges) {
        if (!forge.ended || now() - forge.createdAt < maxAgeMs) continue;
        forges.delete(id);
        for (const job of forge.jobs) jobs.delete(job.jobId);
      }
      return before - jobs.size;
    },

    stop() {
      stopped = true;
      clearTimeout(timer);
    },

    stats: () => ({ jobs: jobs.size, workflows: forges.size }),
  };
}
