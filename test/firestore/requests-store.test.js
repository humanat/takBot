const { test, before } = require("node:test");
const assert = require("node:assert");
const { setTimeout: sleep } = require("timers/promises");
const { openStore } = require("../../mirror/store");

const projectId = "demo-takbot";
let db;

before(() => {
  // Without the emulator these would write to a real project
  assert.ok(
    process.env.FIRESTORE_EMULATOR_HOST,
    "run these with npm run test:firestore",
  );
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  db = getFirestore(initializeApp({ projectId }));
});

const openTestStore = () => openStore({ projectId, collectionPrefix: "q_" });

const request = (id) => db.collection("q_requests").doc(id);

async function addRequest(id, fields) {
  await request(id).set({
    type: "move",
    uid: "u1",
    discordId: "710000000000000001",
    gameId: "g1",
    payload: { ply: "a1" },
    createdAt: new Date(),
    status: "pending",
    ...fields,
  });
}

async function until(condition) {
  for (let tries = 0; !condition(); tries++) {
    assert.ok(tries < 500, "timed out");
    await sleep(20);
  }
}

test("watchRequests delivers each pending request once", async (t) => {
  await addRequest("watch-before", { id: "spoofed" });
  await addRequest("watch-handling", { status: "handling" });
  await addRequest("watch-done", { status: "done", handledAt: new Date() });
  const received = [];
  const errors = [];
  const stop = openTestStore().watchRequests(
    (data) => received.push(data),
    (error) => errors.push(error),
  );
  t.after(stop);
  const ids = () => received.map(({ id }) => id);

  await until(() => received.length === 1);
  assert.deepStrictEqual(ids(), ["watch-before"]);
  assert.strictEqual(received[0].type, "move");
  assert.deepStrictEqual(received[0].payload, { ply: "a1" });

  // Changed while pending, or pending again after being handled
  await request("watch-before").update({ reason: "changed" });
  await request("watch-done").update({ status: "pending" });
  await request("watch-before").update({ status: "done" });
  await request("watch-before").update({ status: "pending" });
  await addRequest("watch-after");
  await until(() => ids().includes("watch-after"));

  assert.deepStrictEqual(ids(), ["watch-before", "watch-after"]);
  assert.deepStrictEqual(errors, []);

  stop();
  await addRequest("watch-stopped");
  await sleep(500);
  assert.strictEqual(received.length, 2);
});

test("watchRequests hands over no oversized request whole", async (t) => {
  // {"ply":""} is ten characters of the 4000
  await addRequest("size-payload", { payload: { ply: "x".repeat(3991) } });
  await addRequest("size-game", { gameId: "g".repeat(65) });
  await addRequest("size-limit", {
    payload: { ply: "x".repeat(3990) },
    gameId: "g".repeat(64),
  });
  const received = new Map();
  const stop = openTestStore().watchRequests(
    (data) => received.set(data.id, data),
    assert.ifError,
  );
  t.after(stop);
  const ids = ["size-payload", "size-game", "size-limit"];
  await until(() => ids.every((id) => received.has(id)));

  for (const id of ["size-payload", "size-game"]) {
    assert.deepStrictEqual(received.get(id), { id, tooLarge: true });
  }
  assert.strictEqual(received.get("size-limit").payload.ply.length, 3990);
  for (const id of ids) await request(id).delete();
});

test("claimRequest takes a pending request once", async () => {
  const store = openTestStore();
  await addRequest("claimed");
  assert.strictEqual(await store.claimRequest("claimed"), true);
  assert.strictEqual(
    (await request("claimed").get()).get("status"),
    "handling",
  );
  assert.strictEqual(await store.claimRequest("claimed"), false);
});

test("claimRequest refuses a deleted request, without recreating it", async () => {
  const store = openTestStore();
  await addRequest("withdrawn");
  await request("withdrawn").delete();
  assert.strictEqual(await store.claimRequest("withdrawn"), false);
  assert.strictEqual((await request("withdrawn").get()).exists, false);
});

test("interruptedRequests lists those being handled", async () => {
  const store = openStore({ projectId, collectionPrefix: "q_int_" });
  const requests = db.collection("q_int_requests");
  for (const status of ["pending", "handling", "done", "rejected"]) {
    await requests.doc(status).set({ status });
  }
  assert.deepStrictEqual(await store.interruptedRequests(), ["handling"]);
});

test("finishRequest records the outcome", async () => {
  const store = openTestStore();
  const result = { gameId: "g2", channelId: "c2" };
  await addRequest("finished", { status: "handling" });
  await addRequest("refused", { status: "handling" });

  const start = Date.now();
  await store.finishRequest("finished", { status: "done", result });
  await store.finishRequest("refused", {
    status: "rejected",
    reason: "Not your turn",
  });

  const finished = (await request("finished").get()).data();
  assert.strictEqual(finished.status, "done");
  assert.deepStrictEqual(finished.result, result);
  assert.ok(!("reason" in finished));
  assert.ok(finished.handledAt.toMillis() >= start);
  assert.strictEqual(finished.type, "move");

  const refused = (await request("refused").get()).data();
  assert.strictEqual(refused.status, "rejected");
  assert.strictEqual(refused.reason, "Not your turn");
  assert.ok(!("result" in refused));
  assert.ok(refused.handledAt.toMillis() >= start);
});

test("finishRequest rejects for a deleted request, without recreating it", async () => {
  await assert.rejects(
    openTestStore().finishRequest("never-was", { status: "done" }),
    /NOT_FOUND|No document to update/,
  );
  assert.strictEqual((await request("never-was").get()).exists, false);
});

test("deleteRequestsBefore removes only older finished requests", async () => {
  const store = openStore({ projectId, collectionPrefix: "q_old_" });
  const requests = db.collection("q_old_requests");
  const old = new Date("2020-01-01T00:00:00Z");
  const recent = new Date("2022-01-01T00:00:00Z");
  await requests.doc("old-done").set({ status: "done", handledAt: old });
  await requests.doc("old-refused").set({ status: "rejected", handledAt: old });
  await requests.doc("recent").set({ status: "done", handledAt: recent });
  await requests.doc("waiting").set({ status: "pending", createdAt: old });

  const cutoff = new Date("2021-01-01T00:00:00Z");
  assert.strictEqual(await store.deleteRequestsBefore(cutoff), 2);
  const { docs } = await requests.get();
  assert.deepStrictEqual(docs.map(({ id }) => id).sort(), [
    "recent",
    "waiting",
  ]);
  assert.strictEqual(await store.deleteRequestsBefore(cutoff), 0);
});

test("deleteRequestsBefore removes more than one batch's worth", async () => {
  const store = openStore({ projectId, collectionPrefix: "q_many_" });
  const requests = db.collection("q_many_requests");
  const writer = db.bulkWriter();
  const handledAt = new Date("2020-01-01T00:00:00Z");
  for (let i = 0; i < 501; i++) {
    writer.set(requests.doc(`r${i}`), { status: "done", handledAt });
  }
  await writer.close();

  assert.strictEqual(await store.deleteRequestsBefore(new Date()), 501);
  assert.strictEqual((await requests.get()).size, 0);
});

test("linkedUid finds a link, which has no prefix", async () => {
  const store = openTestStore();
  await db
    .collection("discordLinks")
    .doc("710000000000000002")
    .set({ uid: "linked-uid" });
  assert.strictEqual(await store.linkedUid("710000000000000002"), "linked-uid");
  assert.strictEqual(await store.linkedUid("710000000000000003"), null);
});

test("gameChannel gives a mirrored game's thread while it exists", async () => {
  const store = openTestStore();
  const games = db.collection("q_gamesPublic");
  const discord = {
    guildId: "g1",
    parentId: "p1",
    channelId: "c1",
    exists: true,
  };
  await games.doc("here").set({ discord });
  await games.doc("gone").set({ discord: { ...discord, exists: false } });
  await games.doc("imported").set({ discord: null });

  assert.deepStrictEqual(await store.gameChannel("here"), {
    channelId: "c1",
    guildId: "g1",
  });
  for (const gameId of ["gone", "imported", "missing"]) {
    assert.strictEqual(await store.gameChannel(gameId), null);
  }
});
