// Runs jobs in the background, one at a time per key and only the newest for
// each, retrying the ones that fail. A key has at most one job running, one
// waiting and one timer. A new key past maxKeys costs the oldest one that isn't
// running its job, or the oldest of all when every one is, and onDrop is told.
function createQueue({
  run,
  delays = [5e3, 15e3, 60e3, 300e3],
  setTimeout = global.setTimeout,
  onError = console.error,
  maxKeys = Infinity,
  onDrop = () => {},
}) {
  // The keys with work to do:
  // { next: { job } or null, failures, isRunning, timer }
  const entries = new Map();
  let idleWaiters = [];

  function report(err) {
    try {
      onError(err);
    } catch {
      // Nowhere left to report it
    }
  }

  async function work(key, entry) {
    while (entry.next) {
      const current = entry.next;
      entry.next = null;
      entry.isRunning = true;
      try {
        await run(current.job);
        entry.failures = 0;
      } catch (err) {
        report(err);
        entry.isRunning = false;
        // Forgotten during the run, so not to be retried
        if (entries.get(key) !== entry) return;
        // A job that arrived during the run takes the failed one's place
        entry.next = entry.next || current;
        const delay = delays[Math.min(entry.failures, delays.length - 1)];
        entry.failures += 1;
        entry.timer = setTimeout(() => void work(key, entry), delay);
        // Waiting to retry is no reason to keep the process alive
        entry.timer?.unref?.();
        return;
      }
    }
    // A forgotten entry's key may be a newer entry's by now
    if (entries.get(key) !== entry) return;
    entries.delete(key);
    if (!entries.size) {
      const waiters = idleWaiters;
      idleWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  function drop() {
    const oldest =
      [...entries].find(([, entry]) => !entry.isRunning) ||
      entries.entries().next().value;
    const [key, entry] = oldest;
    entries.delete(key);
    entry.next = null;
    clearTimeout(entry.timer);
    try {
      onDrop(key);
    } catch (err) {
      report(err);
    }
  }

  return {
    // Never throws, and returns nothing to wait for
    push(key, job) {
      const entry = entries.get(key);
      if (entry) {
        entry.next = { job };
        return;
      }
      if (entries.size >= maxKeys) drop();
      const created = { next: { job }, failures: 0 };
      entries.set(key, created);
      void work(key, created);
    },

    // Resolves once nothing is running, waiting or due to be retried
    idle() {
      if (!entries.size) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };
}

module.exports = { createQueue };
