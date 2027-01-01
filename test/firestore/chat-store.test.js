const { test, before } = require("node:test");
const assert = require("node:assert");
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

const openTestStore = () => openStore({ projectId, collectionPrefix: "c_" });

const chat = (id) => db.collection("c_chat").doc(id);
const stored = async (id) => (await chat(id).get()).data();

function message(fields) {
  return {
    gameId: "g1",
    channelId: "900",
    discordId: "710000000000000001",
    name: "Alice",
    avatar: null,
    text: "hello",
    createdAt: new Date("2026-01-02T03:04:05.678Z"),
    editedAt: null,
    plyIndex: 2,
    via: "discord",
    ...fields,
  };
}

function documents(discord) {
  return {
    game: { source: "takbot", state: { hasEnded: true }, discord },
    root: { parent: null, plies: [] },
  };
}

const inChannel = (channelId, fields) =>
  documents({ channelId, guildId: "800", exists: true, ...fields });

const discordOf = async (gameId) =>
  (await db.collection("c_gamesPublic").doc(gameId).get()).get("discord");

test("writeChat stores the message under its id", async () => {
  await openTestStore().writeChat("written", message());

  const data = await stored("written");
  assert.deepStrictEqual(
    { ...data, createdAt: data.createdAt.toDate() },
    message(),
  );
});

test("editChat changes the text and when it was edited", async () => {
  const store = openTestStore();
  await store.writeChat("edited", message());

  const editedAt = new Date("2026-01-02T04:00:00.000Z");
  assert.deepStrictEqual(
    await store.editChat("edited", { text: "hi", editedAt }),
    { gameId: "g1", removed: [], missing: [] },
  );

  const data = await stored("edited");
  assert.strictEqual(data.text, "hi");
  assert.deepStrictEqual(data.editedAt.toDate(), editedAt);
  assert.strictEqual(data.name, "Alice");
});

test("an edit replaces the text, content and mentions, and drops mentions when there are none", async () => {
  const store = openTestStore();
  await store.writeChat(
    "rich",
    message({
      content: "<@1>",
      mentions: { users: { 1: "Alice" }, roles: { 7: "judges" } },
    }),
  );

  const editedAt = new Date("2026-01-02T04:00:00.000Z");
  const edit = { text: "#games", content: "<#9>", editedAt };
  await store.editChat("rich", {
    ...edit,
    mentions: { channels: { 9: "games" } },
  });
  let data = await stored("rich");
  assert.strictEqual(data.content, "<#9>");
  assert.deepStrictEqual(data.mentions, { channels: { 9: "games" } });

  await store.editChat("rich", { ...edit, mentions: undefined });
  data = await stored("rich");
  assert.strictEqual("mentions" in data, false);
  assert.strictEqual(data.text, "#games");
});

test("readChat gives a stored message, or null", async () => {
  const store = openTestStore();
  await store.writeChat("read", message());
  assert.strictEqual((await store.readChat("read")).name, "Alice");
  assert.strictEqual(await store.readChat("never"), null);
});

test("editChat creates nothing for a message it hasn't stored", async () => {
  const edit = { text: "hi", editedAt: new Date() };
  assert.strictEqual(await openTestStore().editChat("unknown", edit), false);
  assert.strictEqual((await chat("unknown").get()).exists, false);
});

test("deleteChat deletes those named, stored or not", async () => {
  const store = openTestStore();
  await store.writeChat("deleted", message());
  await store.writeChat("spared", message());

  await store.deleteChat(["deleted", "never-stored"]);
  await store.deleteChat([]);

  assert.strictEqual((await chat("deleted").get()).exists, false);
  assert.strictEqual((await chat("spared").get()).exists, true);
});

const image = (id, url = null, link = `https://cdn/${id}`) => ({
  id,
  name: `${id}.png`,
  contentType: "image/png",
  width: 640,
  height: 480,
  spoiler: false,
  link,
  url,
});

test("setImageUrl sets one image's address", async () => {
  const store = openTestStore();
  const images = [image("5"), image("6")];
  await store.writeChat("pictured", message({ images }));
  assert.strictEqual(await store.setImageUrl("pictured", "6", "ours/6"), true);
  assert.deepStrictEqual((await stored("pictured")).images, [
    image("5"),
    image("6", "ours/6"),
  ]);
});

test("setImageUrl writes nothing for an image or message that isn't stored", async () => {
  const store = openTestStore();
  await store.writeChat("pictured-once", message({ images: [image("5")] }));
  await store.writeChat("plain", message());
  for (const id of ["pictured-once", "plain", "no-message"]) {
    assert.strictEqual(await store.setImageUrl(id, "6", "ours/6"), false, id);
  }
  assert.deepStrictEqual((await stored("pictured-once")).images, [image("5")]);
  assert.strictEqual("images" in (await stored("plain")), false);
  assert.strictEqual(await stored("no-message"), undefined);
});

test("an edit keeps the addresses of the images it keeps", async () => {
  const store = openTestStore();
  const images = [image("5", "ours/5"), image("6", "ours/6"), image("7")];
  await store.writeChat("edited-images", message({ images }));
  const edit = { text: "hi", content: "hi", editedAt: new Date() };

  // Left alone
  assert.deepStrictEqual(await store.editChat("edited-images", edit), {
    gameId: "g1",
    removed: [],
    missing: [],
  });
  assert.deepStrictEqual((await stored("edited-images")).images, images);

  // One dropped with a copy, one without, one kept and one added
  const result = await store.editChat("edited-images", {
    ...edit,
    images: [image("6", null, "https://cdn/6?new"), image("8")],
  });
  assert.deepStrictEqual(result, {
    gameId: "g1",
    removed: ["5"],
    missing: [image("8")],
  });
  assert.deepStrictEqual((await stored("edited-images")).images, [
    image("6", "ours/6", "https://cdn/6?new"),
    image("8"),
  ]);

  // Cleared
  assert.deepStrictEqual(
    await store.editChat("edited-images", { ...edit, images: [] }),
    { gameId: "g1", removed: ["6"], missing: [] },
  );
  assert.strictEqual("images" in (await stored("edited-images")), false);
});

test("deleteChat names the deleted messages that had images", async () => {
  const store = openTestStore();
  await store.writeChat("had-images", message({ images: [image("5")] }));
  await store.writeChat("had-none", message());
  assert.deepStrictEqual(
    await store.deleteChat(["had-none", "had-images", "never-stored"]),
    [{ id: "had-images", gameId: "g1" }],
  );
  assert.strictEqual(await stored("had-images"), undefined);
  assert.strictEqual(await stored("had-none"), undefined);
});

test("setNextGame points the channel's earlier games at the latest", async () => {
  const store = openTestStore();
  await store.writeGame("next-earlier", inChannel("901"));
  await store.writeGame(
    "next-marked",
    inChannel("901", { nextGameId: "next-before" }),
  );
  await store.writeGame("next-new", inChannel("901"));
  await store.writeGame("next-elsewhere", inChannel("902"));

  await store.setNextGame("901", "next-new");

  assert.strictEqual((await discordOf("next-earlier")).nextGameId, "next-new");
  // A pointer at a game that didn't last is put right
  assert.strictEqual((await discordOf("next-marked")).nextGameId, "next-new");
  assert.ok(!("nextGameId" in (await discordOf("next-new"))));
  assert.ok(!("nextGameId" in (await discordOf("next-elsewhere"))));
});

test("deleteGame clears the pointers to the game", async () => {
  const store = openTestStore();
  await store.writeGame(
    "pointing",
    inChannel("908", { nextGameId: "cancelled" }),
  );
  await store.writeGame(
    "pointing-on",
    inChannel("908", { nextGameId: "lasting" }),
  );
  await store.writeGame("cancelled", inChannel("908"));

  await store.deleteGame("cancelled");

  assert.deepStrictEqual(await discordOf("pointing"), {
    channelId: "908",
    guildId: "800",
    exists: true,
  });
  assert.strictEqual((await discordOf("pointing-on")).nextGameId, "lasting");
});

test("a game written again keeps which came next", async () => {
  const store = openTestStore();
  await store.writeGame(
    "kept-next",
    inChannel("903", { nextGameId: "after-it" }),
  );

  await store.writeGameKeepingPlayers("kept-next", inChannel("903"));
  assert.strictEqual((await discordOf("kept-next")).nextGameId, "after-it");

  await store.writeGameKeepingPlayers("kept-next", documents(null));
  const discord = await discordOf("kept-next");
  assert.strictEqual(discord.nextGameId, "after-it");
  assert.strictEqual(discord.exists, false);
});

test("deleteGame deletes that game's chat and no other's", async () => {
  const store = openTestStore();
  await store.writeGame("chatty", inChannel("904"));
  // More than one batch can delete
  const ids = Array.from({ length: 501 }, (_, i) => `chatty-${i}`);
  for (let start = 0; start < ids.length; start += 500) {
    const batch = db.batch();
    for (const id of ids.slice(start, start + 500)) {
      batch.set(chat(id), message({ gameId: "chatty" }));
    }
    await batch.commit();
  }
  await store.writeChat("quiet", message({ gameId: "other" }));

  await store.deleteGame("chatty");

  const left = await db
    .collection("c_chat")
    .where("gameId", "==", "chatty")
    .get();
  assert.strictEqual(left.size, 0);
  assert.strictEqual((await chat("quiet").get()).exists, true);
  assert.strictEqual(await discordOf("chatty"), undefined);
});

test("channelGames lists the channel's games, oldest first", async () => {
  const store = openTestStore();
  const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  for (const [id, channelId, minute] of [
    ["listed-late", "905", 2],
    ["listed-early", "905", 1],
    ["listed-elsewhere", "906", 0],
  ]) {
    const { game, root } = inChannel(channelId);
    await store.writeGame(id, {
      game: { ...game, createdAt: at(minute) },
      root,
    });
  }

  assert.deepStrictEqual(await store.channelGames("905"), [
    { gameId: "listed-early", createdAt: at(1) },
    { gameId: "listed-late", createdAt: at(2) },
  ]);
  assert.deepStrictEqual(await store.channelGames("907"), []);
});

test("createChat leaves a stored message as it is", async () => {
  const store = openTestStore();
  assert.strictEqual(await store.createChat("created", message()), true);
  const again = message({ text: "other", plyIndex: null });
  assert.strictEqual(await store.createChat("created", again), false);

  const data = await stored("created");
  assert.strictEqual(data.text, "hello");
  assert.strictEqual(data.plyIndex, 2);
});
