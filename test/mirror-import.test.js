const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const h = require("./helpers");
const resign = require("../commands/resign");
const { importHistory } = require("../mirror/import");

const HEADER =
  '[Player1 "ann"][Player2 "bob"][Size "6"][Komi "0"][Opening "swap"]';
const HISTORIC = "16430994061108f8e";
const UNFINISHED = "1643099406120aaaa";
const ILLEGAL = "1643099406130bbbb";

const writePtn = (gameId, body) =>
  fs.writeFileSync(paths.ptnFile(gameId), `${HEADER} ${body}`);

const gameFile = (channelId) =>
  path.join(paths.channelDir(channelId), "meta", "game.json");

// An ended game with no channel, one with no result, one that can't be
// replayed, one ended in a channel that still has it, and one ongoing
async function fiveGames(t) {
  h.useTempRoot(t);
  writePtn(HISTORIC, "a6 f1 d4 a6> Sc5 b6- 0-R");
  writePtn(UNFINISHED, "a6 f1");
  writePtn(ILLEGAL, "a6 A1 d4 B2> 0-R");

  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const ended = h.seedGame(channel, { flatCounts: false }).gameId;
  await h.play(channel, ["a1", "e5"]);
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  fs.writeFileSync(
    path.join(paths.channelDir("900"), "meta", "discord.json"),
    JSON.stringify({ guildId: "g1", parentId: "500" }),
  );

  const other = h.fakeChannel("901", "Ann-🆚-Bob");
  const ongoing = h.seedGame(other).gameId;
  await h.play(other, ["a1"]);

  return { ended, ongoing };
}

function fakeStore() {
  const calls = [];
  return {
    calls,
    async importGame(gameId, documents) {
      calls.push([gameId, documents]);
    },
  };
}

// Never waits, and notes what it was asked to wait
function fakeSleep() {
  const waits = [];
  const sleep = async (ms) => waits.push(ms);
  return { waits, sleep };
}

function run(store, options) {
  return importHistory({
    store,
    log: () => {},
    sleep: fakeSleep().sleep,
    ...options,
  });
}

function assertSummary(summary, { ended, ongoing }) {
  assert.deepStrictEqual(summary, {
    imported: [HISTORIC, ended].sort(),
    ongoing: [ongoing],
    noResult: [UNFINISHED],
    failed: [
      { gameId: ILLEGAL, reason: `Can't replay ${ILLEGAL}: Invalid move` },
    ],
    aborted: false,
  });
}

test("the ended games are imported, and the rest are listed", async (t) => {
  const games = await fiveGames(t);
  const store = fakeStore();
  assertSummary(await run(store), games);

  const written = new Map(store.calls);
  assert.strictEqual(store.calls.length, 2);
  assert.strictEqual(written.get(HISTORIC).game.discord, null);
  assert.deepStrictEqual(written.get(HISTORIC).game.config.discordIds, [
    null,
    null,
  ]);

  const { game, root } = written.get(games.ended);
  const { player1Id, player2Id } = JSON.parse(
    fs.readFileSync(gameFile("900"), "utf8"),
  );
  assert.deepStrictEqual(game.config.discordIds, [player1Id, player2Id]);
  assert.strictEqual(game.config.flatCounts, false);
  assert.deepStrictEqual(game.discord, {
    guildId: "g1",
    parentId: "500",
    channelId: "900",
    exists: true,
  });
  assert.strictEqual(game.state.result, "0-1");
  assert.deepStrictEqual(
    root.plies.map(({ ply }) => ply),
    ["a1", "e5"],
  );
});

test("a channel with no discord.json gives no discord", async (t) => {
  const { ended } = await fiveGames(t);
  fs.rmSync(path.join(paths.channelDir("900"), "meta", "discord.json"));
  const store = fakeStore();
  await run(store);
  const { game } = new Map(store.calls).get(ended);
  assert.strictEqual(game.discord, null);
  assert.deepStrictEqual(game.config.discordIds, ["111", "222"]);
});

test("a dry run lists the same games and writes nothing", async (t) => {
  const games = await fiveGames(t);
  const store = fakeStore();
  const { waits, sleep } = fakeSleep();
  assertSummary(await run(store, { dryRun: true, sleep }), games);
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(waits, []);
});

test("running again writes the same documents", async (t) => {
  await fiveGames(t);
  const first = fakeStore();
  const second = fakeStore();
  await run(first);
  await run(second);
  assert.deepStrictEqual(second.calls, first.calls);
});

test("writes are at least a twentieth of a second apart", async (t) => {
  await fiveGames(t);
  writePtn("1643099406140cccc", "a6 f1 0-R");
  const events = [];
  await run(
    { importGame: async () => events.push("write") },
    { sleep: async (ms) => events.push(ms) },
  );
  assert.deepStrictEqual(events, ["write", 50, "write", 50, "write"]);
});

test("a write that fails is listed, and the run goes on", async (t) => {
  const { ended } = await fiveGames(t);
  const summary = await run({
    async importGame(gameId) {
      if (gameId === HISTORIC) throw new Error("unavailable");
    },
  });
  assert.deepStrictEqual(summary.imported, [ended]);
  assert.deepStrictEqual(summary.failed[0], {
    gameId: HISTORIC,
    reason: "unavailable",
    write: true,
  });
  assert.strictEqual(summary.failed.length, 2);
  assert.strictEqual(summary.aborted, false);
});

// Ended games with ids in order, from the given number
function manyGames(t, count) {
  h.useTempRoot(t);
  return Array.from({ length: count }, (_, i) => {
    const gameId = `${1643099406200 + i}dddd`;
    writePtn(gameId, "a6 f1 0-R");
    return gameId;
  });
}

// Rejects the writes that fails() picks, counting from 1
function failingStore(fails = () => true) {
  const attempted = [];
  return {
    attempted,
    async importGame(gameId) {
      attempted.push(gameId);
      if (fails(attempted.length)) throw new Error("unavailable");
    },
  };
}

test("the run stops after 10 failed writes in a row", async (t) => {
  const gameIds = manyGames(t, 13);
  const store = failingStore();
  const logged = [];
  const summary = await run(store, { log: (line) => logged.push(line) });

  assert.strictEqual(summary.aborted, true);
  assert.deepStrictEqual(store.attempted, gameIds.slice(0, 10));
  assert.deepStrictEqual(summary.imported, []);
  assert.deepStrictEqual(
    summary.failed,
    gameIds
      .slice(0, 10)
      .map((gameId) => ({ gameId, reason: "unavailable", write: true })),
  );
  // Each is logged as it happens
  assert.deepStrictEqual(
    logged,
    gameIds.slice(0, 10).map((id) => `Couldn't write ${id}: unavailable`),
  );
});

test("failed writes with successes between don't stop the run", async (t) => {
  const gameIds = manyGames(t, 30);
  const store = failingStore((write) => write % 10 !== 0);
  const summary = await run(store);

  assert.strictEqual(summary.aborted, false);
  assert.deepStrictEqual(store.attempted, gameIds);
  assert.strictEqual(summary.imported.length, 3);
  assert.strictEqual(summary.failed.length, 27);
});

test("files that can't be read don't count towards stopping", async (t) => {
  const gameIds = manyGames(t, 25);
  // 9 failed writes, 11 unreadable files, then 5 more games
  const unreadable = gameIds.slice(9, 20);
  unreadable.forEach((gameId) => writePtn(gameId, "a6 A1 d4 B2> 0-R"));
  const store = failingStore((write) => write <= 9);
  const summary = await run(store);

  assert.strictEqual(summary.aborted, false);
  assert.deepStrictEqual(summary.imported, gameIds.slice(20));
  assert.deepStrictEqual(
    summary.failed.filter(({ write }) => !write).map(({ gameId }) => gameId),
    unreadable,
  );
});

test("unreadable files neither break nor extend a run of failures", async (t) => {
  const gameIds = manyGames(t, 25);
  gameIds
    .slice(9, 20)
    .forEach((gameId) => writePtn(gameId, "a6 A1 d4 B2> 0-R"));
  const store = failingStore();
  const summary = await run(store);

  assert.strictEqual(summary.aborted, true);
  assert.deepStrictEqual(store.attempted, [
    ...gameIds.slice(0, 9),
    gameIds[20],
  ]);
});

test("each game is read after the pause, just before its write", async (t) => {
  const [first, second] = manyGames(t, 2);
  const store = fakeStore();
  // A change made during the pause is in what's written
  await run(store, { sleep: async () => writePtn(second, "a6 f1 e5 0-R") });
  const written = new Map(store.calls);
  assert.strictEqual(written.get(first).root.plies.length, 2);
  assert.strictEqual(written.get(second).root.plies.length, 3);
});

test("a damaged game.json is logged with its channel", async (t) => {
  const games = await fiveGames(t);
  fs.mkdirSync(path.join(paths.channelDir("902"), "meta"), { recursive: true });
  fs.writeFileSync(gameFile("902"), "{");
  const logged = [];
  const store = fakeStore();
  assertSummary(await run(store, { log: (line) => logged.push(line) }), games);
  assert.strictEqual(logged.length, 1);
  assert.match(logged[0], /channel 902/);
});
