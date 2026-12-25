/**
 * One realtime connection to Spooled that is there for as long as the server
 * runs. The SDK does the work: it tries again until it is connected, also when
 * the API is away while this server starts, and connects again after a break.
 */
export function keepRealtime({ client, onEvent, onState = () => {}, log = console }) {
  let current = null;
  let stopped = false;

  async function start() {
    try {
      const realtime = await client.realtime({ type: "websocket", retryInitialConnect: true });
      if (stopped) return;
      current = realtime;
      realtime.onStateChange((state) => {
        log.log(`[realtime] ${state}`);
        onState(state);
      });
      realtime.onEvent((event) => {
        // The SDK does not wait for this, so an error has to end here.
        Promise.resolve(event)
          .then(onEvent)
          .catch((err) => log.warn(`[realtime] ${event.type}:`, err?.message || err));
      });
      // Every event of the organization arrives without a subscription.
      await realtime.connect();
    } catch (err) {
      if (!stopped) log.warn("[realtime] could not connect:", err?.message || err);
    }
  }

  void start();

  return {
    stop() {
      stopped = true;
      current?.disconnect();
      current = null;
    },
  };
}
