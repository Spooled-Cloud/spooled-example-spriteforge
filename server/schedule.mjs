/**
 * The schedule behind the "Sprite of the Minute".
 *
 * It belongs to this app, but somebody may pause it in the dashboard, and that
 * has to survive a restart. Only a pause this app made itself is taken back,
 * and it can be told by the note in the description.
 */
const PAUSED_NOTE = " (paused: ENABLE_PUBLIC_SCHEDULE=false)";

const FIELDS = [
  "description",
  "cronExpression",
  "timezone",
  "payloadTemplate",
  "maxRetries",
  "timeoutSeconds",
];

/** Equal as JSON, whatever the order of the keys: the API sorts them. */
function sameJson(a, b) {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return a === b;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((k) => sameJson(a[k], b[k]))
  );
}

/**
 * Make the schedule in Spooled the one that is wanted (`enabled: false` pauses
 * it). Returns what was done, for the log.
 */
export async function syncSchedule(client, wanted, { enabled }) {
  const all = await client.schedules.list({ limit: 100 });
  const existing = all.find((s) => s.name === wanted.name);

  if (!enabled) {
    if (!existing?.isActive) return "off";
    await client.schedules.update(existing.id, {
      description: wanted.description + PAUSED_NOTE,
      isActive: false,
    });
    return "paused";
  }

  if (existing && existing.queueName !== wanted.queueName) {
    // The queue of a schedule cannot be changed.
    await client.schedules.delete(existing.id);
  } else if (existing) {
    const changes = Object.fromEntries(
      FIELDS.filter((f) => !sameJson(existing[f], wanted[f])).map((f) => [f, wanted[f]]),
    );
    if (existing.description?.endsWith(PAUSED_NOTE)) changes.isActive = true;
    if (Object.keys(changes).length === 0) {
      return existing.isActive ? "unchanged" : "unchanged, it is paused in Spooled";
    }
    await client.schedules.update(existing.id, changes);
    return `updated (${Object.keys(changes).join(", ")})`;
  }

  await client.schedules.create(wanted);
  return "created";
}
