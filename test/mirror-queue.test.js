const test = require("node:test");
const assert = require("node:assert");
const { createQueue } = require("../mirror/queue");

// Long enough for every promise that can settle to have done so
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A setTimeout that never waits: the test fires each timer itself
function fakeTimers() {
  const waiting = [];
  const requested = [];
  return {
    waiting,
    requested,
    setTimeout(callback, delay) {
      requested.push(delay);
      waiting.push(callback);
    },
    async fire() {
      waiting.shift()();
      await settle();
    },
  };
}

// A run whose jobs finish when the test says so
function controlledRun() {
  const started = [];
  const run = (job) =>
    new Promise((resolve, reject) => started.push({ job, resolve, reject }));
  return { started, run, jobs: () => started.map(({ job }) => job) };
}

test("a push for a running key waits, and only the newest is kept", async () => {
  const { started, run, jobs } = controlledRun();
  const queue = createQueue({ run });
  queue.push("a", 1);
  await settle();
  queue.push("a", 2);
  queue.push("a", 3);
  await settle();
  assert.deepStrictEqual(jobs(), [1]);

  started[0].resolve();
  await settle();
  assert.deepStrictEqual(jobs(), [1, 3]);

  started[1].resolve();
  await queue.idle();
  assert.deepStrictEqual(jobs(), [1, 3]);
});

test("a second push runs after the first", async () => {
  const { started, run, jobs } = controlledRun();
  const queue = createQueue({ run });
  queue.push("a", 1);
  await settle();
  queue.push("a", 2);
  started[0].resolve();
  await settle();
  started[1].resolve();
  await queue.idle();
  assert.deepStrictEqual(jobs(), [1, 2]);
});

test("different keys run independently", async () => {
  const { started, run, jobs } = controlledRun();
  const queue = createQueue({ run });
  queue.push("a", 1);
  queue.push("b", 2);
  await settle();
  assert.deepStrictEqual(jobs(), [1, 2]);
  started[1].resolve();
  await settle();
  queue.push("b", 3);
  await settle();
  assert.deepStrictEqual(jobs(), [1, 2, 3]);
  started[0].resolve();
  started[2].resolve();
  await queue.idle();
});

test("idle waits for everything, retries included", async () => {
  const { started, run } = controlledRun();
  const timers = fakeTimers();
  const queue = createQueue({ run, ...timers, onError() {} });
  await queue.idle();

  let isIdle = false;
  queue.push("a", 1);
  queue.idle().then(() => (isIdle = true));
  await settle();
  started[0].reject(new Error("offline"));
  await settle();
  assert.strictEqual(isIdle, false);
  await timers.fire();
  assert.strictEqual(isIdle, false);
  started[1].resolve();
  await settle();
  assert.strictEqual(isIdle, true);
});

test("a failed job is retried after longer and longer delays", async () => {
  const timers = fakeTimers();
  const errors = [];
  const jobs = [];
  const queue = createQueue({
    async run(job) {
      jobs.push(job);
      if (jobs.length < 3) throw new Error(`failure ${jobs.length}`);
    },
    ...timers,
    onError: (err) => errors.push(err.message),
  });
  queue.push("a", 1);
  await settle();
  await timers.fire();
  await timers.fire();
  await queue.idle();
  assert.deepStrictEqual(jobs, [1, 1, 1]);
  assert.deepStrictEqual(timers.requested, [5000, 15000]);
  assert.deepStrictEqual(errors, ["failure 1", "failure 2"]);

  // The next failure starts from the shortest delay again
  jobs.length = 0;
  queue.push("a", 2);
  await settle();
  assert.deepStrictEqual(timers.requested, [5000, 15000, 5000]);
});

test("the last delay repeats", async () => {
  const timers = fakeTimers();
  const queue = createQueue({
    run: async () => {
      throw new Error("offline");
    },
    ...timers,
    onError() {},
  });
  queue.push("a", 1);
  await settle();
  for (let i = 0; i < 5; i++) await timers.fire();
  assert.deepStrictEqual(
    timers.requested,
    [5000, 15000, 60000, 300000, 300000, 300000],
  );
  assert.strictEqual(timers.waiting.length, 1);
});

test("a newer job replaces one waiting to be retried", async () => {
  const timers = fakeTimers();
  const jobs = [];
  const queue = createQueue({
    async run(job) {
      jobs.push(job);
      if (job === "old") throw new Error("offline");
    },
    ...timers,
    onError() {},
  });
  queue.push("a", "old");
  await settle();
  queue.push("a", "newer");
  queue.push("a", "newest");
  await settle();
  assert.deepStrictEqual(jobs, ["old"]);
  assert.strictEqual(timers.waiting.length, 1);
  await timers.fire();
  await queue.idle();
  assert.deepStrictEqual(jobs, ["old", "newest"]);
  assert.deepStrictEqual(timers.requested, [5000]);
});

test("a job that arrives during a failing run replaces it", async () => {
  const { started, run, jobs } = controlledRun();
  const timers = fakeTimers();
  const queue = createQueue({ run, ...timers, onError() {} });
  queue.push("a", "old");
  await settle();
  queue.push("a", "new");
  started[0].reject(new Error("offline"));
  await settle();
  await timers.fire();
  started[1].resolve();
  await queue.idle();
  assert.deepStrictEqual(jobs(), ["old", "new"]);
});

test("push never throws, whatever run and onError do", async () => {
  const timers = fakeTimers();
  const queue = createQueue({
    run() {
      throw new Error("sync");
    },
    ...timers,
    onError() {
      throw new Error("logger");
    },
  });
  assert.strictEqual(queue.push("a", 1), undefined);
  await settle();
  assert.deepStrictEqual(timers.requested, [5000]);
});

test("a waiting retry doesn't keep the process alive", async () => {
  let unrefs = 0;
  const queue = createQueue({
    run: async () => {
      throw new Error("offline");
    },
    setTimeout: () => ({ unref: () => unrefs++ }),
    onError() {},
  });
  queue.push("a", 1);
  await settle();
  assert.strictEqual(unrefs, 1);
});

test("past maxKeys, the oldest waiting key is dropped", async () => {
  const { started, run, jobs } = controlledRun();
  const timers = fakeTimers();
  const dropped = [];
  const queue = createQueue({
    run,
    ...timers,
    maxKeys: 2,
    onDrop: (key) => dropped.push(key),
    onError() {},
  });
  queue.push("a", 1);
  queue.push("b", 2);
  await settle();
  // b waits to be retried, while a is still running
  started[1].reject(new Error("offline"));
  await settle();
  queue.push("c", 3);
  await settle();
  assert.deepStrictEqual(dropped, ["b"]);

  // b's timer finds nothing to do
  await timers.fire();
  assert.deepStrictEqual(jobs(), [1, 2, 3]);
  started[0].resolve();
  started[2].resolve();
  await queue.idle();
});

test("with every key running, the oldest is dropped and not retried", async () => {
  const { started, run, jobs } = controlledRun();
  const timers = fakeTimers();
  const queue = createQueue({ run, ...timers, maxKeys: 1, onError() {} });
  queue.push("a", 1);
  queue.push("b", 2);
  await settle();
  started[0].reject(new Error("offline"));
  started[1].resolve();
  await queue.idle();
  assert.deepStrictEqual(jobs(), [1, 2]);
  assert.deepStrictEqual(timers.requested, []);
});
