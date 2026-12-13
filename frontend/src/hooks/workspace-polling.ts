/** One request at a time; delay is measured from settlement, not start. */
export function startWorkspacePolling(options: {
  load: () => Promise<boolean>;
  visible: () => boolean;
  intervalMs: number;
}) {
  let stopped = false;
  let busy = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clear() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  async function tick() {
    clear();
    if (stopped || busy || !options.visible()) return;
    busy = true;
    try {
      failures = (await options.load()) ? 0 : Math.min(failures + 1, 3);
    } catch {
      failures = Math.min(failures + 1, 3);
    } finally {
      busy = false;
      if (!stopped && options.visible()) {
        timer = setTimeout(() => void tick(), options.intervalMs * 2 ** failures);
      }
    }
  }

  void tick();
  return {
    wake() { void tick(); },
    stop() { stopped = true; clear(); },
  };
}
