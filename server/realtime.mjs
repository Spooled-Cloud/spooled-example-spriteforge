/**
 * One realtime connection to Spooled that is there for as long as the server
 * runs. The SDK reconnects by itself after a short break. It gives up after ten
 * attempts, though, and on some versions of Node.js an attempt against a server
 * that is away never ends. So a connection that has not come back after
 * `replaceMs` is replaced by a new one.
 */
export function keepRealtime({
  client,
  onEvent,
  onState = () => {},
  log = console,
  replaceMs = 30_000,
}) {
  let current = null;
  let timer = null;
  let stopped = false;

  /** Everything but "connected" has to be over within `replaceMs`. */
  function watch(state) {
    if (state === "connected" || stopped) {
      clearTimeout(timer);
      timer = null;
    } else {
      timer ??= setTimeout(replace, replaceMs);
    }
  }

  function replace() {
    timer = null;
    log.warn("[realtime] no connection, trying a new one");
    const old = current;
    current = null;
    old?.disconnect();
    void start();
  }

  async function start() {
    watch("connecting");
    try {
      const realtime = await client.realtime({ type: "websocket" });
      if (stopped) return;
      current = realtime;
      realtime.onStateChange((state) => {
        if (realtime !== current) {
          // Replaced, but an attempt was still on its way.
          if (state === "connected") realtime.disconnect();
          return;
        }
        log.log(`[realtime] ${state}`);
        watch(state);
        onState(state);
      });
      realtime.onEvent((event) => {
        if (realtime !== current) return;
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
      clearTimeout(timer);
      const old = current;
      current = null;
      old?.disconnect();
    },
  };
}
