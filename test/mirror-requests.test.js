const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const { inspect } = require("node:util");
const path = require("path");
const { PermissionFlagsBits, PermissionsBitField } = require("discord.js");
const paths = require("../paths");
const util = require("../util");
const seeks = require("../seeks");
const { gameEvents } = require("../events");
const { createHandler, MAX_AGE_MS } = require("../mirror/requests");
const { parsePtn } = require("../mirror/ptn");
const resign = require("../commands/resign");
const draw = require("../commands/draw");
const rematch = require("../commands/rematch");
const mirrorModule = require("../mirror/index");
const h = require("./helpers");

const NOW = 1_700_000_000_000;
const GUILD = "10";
const HOME = "500";
const THREAD = "900";

const ann = () => h.fakeMember("111", "Ann");

const discordError = (code) =>
  Object.assign(new Error(`Discord ${code}`), { code });

const tick = () => new Promise((resolve) => setImmediate(resolve));

const TOO_FAST = "You're starting games too quickly. Try again in a moment.";
const TOO_MANY = "Too many requests at once. Try again in a moment.";
const GAMELESS = ["newGame", "joinSeek", "cancelSeek"];

// A world with a game in a thread, a home channel, and Ann and Bob linked
function setup(t, { seed, config, chat } = {}) {
  const root = h.useTempRoot(t);
  // Nothing on disk, so this forgets the last test's seeks
  seeks.load();
  const channel = h.fakeChannel(THREAD, "Ann-🆚-Bob");
  const home = h.fakeChannel(HOME, "tak-challenges");
  channel.guildId = home.guildId = GUILD;
  const game = h.seedGame(channel, seed);

  const channels = new Map([
    [THREAD, channel],
    [HOME, home],
  ]);
  const members = new Map(
    [
      ["111", "Ann"],
      ["222", "Bob"],
      ["333", "Cy"],
      ["999", "takBot"],
      ["888", "OtherBot"],
    ].map(([id, name]) => [id, h.fakeMember(id, name)]),
  );
  members.get("999").user.bot = true;
  members.get("888").user.bot = true;
  const fetchFrom = (map) => async (id) => {
    if (!map.has(id)) throw discordError(10007);
    return map.get(id);
  };
  // As discord.js does, a fetch that isn't forced is answered from the cache,
  // which still holds those who have left
  const cache = new Map(members);
  const memberFetches = [];
  const guild = {
    members: {
      async fetch(options) {
        memberFetches.push(options);
        return fetchFrom(options.force ? members : cache)(options.user);
      },
    },
  };
  home.guild = guild;
  const client = {
    channels: { fetch: fetchFrom(channels) },
    guilds: { fetch: fetchFrom(new Map([[GUILD, guild]])) },
  };

  const finished = [];
  const claimed = new Set();
  const store = {
    async claimRequest(id) {
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    async finishRequest(id, outcome) {
      finished.push({ id, ...outcome });
    },
    async linkedUid(discordId) {
      return { 111: "u-ann", 222: "u-bob", 333: "u-cy" }[discordId] ?? null;
    },
    async gameChannel(gameId) {
      return gameId === game.gameId
        ? { channelId: THREAD, guildId: GUILD }
        : null;
    },
  };

  const errors = [];
  const clock = { time: NOW };
  const handle = createHandler({
    store,
    config: config || {
      guilds: { [GUILD]: { homeChannelId: HOME } },
    },
    client,
    chat,
    onError: (err) => errors.push(err),
    now: () => clock.time,
  });

  let count = 0;
  const request = (type, payload, extra = {}) => ({
    id: `r${++count}`,
    type,
    uid: "u-ann",
    discordId: "111",
    gameId: GAMELESS.includes(type) ? null : game.gameId,
    payload,
    createdAt: { toMillis: () => NOW - 1000 },
    ...extra,
  });
  const asBob = { uid: "u-bob", discordId: "222" };

  return {
    root,
    channel,
    home,
    game,
    channels,
    members,
    memberFetches,
    client,
    store,
    finished,
    errors,
    handle,
    request,
    asBob,
    clock,
  };
}

// Every file takBot keeps, with its content
function snapshot(dir) {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, snapshot(file));
    else files[file] = fs.readFileSync(file, "utf8");
  }
  return files;
}

const plies = (gameId) =>
  parsePtn(fs.readFileSync(paths.ptnFile(gameId), "utf8")).plies.map(
    ({ ply }) => ply,
  );

async function assertRejected(world, request, reason) {
  const before = snapshot(world.root);
  await world.handle(request);
  assert.deepStrictEqual(world.finished, [
    { id: request.id, status: "rejected", reason },
  ]);
  assert.deepStrictEqual(snapshot(world.root), before);
}

const movePayload = { ply: "a1", plyIndex: 0 };

test("a request that can't be claimed is left alone", async (t) => {
  const world = setup(t);
  t.mock.method(world.store, "claimRequest", async () => false);
  const before = snapshot(world.root);
  await world.handle(world.request("move", movePayload));
  assert.deepStrictEqual(world.finished, []);
  assert.deepStrictEqual(snapshot(world.root), before);
});

test("a request delivered twice is carried out once", async (t) => {
  const world = setup(t);
  const request = world.request("draw", { plyIndex: 0 });
  await Promise.all([world.handle(request), world.handle(request)]);
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.strictEqual(world.channel.sent.length, 1);
});

test("an old request has expired", async (t) => {
  const world = setup(t);
  await assertRejected(
    world,
    world.request("move", movePayload, {
      createdAt: { toMillis: () => NOW - MAX_AGE_MS - 1 },
    }),
    "Expired",
  );
  assert.strictEqual(MAX_AGE_MS, 5 * 60e3);
});

const invalid = [
  ["an unknown type", "kick", {}],
  ["an inherited name as type", "toString", {}],
  ["no payload", "move", null],
  ["a list as payload", "rematch", []],
  ["a ply that isn't a string", "move", { ply: 1, plyIndex: 0 }],
  ["a move with no plyIndex", "move", { ply: "a1" }],
  ["a plyIndex that isn't a number", "undo", { plyIndex: "0" }],
  ["a draw with no plyIndex", "draw", {}],
  ["a resignation with no plyIndex", "resign", {}],
  ["a join naming no seek", "joinSeek", {}],
  ["a cancel naming no seek", "cancelSeek", {}],
  ["a seekId that isn't a string", "joinSeek", { seekId: 1 }],
  ["an empty seekId", "cancelSeek", { seekId: "" }],
  ["a seekId of 65 characters", "joinSeek", { seekId: "x".repeat(65) }],
  ["a join with more than a seekId", "joinSeek", { seekId: "1", size: 5 }],
  ["an opponentId that isn't a string", "newGame", { opponentId: 222 }],
  ["an opponentId that isn't an id", "newGame", { opponentId: "" }],
  ["a map as an option", "newGame", { opponentId: "222", size: {} }],
  ["a list as an option", "newGame", { opponentId: "222", tps: ["x"] }],
];
for (const [what, type, payload] of invalid) {
  test(`${what} is an invalid request`, async (t) => {
    const world = setup(t);
    await assertRejected(
      world,
      world.request(type, payload),
      "Invalid request",
    );
  });
}

test("a game request without a game is invalid", async (t) => {
  const world = setup(t);
  await assertRejected(
    world,
    world.request("move", movePayload, { gameId: null }),
    "Invalid request",
  );
});

for (const type of ["joinSeek", "cancelSeek"]) {
  test(`a ${type} naming a game is invalid`, async (t) => {
    const world = setup(t);
    await assertRejected(
      world,
      world.request(type, { seekId: "1" }, { gameId: world.game.gameId }),
      "Invalid request",
    );
  });
}

for (const [what, who] of [
  ["another user's Discord id", { discordId: "222" }],
  ["an unlinked Discord id and no uid", { discordId: "888", uid: null }],
  ["no Discord id", { discordId: undefined }],
]) {
  test(`${what} is not the caller's account`, async (t) => {
    const world = setup(t);
    await assertRejected(
      world,
      world.request("move", movePayload, who),
      "Not your Discord account",
    );
  });
}

const unavailable = [
  [
    "a game that isn't mirrored",
    (w) => (w.store.gameChannel = async () => null),
  ],
  [
    "a game in another server",
    (w) =>
      (w.store.gameChannel = async () => ({
        channelId: THREAD,
        guildId: "11",
      })),
  ],
  ["a game whose thread is gone", (w) => w.channels.delete(THREAD)],
  [
    "a game its thread no longer names",
    (w) =>
      (w.store.gameChannel = async () => ({
        channelId: HOME,
        guildId: GUILD,
      })),
  ],
];
for (const [what, arrange] of unavailable) {
  test(`${what} is unavailable`, async (t) => {
    const world = setup(t);
    arrange(world);
    await assertRejected(
      world,
      world.request("move", movePayload),
      "Game unavailable",
    );
  });
}

for (const [what, config, arrange] of [
  ["no home channel configured", { guilds: { [GUILD]: {} } }],
  ["a home channel that's gone", undefined, (w) => w.channels.delete(HOME)],
  [
    "a home channel in another server",
    undefined,
    (w) => (w.home.guildId = "11"),
  ],
]) {
  test(`a new game with ${what} is unavailable`, async (t) => {
    const world = setup(t, { config });
    arrange?.(world);
    await assertRejected(
      world,
      world.request("newGame", { opponentId: "222" }),
      "Game unavailable",
    );
  });
}

test("a caller who has left the server is refused", async (t) => {
  const world = setup(t);
  world.members.delete("111");
  await assertRejected(
    world,
    world.request("move", movePayload),
    "Not in the server",
  );
});

test("an opponent who isn't in the server is refused", async (t) => {
  const world = setup(t);
  await assertRejected(
    world,
    world.request("newGame", { opponentId: "444" }),
    "Opponent not in the server",
  );
});

test("members are asked of Discord, not the cache", async (t) => {
  const world = setup(t);
  await world.handle(world.request("newGame", { opponentId: "222" }));
  assert.deepStrictEqual(world.memberFetches, [
    { user: "111", force: true },
    { user: "222", force: true },
  ]);
});

test("a ply of 500 characters is taken", async (t) => {
  const world = setup(t);
  const ply = `a1 {${"x".repeat(495)}}`;
  assert.strictEqual(ply.length, 500);
  await world.handle(world.request("move", { ply, plyIndex: 0 }));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
});

test("a ply of 501 characters is an invalid request", async (t) => {
  const world = setup(t);
  const ply = `a1 {${"x".repeat(496)}}`;
  assert.strictEqual(ply.length, 501);
  await assertRejected(
    world,
    world.request("move", { ply, plyIndex: 0 }),
    "Invalid request",
  );
});

for (const [type, payload] of [
  ["move", { ply: "a1", plyIndex: 1 }],
  ["undo", { plyIndex: 1 }],
  ["draw", { plyIndex: 1 }],
  ["resign", { plyIndex: 1 }],
]) {
  test(`${type} at the wrong ply is out of sync`, async (t) => {
    const world = setup(t);
    await assertRejected(world, world.request(type, payload), "Out of sync");
  });
}

test("takBot's own refusal is the reason", async (t) => {
  const world = setup(t);
  await assertRejected(
    world,
    world.request("move", movePayload, world.asBob),
    "You are not the active player.",
  );
  assert.strictEqual(world.channel.sent.length, 0);
});

for (const [who, id] of [
  ["takBot", "999"],
  ["another bot", "888"],
]) {
  test(`a new game against ${who} is refused`, async (t) => {
    const world = setup(t);
    await assertRejected(
      world,
      world.request("newGame", { opponentId: id }),
      "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!",
    );
  });
}

test("a move is applied", async (t) => {
  const world = setup(t);
  await world.handle(world.request("move", movePayload));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.deepStrictEqual(plies(world.game.gameId), ["a1"]);
  assert.strictEqual(gameEvents.listenerCount("changed"), 0);
});

test("an undo is applied", async (t) => {
  const world = setup(t);
  await h.play(world.channel, ["a1"]);
  await world.handle(world.request("undo", { plyIndex: 1 }));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.deepStrictEqual(plies(world.game.gameId), []);
});

test("a draw is offered", async (t) => {
  const world = setup(t);
  await world.handle(world.request("draw", { plyIndex: 0 }));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  const saved = util.getGameData({ channel: world.channel });
  assert.strictEqual(saved.drawOffer.playerId, "111");
});

test("a resignation ends the game", async (t) => {
  const world = setup(t);
  await world.handle(world.request("resign", { plyIndex: 0 }));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.strictEqual(util.isGameOngoing({ channel: world.channel }), false);
});

test("a rematch names the new game", async (t) => {
  const world = setup(t);
  await resign.execute(h.interaction(world.channel, ann()));
  await world.handle(world.request("rematch", {}));
  const { gameId } = util.getGameData({ channel: world.channel });
  assert.notStrictEqual(gameId, world.game.gameId);
  assert.deepStrictEqual(world.finished, [
    { id: "r1", status: "done", result: { gameId, channelId: THREAD } },
  ]);
});

test("a new game starts in a thread of the home channel and is named", async (t) => {
  const world = setup(t);
  await world.handle(
    world.request("newGame", {
      opponentId: "222",
      color: "white",
      size: 4,
      komi: 2,
      tps: null,
      blind: true,
      theme: "classic",
      surprise: { any: "thing" },
    }),
  );
  const thread = world.home.createdThreads[0];
  const saved = util.getGameData({ channel: thread });
  assert.deepStrictEqual(world.finished, [
    {
      id: "r1",
      status: "done",
      result: { gameId: saved.gameId, channelId: thread.id },
    },
  ]);
  assert.strictEqual(saved.player1Id, "111");
  assert.strictEqual(saved.player2Id, "222");
  assert.strictEqual(saved.size, 4);
  assert.strictEqual(saved.komi, 2);
  assert.strictEqual(saved.blind, undefined);
});

test("a new game's random color is left to takBot", async (t) => {
  const world = setup(t);
  await world.handle(
    world.request("newGame", { opponentId: "222", color: "random" }),
  );
  assert.strictEqual(world.finished[0].status, "done");
});

test("a new game in a home channel that holds a game is named once it starts", async (t) => {
  const world = setup(t);
  await resign.execute(
    h.interaction(world.channel, h.fakeMember("111", "Ann")),
  );
  const config = { guilds: { [GUILD]: { homeChannelId: THREAD } } };
  const handle = createHandler({
    store: world.store,
    config,
    client: world.client,
    now: () => NOW,
  });
  await handle(world.request("newGame", { opponentId: "222" }));
  const { gameId } = util.getGameData({ channel: world.channel });
  assert.deepStrictEqual(world.finished, [
    { id: "r1", status: "done", result: { gameId, channelId: THREAD } },
  ]);
});

test("two moves at one ply are taken in order, and the second is out of sync", async (t) => {
  const world = setup(t);
  // The first is the slower to be checked, and still goes first
  const linkedUid = world.store.linkedUid;
  let calls = 0;
  world.store.linkedUid = async (id) => {
    if (++calls === 1) await new Promise((resolve) => setImmediate(resolve));
    return linkedUid(id);
  };
  await Promise.all([
    world.handle(world.request("move", movePayload)),
    world.handle(world.request("move", { ply: "b2", plyIndex: 0 })),
  ]);
  assert.deepStrictEqual(world.finished, [
    { id: "r1", status: "done" },
    { id: "r2", status: "rejected", reason: "Out of sync" },
  ]);
  assert.deepStrictEqual(plies(world.game.gameId), ["a1"]);
});

test("a channel's next action waits for the one running", async (t) => {
  const world = setup(t);
  const send = world.channel.send;
  let release;
  world.channel.send = async (content) => {
    await new Promise((resolve) => (release = resolve));
    return send(content);
  };
  await world.handle(world.request("move", movePayload));
  world.channel.send = send;
  const next = world.handle(
    world.request("move", { ply: "b2", plyIndex: 1 }, world.asBob),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(world.finished.length, 1);
  release();
  await next;
  assert.deepStrictEqual(plies(world.game.gameId), ["a1", "b2"]);
});

test("a game whose thread now holds its rematch is unavailable", async (t) => {
  const world = setup(t);
  await resign.execute(h.interaction(world.channel, ann()));
  await rematch.execute(h.interaction(world.channel, ann()));
  await assertRejected(
    world,
    world.request("move", movePayload),
    "Game unavailable",
  );
});

test("a rematch made while the request is being checked is not moved in", async (t) => {
  const world = setup(t);
  await resign.execute(h.interaction(world.channel, ann()));
  const guild = await world.client.guilds.fetch(GUILD);
  const fetchMember = guild.members.fetch;
  let before;
  guild.members.fetch = async (options) => {
    await rematch.execute(h.interaction(world.channel, ann()));
    before = snapshot(world.root);
    return fetchMember(options);
  };
  await world.handle(world.request("move", movePayload, world.asBob));
  assert.deepStrictEqual(world.finished, [
    { id: "r1", status: "rejected", reason: "Game unavailable" },
  ]);
  assert.deepStrictEqual(snapshot(world.root), before);
});

test("a move is done once made, though Discord never answers", async (t) => {
  const world = setup(t);
  world.channel.send = () => new Promise(() => {});
  await world.handle(world.request("move", movePayload));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.deepStrictEqual(plies(world.game.gameId), ["a1"]);
});

test("an action that throws is reported and rejected", async (t) => {
  const world = setup(t);
  const failure = new Error("boom");
  t.mock.method(util, "handleMove", async () => {
    throw failure;
  });
  await assertRejected(
    world,
    world.request("move", movePayload),
    "Something went wrong.",
  );
  assert.deepStrictEqual(world.errors, [failure]);
});

test("a store that fails is reported and the request rejected", async (t) => {
  const world = setup(t);
  const failure = new Error("offline");
  world.store.linkedUid = async () => {
    throw failure;
  };
  await assertRejected(
    world,
    world.request("move", movePayload),
    "Something went wrong.",
  );
  assert.deepStrictEqual(world.errors, [failure]);
});

test("a claim or a finish that fails is reported, not thrown", async (t) => {
  const world = setup(t);
  const failure = new Error("gone");
  world.store.finishRequest = async () => {
    throw failure;
  };
  await world.handle(world.request("draw", { plyIndex: 0 }));
  world.store.claimRequest = async () => {
    throw failure;
  };
  await world.handle(world.request("draw", { plyIndex: 0 }));
  assert.deepStrictEqual(world.errors, [failure, failure]);
});

// Each ends the game with its last step a rename, which Discord may hold back
// for minutes
for (const [how, seed, before, type, payload] of [
  ["a resignation", {}, async () => {}, "resign", { plyIndex: 0 }],
  [
    "an accepted draw",
    {},
    (w) => draw.execute(h.interaction(w.channel, h.fakeMember("222", "Bob"))),
    "draw",
    { plyIndex: 0 },
  ],
  [
    "a game-ending move",
    { size: 3 },
    (w) => h.play(w.channel, ["a3", "a1", "b1", "b3"]),
    "move",
    { ply: "c1", plyIndex: 4 },
  ],
]) {
  test(
    `a rematch after ${how} doesn't wait for the rename`,
    {
      timeout: 5000,
    },
    async (t) => {
      const world = setup(t, { seed });
      await before(world);
      world.channel.setName = () => new Promise(() => {});
      await Promise.all([
        world.handle(world.request(type, payload)),
        world.handle(world.request("rematch", {})),
      ]);
      const { gameId } = util.getGameData({ channel: world.channel });
      assert.deepStrictEqual(world.finished, [
        { id: "r1", status: "done" },
        { id: "r2", status: "done", result: { gameId, channelId: THREAD } },
      ]);
    },
  );

  test(`${how}'s delete timer doesn't land on the rematch`, async (t) => {
    const world = setup(t, { seed });
    await before(world);
    const send = world.channel.send;
    let release;
    world.channel.send = async (content) => {
      const text = content.content || content;
      if (/self-destruct/.test(text)) {
        await new Promise((resolve) => (release = resolve));
      }
      return send(content);
    };
    await world.handle(world.request(type, payload));
    const next = world.handle(world.request("rematch", {}));
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await next;
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(world.finished[1].status, "done");
    const timer = path.join(paths.channelDir(THREAD), "timers", "delete.json");
    assert.strictEqual(fs.existsSync(timer), false);
  });
}

const outcomes = (world) =>
  Object.fromEntries(
    world.finished.map(({ id, status, reason }) => [id, reason || status]),
  );

const newGame = (world, extra) =>
  world.request("newGame", { opponentId: "222" }, extra);

test("a second new game while one is being started is refused", async (t) => {
  const world = setup(t);
  await Promise.all([
    world.handle(newGame(world)),
    world.handle(newGame(world)),
    world.handle(newGame(world, { uid: "u-cy", discordId: "333" })),
  ]);
  assert.deepStrictEqual(outcomes(world), {
    r1: "done",
    r2: TOO_FAST,
    r3: "done",
  });
  assert.strictEqual(world.home.createdThreads.length, 2);
});

test("a new game can be started again 30 seconds after the last", async (t) => {
  const world = setup(t);
  await world.handle(newGame(world));
  world.clock.time += 29_999;
  await world.handle(newGame(world));
  await world.handle(newGame(world, { uid: "u-cy", discordId: "333" }));
  // The refusal doesn't start the 30 seconds over
  world.clock.time += 1;
  await world.handle(newGame(world));
  assert.deepStrictEqual(outcomes(world), {
    r1: "done",
    r2: TOO_FAST,
    r3: "done",
    r4: "done",
  });
});

test("a new game that's refused doesn't count against the limit", async (t) => {
  const world = setup(t);
  await world.handle(world.request("newGame", { opponentId: "444" }));
  await world.handle(newGame(world, { uid: "u-bob" }));
  await world.handle(newGame(world));
  assert.deepStrictEqual(outcomes(world), {
    r1: "Opponent not in the server",
    r2: "Not your Discord account",
    r3: "done",
  });
});

test("an account may have five requests in flight", async (t) => {
  const world = setup(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { gameChannel } = world.store;
  world.store.gameChannel = async (id) => {
    await held;
    return gameChannel(id);
  };
  const draws = (extra) => world.request("draw", { plyIndex: 0 }, extra);
  const first = [1, 2, 3, 4, 5, 6, 7].map(() => world.handle(draws()));
  const other = world.handle(draws(world.asBob));
  await tick();
  await tick();
  assert.deepStrictEqual(outcomes(world), { r6: TOO_MANY, r7: TOO_MANY });
  release();
  await Promise.all([...first, other]);
  assert.strictEqual(Object.keys(outcomes(world)).length, 8);
  assert.notStrictEqual(outcomes(world).r8, TOO_MANY);

  // Those finished no longer count
  await world.handle(draws());
  assert.notStrictEqual(outcomes(world).r9, TOO_MANY);
});

test("a burst is claimed eight at a time, in arrival order", async (t) => {
  const world = setup(t);
  const claims = [];
  const answers = [];
  world.store.claimRequest = (id) => {
    claims.push(id);
    return new Promise((resolve) => answers.push(resolve));
  };
  let isDone = false;
  const all = Promise.all(
    Array.from({ length: 30 }, () =>
      world.handle(world.request("draw", { plyIndex: 0 })),
    ),
  ).then(() => (isDone = true));
  let most = 0;
  while (!isDone) {
    await tick();
    most = Math.max(most, answers.length);
    answers.shift()?.(false);
  }
  await all;
  assert.strictEqual(most, 8);
  assert.deepStrictEqual(
    claims,
    Array.from({ length: 30 }, (_, i) => `r${i + 1}`),
  );
});

test("a burst of moves in a thread is carried out in order", async (t) => {
  const world = setup(t);
  // Each of the store's calls takes a while, and they're counted
  let open = 0;
  let most = 0;
  for (const name of Object.keys(world.store)) {
    const call = world.store[name];
    world.store[name] = async (...args) => {
      most = Math.max(most, ++open);
      await tick();
      open--;
      return call(...args);
    };
  }
  const moves = ["a1", "e5", "a2", "e4", "a3", "e3", "b1", "d5", "b2", "d4"];
  await Promise.all(
    moves.map((ply, plyIndex) =>
      world.handle(
        world.request(
          "move",
          { ply, plyIndex },
          plyIndex % 2 ? world.asBob : {},
        ),
      ),
    ),
  );
  assert.deepStrictEqual(
    world.finished.map(({ status }) => status),
    moves.map(() => "done"),
  );
  assert.strictEqual(plies(world.game.gameId).length, moves.length);
  assert.strictEqual(most, 8);
});

test("requests waiting for a slow thread hold up no other channel", async (t) => {
  const world = setup(t);
  const send = world.channel.send;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  world.channel.send = async (content) => {
    await held;
    return send(content);
  };
  // Ten wait behind the first one's post
  await world.handle(world.request("move", movePayload));
  const waiting = [];
  for (let i = 0; i < 5; i++) {
    waiting.push(world.handle(world.request("draw", { plyIndex: 0 })));
    waiting.push(
      world.handle(world.request("draw", { plyIndex: 0 }, world.asBob)),
    );
  }
  await world.handle(newGame(world, { uid: "u-cy", discordId: "333" }));
  assert.strictEqual(outcomes(world).r12, "done");
  assert.strictEqual(world.finished.length, 2);
  release();
  await Promise.all(waiting);
  assert.strictEqual(world.finished.length, 12);
});

test("stopping leaves those not yet claimed pending", async (t) => {
  const world = setup(t);
  const claims = [];
  const answers = [];
  world.store.claimRequest = (id) => {
    claims.push(id);
    return new Promise((resolve) => answers.push(resolve));
  };
  const all = Array.from({ length: 12 }, () =>
    world.handle(world.request("draw", { plyIndex: 0 })),
  );
  await tick();
  world.handle.stop();
  await Promise.all(all.slice(8));
  answers.forEach((answer) => answer(false));
  await Promise.all(all);
  await world.handle(world.request("draw", { plyIndex: 0 }));
  assert.strictEqual(claims.length, 8);
  assert.deepStrictEqual(world.finished, []);
});

test("a request too large to be handed over is invalid", async (t) => {
  const world = setup(t);
  await assertRejected(world, { id: "r1", tooLarge: true }, "Invalid request");
});

for (const code of [10003, 10007, 10013, 50001]) {
  test(`Discord's ${code} isn't reported`, async (t) => {
    const world = setup(t);
    world.client.channels.fetch = async () => {
      throw discordError(code);
    };
    await assertRejected(
      world,
      world.request("move", movePayload),
      "Game unavailable",
    );
    assert.deepStrictEqual(world.errors, []);
  });
}

for (const [what, reason, arrange] of [
  [
    "a channel",
    "Game unavailable",
    (w, fail) => (w.client.channels.fetch = fail),
  ],
  [
    "a server",
    "Not in the server",
    (w, fail) => (w.client.guilds.fetch = fail),
  ],
  [
    "a member",
    "Not in the server",
    async (w, fail) =>
      ((await w.client.guilds.fetch(GUILD)).members.fetch = fail),
  ],
]) {
  test(`a failure to fetch ${what} is reported`, async (t) => {
    const world = setup(t);
    const failure = discordError(500);
    await arrange(world, async () => {
      throw failure;
    });
    await assertRejected(world, world.request("move", movePayload), reason);
    assert.deepStrictEqual(world.errors, [failure]);
  });
}

test("a new game that fails after its thread is made starts the 30 seconds", async (t) => {
  const world = setup(t);
  t.mock.method(console, "error", () => {});
  const { create } = world.home.threads;
  world.home.threads.create = (options) => {
    const thread = create(options);
    thread.members.add = async () => {
      throw new Error("no members");
    };
    return thread;
  };
  await world.handle(newGame(world));
  await world.handle(newGame(world));
  assert.deepStrictEqual(outcomes(world), {
    r1: "I wasn't able to create a new channel.",
    r2: TOO_FAST,
  });
  assert.strictEqual(world.home.createdThreads.length, 1);
  world.clock.time += 30_000;
  await world.handle(newGame(world));
  assert.strictEqual(world.home.createdThreads.length, 2);
});

test("a new game refused before any thread doesn't start the 30 seconds", async (t) => {
  const world = setup(t);
  await world.handle(
    world.request("newGame", { opponentId: "222", tps: "x2/x2 1 1" }),
  );
  await world.handle(world.request("newGame", { opponentId: "222", komi: 9 }));
  await world.handle(newGame(world));
  assert.deepStrictEqual(outcomes(world), {
    r1: "Invalid board size.",
    r2: "Invalid komi.",
    r3: "done",
  });
  assert.strictEqual(world.home.createdThreads.length, 1);
});

// A world whose game thread can be posted in, recording what is posted and
// what is handed to the chat mirror
function chatSetup(t, { chat } = {}) {
  const posted = [];
  const recorded = [];
  const world = setup(t, {
    chat:
      chat === undefined
        ? {
            record: (msg, author, gameId) =>
              recorded.push({ msg, author, gameId }),
          }
        : chat,
  });
  const webhook = {
    owner: { id: "999" },
    token: "secret",
    async send(options) {
      posted.push(options);
      return { id: `m${posted.length}` };
    },
  };
  // What every member may do in the thread and the home channel
  const allowed = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.SendMessagesInThreads,
  ]);
  // As discord.js does, a thread's permissions can't be told without its parent
  Object.assign(world.channel, {
    isThread: () => true,
    parentId: HOME,
    parent: world.home,
    permissionsFor() {
      return this.parent ? allowed : null;
    },
  });
  world.home.isThread = () => false;
  world.home.permissionsFor = () => allowed;
  world.home.fetchWebhooks = async () => new Map([["1", webhook]]);
  world.client.user = { id: "999" };
  for (const member of world.members.values()) {
    member.displayAvatarURL = ({ size }) => `${member.id}.png?${size}`;
    member.isCommunicationDisabled = () => false;
  }
  const say = (extra, text = "hello") => world.request("chat", { text }, extra);
  return { ...world, webhook, posted, recorded, say, allowed };
}

const asCy = { uid: "u-cy", discordId: "333" };

async function assertNotPosted(world, request, reason) {
  await assertRejected(world, request, reason);
  assert.deepStrictEqual(world.posted, []);
  assert.deepStrictEqual(world.recorded, []);
}

test("a chat message is posted as its sender and recorded", async (t) => {
  const world = chatSetup(t);
  await world.handle(world.say({}, "  hello there \n"));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.deepStrictEqual(world.posted, [
    {
      content: "hello there",
      username: "Ann",
      avatarURL: "111.png?128",
      threadId: THREAD,
      allowedMentions: { parse: [] },
    },
  ]);
  assert.deepStrictEqual(world.recorded, [
    {
      msg: { id: "m1" },
      author: { discordId: "111", name: "Ann", avatar: "111.png?128" },
      gameId: world.game.gameId,
    },
  ]);
  assert.strictEqual(world.channel.sent.length, 0);
});

test("a member who isn't playing may chat", async (t) => {
  const world = chatSetup(t);
  await world.handle(world.say(asCy));
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.strictEqual(world.posted[0].username, "Cy");
});

test("a message of 2,000 characters is posted, once trimmed", async (t) => {
  const world = chatSetup(t);
  await world.handle(world.say({}, ` ${"x".repeat(2000)} `));
  assert.strictEqual(world.posted[0].content.length, 2000);
});

for (const [what, payload] of [
  ["no text", {}],
  ["text that isn't a string", { text: 1 }],
  ["blank text", { text: " \n " }],
  ["text of 2,001 characters", { text: "x".repeat(2001) }],
]) {
  test(`a chat with ${what} is an invalid request`, async (t) => {
    const world = chatSetup(t);
    await assertNotPosted(
      world,
      world.request("chat", payload),
      "Invalid request",
    );
  });
}

for (const [what, extra, reason, arrange] of [
  [
    "that's old",
    { createdAt: { toMillis: () => NOW - MAX_AGE_MS - 1 } },
    "Expired",
  ],
  ["without a game", { gameId: null }, "Invalid request"],
  [
    "under another's Discord id",
    { discordId: "222" },
    "Not your Discord account",
  ],
  ["for a game that isn't mirrored", { gameId: "other" }, "Game unavailable"],
  [
    "for a game in another server",
    {},
    "Game unavailable",
    (w) =>
      (w.store.gameChannel = async () => ({
        channelId: THREAD,
        guildId: "11",
      })),
  ],
  [
    "from one who has left the server",
    {},
    "Not in the server",
    (w) => w.members.delete("111"),
  ],
]) {
  test(`a chat ${what} is not posted`, async (t) => {
    const world = chatSetup(t);
    arrange?.(world);
    await assertNotPosted(world, world.say(extra), reason);
  });
}

test("a chat is unavailable with chat mirroring off", async (t) => {
  const world = chatSetup(t, { chat: null });
  await assertNotPosted(world, world.say(), "Chat unavailable");
});

test("a chat for a game whose thread holds its rematch is unavailable", async (t) => {
  const world = chatSetup(t);
  await resign.execute(h.interaction(world.channel, ann()));
  await rematch.execute(h.interaction(world.channel, ann()));
  await assertNotPosted(world, world.say(), "Game unavailable");
});

test("a sixth chat within 15 seconds is refused", async (t) => {
  const world = chatSetup(t);
  for (let i = 0; i < 6; i++) await world.handle(world.say());
  assert.deepStrictEqual(outcomes(world), {
    r1: "done",
    r2: "done",
    r3: "done",
    r4: "done",
    r5: "done",
    r6: "Slow down",
  });
  assert.strictEqual(world.posted.length, 5);

  // Another account is counted apart
  await world.handle(world.say(asCy));
  world.clock.time += 14_999;
  await world.handle(world.say());
  // The refusals don't start the 15 seconds over
  world.clock.time += 1;
  await world.handle(world.say());
  assert.strictEqual(outcomes(world).r7, "done");
  assert.strictEqual(outcomes(world).r8, "Slow down");
  assert.strictEqual(outcomes(world).r9, "done");
});

test("a post that fails is reported, and chat unavailable", async (t) => {
  const world = chatSetup(t);
  // As discord.js makes it, naming the webhook and its token
  const failure = Object.assign(new Error("Missing Permissions"), {
    code: 50013,
    status: 403,
    url: "https://discord.com/api/v10/webhooks/1/sekrit-token",
    requestBody: { json: { content: "hello" } },
  });
  world.webhook.send = async () => {
    throw failure;
  };
  await assertNotPosted(world, world.say(), "Chat unavailable");
  const [error] = world.errors;
  assert.strictEqual(world.errors.length, 1);
  assert.deepStrictEqual(
    { message: error.message, code: error.code, status: error.status },
    { message: "Missing Permissions", code: 50013, status: 403 },
  );
  assert.ok(!("url" in error));
  assert.doesNotMatch(inspect(error, { depth: null }), /sekrit-token/);
});

test("a chat is recorded for its game though a rematch starts", async (t) => {
  const world = chatSetup(t);
  await resign.execute(h.interaction(world.channel, ann()));
  world.webhook.send = async () => {
    await rematch.execute(h.interaction(world.channel, ann()));
    return { id: "m1" };
  };
  await world.handle(world.say());
  assert.notStrictEqual(
    util.getGameData({ channel: world.channel }).gameId,
    world.game.gameId,
  );
  assert.strictEqual(world.recorded[0].gameId, world.game.gameId);
});

test("a chat is done only once posted", async (t) => {
  const world = chatSetup(t);
  let release;
  world.webhook.send = () => new Promise((resolve) => (release = resolve));
  const handled = world.handle(world.say());
  for (let i = 0; !release && i < 100; i++) await tick();
  assert.ok(release, "nothing was posted");
  assert.deepStrictEqual(world.finished, []);
  release({ id: "m1" });
  await handled;
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
});

// Make the game's channel the plain one it is, rather than a thread
const asPlainChannel = (w) => {
  w.channel.isThread = () => false;
  w.channel.fetchWebhooks = w.home.fetchWebhooks;
};

for (const [what, arrange] of [
  [
    "a member who is timed out",
    (w) => (w.members.get("111").isCommunicationDisabled = () => true),
  ],
  [
    "a member who can't send in threads",
    (w) => w.allowed.remove(PermissionFlagsBits.SendMessagesInThreads),
  ],
  [
    "a member who can't send in the channel",
    (w) => {
      asPlainChannel(w);
      w.allowed.remove(PermissionFlagsBits.SendMessages);
    },
  ],
  [
    "a member who can't view the channel",
    (w) => w.allowed.remove(PermissionFlagsBits.ViewChannel),
  ],
  [
    "a member whose permissions can't be told",
    (w) => (w.channel.permissionsFor = () => null),
  ],
]) {
  test(`a chat from ${what} is not posted`, async (t) => {
    const world = chatSetup(t);
    arrange(world);
    await assertNotPosted(world, world.say(), "Not allowed to post");
  });
}

test("each kind of channel needs only its own send permission", async (t) => {
  const inThread = chatSetup(t);
  inThread.allowed.remove(PermissionFlagsBits.SendMessages);
  await inThread.handle(inThread.say());
  assert.strictEqual(inThread.posted.length, 1);

  const plain = chatSetup(t);
  asPlainChannel(plain);
  plain.allowed.remove(PermissionFlagsBits.SendMessagesInThreads);
  await plain.handle(plain.say());
  assert.strictEqual(plain.posted.length, 1);
});

test("a thread's uncached parent is fetched to tell permissions", async (t) => {
  const world = chatSetup(t);
  world.channel.parent = null;
  const fetch = world.client.channels.fetch;
  // As discord.js does, fetching the parent caches it for the thread
  world.client.channels.fetch = async (id) => {
    const found = await fetch(id);
    if (id === HOME) world.channel.parent = found;
    return found;
  };
  await world.handle(world.say());
  assert.deepStrictEqual(world.finished, [{ id: "r1", status: "done" }]);
  assert.strictEqual(world.posted.length, 1);
});

test("a chat in a thread whose parent can't be had is unavailable", async (t) => {
  const world = chatSetup(t);
  world.channel.parent = null;
  world.channels.delete(HOME);
  await assertNotPosted(world, world.say(), "Chat unavailable");
});

const answer = (world, id) => {
  const { id: _, ...outcome } = world.finished.find((each) => each.id === id);
  return outcome;
};

// Ann's open game, posted by request
async function postSeek(world, payload = { size: 5 }) {
  const request = world.request("newGame", payload);
  await world.handle(request);
  const { status, result } = answer(world, request.id);
  assert.strictEqual(status, "done");
  return seeks.get(result.seekId);
}

// Send a request, and give takBot's answer
async function send(world, type, payload, who) {
  const request = world.request(type, payload, who);
  await world.handle(request);
  return answer(world, request.id);
}

const rejected = (reason) => ({ status: "rejected", reason });

for (const [what, payload] of [
  ["no opponent", { size: 5, komi: 2, color: "random", surprise: 1 }],
  ["a null opponent", { opponentId: null, size: 5, komi: 2 }],
]) {
  test(`a new game with ${what} posts an open game in the home channel`, async (t) => {
    const world = setup(t);
    const answered = await send(world, "newGame", payload);
    const [seek] = seeks.all();
    assert.deepStrictEqual(answered, {
      status: "done",
      result: {
        seekId: seek.id,
        channelId: HOME,
        messageId: seek.messageId,
        listed: true,
      },
    });
    assert.strictEqual(seek.posterId, "111");
    assert.deepStrictEqual(seek.params, { size: 5, komi: 2 });
    assert.strictEqual(world.home.sent.length, 1);
    assert.strictEqual(world.home.createdThreads.length, 0);
  });
}

test("a second one is refused: You already have an open game", async (t) => {
  const world = setup(t);
  await postSeek(world);
  world.clock.time += 30_000;
  assert.deepStrictEqual(
    await send(world, "newGame", {}),
    rejected("You already have an open game"),
  );
  assert.strictEqual(seeks.all().length, 1);
});

test("an open game with options no game can start with is refused", async (t) => {
  const world = setup(t);
  const answered = await send(world, "newGame", { size: 20 });
  assert.strictEqual(answered.status, "rejected");
  assert.ok(answered.reason);
  assert.deepStrictEqual(seeks.all(), []);
  // Nothing was posted, so there's no wait
  await postSeek(world);
});

test("joining by request starts the game and answers with its id", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  const answered = await send(world, "joinSeek", { seekId: id }, world.asBob);
  const thread = world.home.createdThreads[0];
  const saved = util.getGameData({ channel: thread });
  assert.deepStrictEqual(answered, {
    status: "done",
    result: { gameId: saved.gameId, channelId: thread.id },
  });
  assert.deepStrictEqual([saved.player1Id, saved.player2Id].sort(), [
    "111",
    "222",
  ]);
  assert.strictEqual(seeks.get(id), undefined);
});

test("joining a seek that's gone, your own, or one you can't see is refused", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  world.clock.time += 30_000;
  const join = (seekId, who) => send(world, "joinSeek", { seekId }, who);
  assert.deepStrictEqual(
    await join("gone", world.asBob),
    rejected("Seek unavailable"),
  );
  assert.deepStrictEqual(await join(id), rejected("That's your own game"));
  world.home.permissionsFor = () => new PermissionsBitField([]);
  assert.deepStrictEqual(
    await join(id, world.asBob),
    rejected("Seek unavailable"),
  );
  assert.ok(seeks.get(id));
  assert.strictEqual(world.home.createdThreads.length, 0);
});

for (const [what, arrange] of [
  ["in a server not in the config", (w, seek) => (seek.guildId = "11")],
  ["whose channel is gone", (w) => w.channels.delete(HOME)],
]) {
  test(`a seek ${what} is unavailable`, async (t) => {
    const world = setup(t);
    const seek = await postSeek(world);
    arrange(world, seek);
    for (const type of ["joinSeek", "cancelSeek"]) {
      assert.deepStrictEqual(
        await send(world, type, { seekId: seek.id }, world.asBob),
        rejected("Seek unavailable"),
      );
    }
    assert.ok(seeks.get(seek.id));
  });
}

test("a bot can't join by request", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  world.store.linkedUid = async () => "u-bot";
  const who = { uid: "u-bot", discordId: "888" };
  const answered = await send(world, "joinSeek", { seekId: id }, who);
  assert.strictEqual(answered.status, "rejected");
  assert.match(answered.reason, /I don't know how to play/);
  assert.ok(seeks.get(id));
});

// The first join to claim the seek is held while the other arrives
for (const first of ["button", "request"]) {
  test(`a request and a button joining at once start one game, the ${first} first`, async (t) => {
    const world = setup(t);
    const seek = await postSeek(world);
    const message = await world.home.messages.fetch(seek.messageId);
    const press = h.buttonInteraction(
      world.home,
      world.members.get("333"),
      `seek:join:${seek.id}`,
      message,
    );
    const { fetch } = world.home.messages;
    let letGo;
    const held = new Promise((resolve) => (letGo = resolve));
    let reached;
    const claimed = new Promise((resolve) => (reached = resolve));
    world.home.messages.fetch = async (id) => {
      reached();
      await held;
      return fetch(id);
    };
    const request = () =>
      send(world, "joinSeek", { seekId: seek.id }, world.asBob);
    const button = () => seeks.handleButton(press, world.client);

    let pressed;
    let answered;
    if (first === "button") {
      pressed = button();
      await claimed;
      answered = await request();
      letGo();
      await pressed;
      assert.deepStrictEqual(answered, rejected("Seek unavailable"));
      assert.deepStrictEqual(press.calls, [["deferUpdate"]]);
    } else {
      const requested = request();
      await claimed;
      await button();
      letGo();
      answered = await requested;
      assert.strictEqual(answered.status, "done");
      assert.deepStrictEqual(press.calls[1], [
        "followUp",
        { content: "That game is being started.", ephemeral: true },
      ]);
    }
    assert.strictEqual(world.home.createdThreads.length, 1);
    const { player1Id, player2Id } = util.getGameData({
      channel: world.home.createdThreads[0],
    });
    assert.deepStrictEqual([player1Id, player2Id].sort(), [
      "111",
      first === "button" ? "333" : "222",
    ]);
  });
}

test("cancelling by request, by the poster only", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  assert.deepStrictEqual(
    await send(world, "cancelSeek", { seekId: id }, world.asBob),
    rejected("Seek unavailable"),
  );
  assert.ok(seeks.get(id));
  assert.deepStrictEqual(await send(world, "cancelSeek", { seekId: id }), {
    status: "done",
  });
  assert.strictEqual(seeks.get(id), undefined);
  assert.deepStrictEqual(
    await send(world, "cancelSeek", { seekId: id }),
    rejected("Seek unavailable"),
  );
});

test("posting and joining share the 30-second gap; cancelling doesn't", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  const join = () => send(world, "joinSeek", { seekId: id });
  assert.deepStrictEqual(await join(), rejected(TOO_FAST));
  assert.deepStrictEqual(await send(world, "cancelSeek", { seekId: id }), {
    status: "done",
  });
  assert.deepStrictEqual(await send(world, "newGame", {}), rejected(TOO_FAST));
  world.clock.time += 30_000;
  const seek = await postSeek(world);
  const joined = await send(
    world,
    "joinSeek",
    { seekId: seek.id },
    world.asBob,
  );
  assert.strictEqual(joined.status, "done");
  assert.deepStrictEqual(
    await send(world, "newGame", { opponentId: "111" }, world.asBob),
    rejected(TOO_FAST),
  );
});

test("a join that made a thread and failed counts toward the gap", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  const { create } = world.home.threads;
  world.home.threads.create = (options) => {
    const thread = create(options);
    thread.members.add = async () => {
      throw new Error("Missing Access");
    };
    return thread;
  };
  t.mock.method(console, "error", () => {});
  const join = () => send(world, "joinSeek", { seekId: id }, asCy);
  assert.strictEqual((await join()).status, "rejected");
  assert.deepStrictEqual(await join(), rejected(TOO_FAST));
});

test("with seeks off, all three are Invalid request, and a challenge still works", async (t) => {
  const config = {
    seeks: false,
    guilds: { [GUILD]: { homeChannelId: HOME } },
  };
  const world = setup(t, { config });
  for (const [type, payload] of [
    ["newGame", {}],
    ["joinSeek", { seekId: "1" }],
    ["cancelSeek", { seekId: "1" }],
  ]) {
    assert.deepStrictEqual(
      await send(world, type, payload),
      rejected("Invalid request"),
    );
  }
  const challenge = await send(world, "newGame", { opponentId: "222" });
  assert.strictEqual(challenge.status, "done");
});

// Ann and Bob's game over, ready to be followed by another in its thread
async function finishedSetup(t, options) {
  const world = setup(t, options);
  await resign.execute(h.interaction(world.channel, ann()));
  world.channel.sent.length = 0;
  return world;
}

const follow = (world, extra, payload = {}) =>
  world.request(
    "newGame",
    { opponentId: "222", ...payload },
    { gameId: world.game.gameId, ...extra },
  );

test("a new game naming a finished game starts in its thread, with the new options", async (t) => {
  const world = await finishedSetup(t);
  await world.handle(follow(world, {}, { size: 6, color: "black" }));
  const saved = util.getGameData({ channel: world.channel });
  assert.notStrictEqual(saved.gameId, world.game.gameId);
  assert.deepStrictEqual(world.finished, [
    {
      id: "r1",
      status: "done",
      result: { gameId: saved.gameId, channelId: THREAD },
    },
  ]);
  assert.strictEqual(saved.size, 6);
  assert.strictEqual(saved.player2Id, "111");
  assert.strictEqual(world.channel.createdThreads.length, 0);
  assert.strictEqual(world.home.createdThreads.length, 0);
  assert.strictEqual(world.home.sent.length, 0);
  // The first board is posted after the request is answered
  await tick();
  assert.strictEqual(world.channel.sent.length, 1);
});

test("either player may start it, whichever side they had", async (t) => {
  const world = await finishedSetup(t);
  await world.handle(follow(world, world.asBob, { opponentId: "111" }));
  assert.strictEqual(world.finished[0].status, "done");
  assert.strictEqual(world.finished[0].result.channelId, THREAD);
});

test("the earlier game is marked as moved on", async (t) => {
  const world = await finishedSetup(t);
  const marks = [];
  world.client.users = h.fakeUsers();
  const mirror = mirrorModule.start(world.client, {
    config: {
      guilds: { [GUILD]: {} },
      requests: false,
      chat: false,
      seeks: false,
    },
    store: {
      collection: "t_gamesPublic",
      writeGame: async () => {},
      writeGameKeepingPlayers: async () => {},
      writeProfile: async () => {},
      markChannelGone: async () => {},
      ongoingGames: async () => [],
      setNextGame: async (...args) => void marks.push(args.join(" ")),
    },
    log: () => {},
    onError: (err) => world.errors.push(err),
  });
  t.after(() => mirror.stop());
  await mirror.idle();
  marks.length = 0;

  await world.handle(follow(world));
  await mirror.idle();
  const { gameId } = util.getGameData({ channel: world.channel });
  assert.deepStrictEqual([...new Set(marks)], [`${THREAD} ${gameId}`]);
});

for (const [what, arrange] of [
  [
    "gone",
    (w) => {
      const { fetch } = w.client.channels;
      w.client.channels.fetch = async (id) => {
        // Discord's "Unknown Channel"
        if (id === THREAD) throw discordError(10003);
        return fetch(id);
      };
    },
  ],
  ["unknown", (w) => (w.store.gameChannel = async () => null)],
  [
    "in a server no longer listed",
    (w) =>
      (w.store.gameChannel = async () => ({
        channelId: THREAD,
        guildId: "11",
      })),
  ],
]) {
  test(`if the thread is ${what}, it starts in the home channel`, async (t) => {
    const world = await finishedSetup(t);
    arrange(world);
    await world.handle(follow(world));
    const thread = world.home.createdThreads[0];
    const { gameId } = util.getGameData({ channel: thread });
    assert.deepStrictEqual(world.finished, [
      { id: "r1", status: "done", result: { gameId, channelId: thread.id } },
    ]);
    assert.strictEqual(world.channel.sent.length, 0);
  });
}

test("a thread that can't be fetched for now is not replaced", async (t) => {
  const world = await finishedSetup(t);
  const { fetch } = world.client.channels;
  world.client.channels.fetch = async (id) => {
    if (id === THREAD) throw discordError(500);
    return fetch(id);
  };
  await assertRejected(world, follow(world), "Something went wrong.");
  assert.strictEqual(world.errors.length, 1);
  assert.strictEqual(world.home.createdThreads.length, 0);
});

for (const [what, extra, opponentId] of [
  ["a third member", { uid: "u-cy", discordId: "333" }, "222"],
  ["a player naming someone else", {}, "333"],
  ["a player naming themselves", {}, "111"],
]) {
  test(`only that game's two players may, against each other: ${what}`, async (t) => {
    const world = await finishedSetup(t);
    await assertRejected(
      world,
      follow(world, extra, { opponentId }),
      "Game unavailable",
    );
    assert.strictEqual(world.channel.sent.length, 0);
    assert.strictEqual(world.home.sent.length, 0);
    assert.strictEqual(world.home.createdThreads.length, 0);
  });
}

test("one who isn't a player is told nothing of the game running there", async (t) => {
  const world = setup(t);
  const asCy = { uid: "u-cy", discordId: "333" };
  await assertRejected(world, follow(world, asCy), "Game unavailable");
  assert.strictEqual(world.channel.sent.length, 0);
});

test("a game whose thread takBot knows nothing of is unavailable", async (t) => {
  const world = await finishedSetup(t);
  util.cleanupFiles(THREAD, true);
  await assertRejected(world, follow(world), "Game unavailable");
  assert.strictEqual(world.channel.sent.length, 0);
});

test("players are those of the thread's last game, when its turn comes", async (t) => {
  const world = await finishedSetup(t);
  const guild = await world.client.guilds.fetch(GUILD);
  const fetchMember = guild.members.fetch;
  guild.members.fetch = async (options) => {
    guild.members.fetch = fetchMember;
    h.seedGame(world.channel, { player1Id: "333", player1: "Cy" });
    return fetchMember(options);
  };
  await world.handle(follow(world));
  assert.deepStrictEqual(world.finished, [
    { id: "r1", status: "rejected", reason: "Game unavailable" },
  ]);
  assert.strictEqual(world.channel.sent.length, 0);
});

test("refused while a game is running there", async (t) => {
  const world = setup(t);
  await assertRejected(world, follow(world), "There's a game in progress!");
  assert.strictEqual(world.channel.sent.length, 0);
});

test("a failed start leaves the finished game's thread as it was", async (t) => {
  const world = await finishedSetup(t);
  await assertRejected(world, follow(world, {}, { komi: 9 }), "Invalid komi.");
  assert.strictEqual(world.channel.deleted, false);
  assert.strictEqual(world.channel.sent.length, 0);
});

const waits =
  "a new game waiting for its thread holds up none from the home channel";
test(waits, { timeout: 5000 }, async (t) => {
  const world = setup(t);
  const send = world.channel.send;
  let release;
  world.channel.send = async (content) => {
    await new Promise((resolve) => (release = resolve));
    return send(content);
  };
  // Done once made, though the thread stays busy with its post
  await world.handle(world.request("resign", { plyIndex: 0 }));
  world.channel.send = send;
  const next = world.handle(follow(world));
  await world.handle(
    world.request(
      "newGame",
      { opponentId: "222" },
      { uid: "u-cy", discordId: "333" },
    ),
  );
  assert.deepStrictEqual(
    world.finished.map(({ id }) => id),
    ["r1", "r3"],
  );
  release();
  await next;
  assert.strictEqual(outcomes(world).r2, "done");
});

test("a seek can't name a game", async (t) => {
  const world = await finishedSetup(t);
  await assertRejected(
    world,
    world.request("newGame", { size: 5 }, { gameId: world.game.gameId }),
    "Invalid request",
  );
  assert.deepStrictEqual(seeks.all(), []);
});

for (const [what, gameId] of [
  ["a number", 5],
  ["empty", ""],
]) {
  test(`a new game whose gameId is ${what} is invalid`, async (t) => {
    const world = await finishedSetup(t);
    await assertRejected(world, follow(world, { gameId }), "Invalid request");
  });
}

const timeOut = (world, id) => {
  world.members.get(id).isCommunicationDisabled = () => true;
  return () => (world.members.get(id).isCommunicationDisabled = () => false);
};

// Leave a channel's members only the permissions given
const allow = (channel, flags) => {
  const { permissionsFor } = channel;
  channel.permissionsFor = () => new PermissionsBitField(flags);
  return () => (channel.permissionsFor = permissionsFor);
};

// Refused with nothing made, and no wait before trying again once allowed
async function assertNotStarted(world, lift, type, payload, who, extra) {
  const made = () => ({
    sent: [world.home.sent.length, world.channel.sent.length],
    threads: world.home.createdThreads.length,
    seeks: seeks.all().map(({ id }) => id),
  });
  const attempt = () => send(world, type, payload, { ...who, ...extra });
  const before = made();
  assert.deepStrictEqual(await attempt(), rejected("Not allowed to post"));
  assert.deepStrictEqual(made(), before);
  lift();
  assert.strictEqual((await attempt()).status, "done");
}

const { ViewChannel, UseApplicationCommands } = PermissionFlagsBits;

for (const [what, arrange, payload] of [
  ["a timed-out poster", (w) => timeOut(w, "111"), {}],
  [
    "a poster who can't view the home channel",
    (w) => allow(w.home, [UseApplicationCommands]),
    {},
  ],
  [
    "a poster without UseApplicationCommands",
    (w) => allow(w.home, [ViewChannel]),
    {},
  ],
  ["a timed-out challenger", (w) => timeOut(w, "111"), { opponentId: "222" }],
  [
    "a challenger who can't view the home channel",
    (w) => allow(w.home, [UseApplicationCommands]),
    { opponentId: "222" },
  ],
  [
    "a challenger without UseApplicationCommands",
    (w) => allow(w.home, [ViewChannel]),
    { opponentId: "222" },
  ],
]) {
  test(`${what} starts nothing`, async (t) => {
    const world = setup(t);
    await assertNotStarted(world, arrange(world), "newGame", payload);
  });
}

test("a timed-out joiner starts nothing", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  const lift = timeOut(world, "222");
  await assertNotStarted(world, lift, "joinSeek", { seekId: id }, world.asBob);
});

test("a timed-out joiner who can't view the channel is told nothing of it", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  timeOut(world, "222");
  allow(world.home, []);
  assert.deepStrictEqual(
    await send(world, "joinSeek", { seekId: id }, world.asBob),
    rejected("Seek unavailable"),
  );
});

test("a timed-out poster can still cancel", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  timeOut(world, "111");
  assert.deepStrictEqual(await send(world, "cancelSeek", { seekId: id }), {
    status: "done",
  });
});

// A finished game's thread, under the home channel
async function threadSetup(t) {
  const world = await finishedSetup(t);
  Object.assign(world.channel, { isThread: () => true, parent: world.home });
  return world;
}

for (const [what, arrange] of [
  ["a timed-out player", (w) => timeOut(w, "111")],
  [
    "a player without UseApplicationCommands in the thread's parent",
    (w) => allow(w.home, [ViewChannel]),
  ],
]) {
  test(`${what} starts nothing in a finished game's thread`, async (t) => {
    const world = await threadSetup(t);
    const lift = arrange(world);
    const payload = { opponentId: "222" };
    const extra = { gameId: world.game.gameId };
    await assertNotStarted(world, lift, "newGame", payload, {}, extra);
  });
}

test("a joiner who has left the server is told so", async (t) => {
  const world = setup(t);
  const { id } = await postSeek(world);
  world.members.delete("222");
  assert.deepStrictEqual(
    await send(world, "joinSeek", { seekId: id }, world.asBob),
    rejected("Not in the server"),
  );
});

for (const falsy of [
  { size: 0, opening: "" },
  { size: "", opening: false },
]) {
  test(`a seek by request leaves out ${JSON.stringify(falsy)}`, async (t) => {
    const world = setup(t);
    const seek = await postSeek(world, { ...falsy, komi: 0 });
    assert.deepStrictEqual(seek.params, { komi: 0 });
  });
}

// Each type that's made in a game's thread, with what Ann would send there
const IN_THREAD = {
  move: () => ({ payload: movePayload }),
  async undo(world) {
    await h.play(world.channel, ["a1"]);
    return { payload: { plyIndex: 1 } };
  },
  draw: () => ({ payload: { plyIndex: 0 } }),
  async rematch(world) {
    await resign.execute(h.interaction(world.channel, ann()));
    return { payload: {} };
  },
  async newGame(world) {
    await resign.execute(h.interaction(world.channel, ann()));
    const extra = { gameId: world.game.gameId };
    return { payload: { opponentId: "222" }, extra };
  },
  chat: () => ({ payload: { text: "hello" } }),
};

// A world whose game is in a thread of the home channel, ready for the type,
// and a way to make that request
async function readyInThread(t, type) {
  const world = type === "chat" ? chatSetup(t) : setup(t);
  Object.assign(world.channel, { isThread: () => true, parent: world.home });
  const { payload, extra } = await IN_THREAD[type](world);
  // Let what that posted arrive
  await tick();
  return { world, make: () => world.request(type, payload, extra) };
}

// Refused with nothing posted or changed, and no wait before trying again
async function assertHeldBack(world, make, lift) {
  const made = () => ({
    sent: [world.home.sent.length, world.channel.sent.length],
    posted: world.posted?.length,
    threads: world.home.createdThreads.length,
    name: world.channel.name,
  });
  const before = made();
  await assertRejected(world, make(), "Not allowed to post");
  await tick();
  assert.deepStrictEqual(made(), before);
  lift();
  const next = make();
  await world.handle(next);
  assert.strictEqual(answer(world, next.id).status, "done");
}

// Lock the thread. What it returns makes its member one who manages threads.
function lock(world) {
  world.channel.locked = true;
  const { permissionsFor } = world.channel;
  return () =>
    (world.channel.permissionsFor = function () {
      return new PermissionsBitField(permissionsFor.call(this).bitfield).add(
        PermissionFlagsBits.ManageThreads,
      );
    });
}

for (const type of Object.keys(IN_THREAD)) {
  test(`a timed-out member's ${type} is refused`, async (t) => {
    const { world, make } = await readyInThread(t, type);
    await assertHeldBack(world, make, timeOut(world, "111"));
  });

  test(`a ${type} in a locked thread takes Manage Threads`, async (t) => {
    const { world, make } = await readyInThread(t, type);
    await assertHeldBack(world, make, lock(world));
  });
}

for (const [what, arrange] of [
  ["from a timed-out member", (w) => timeOut(w, "111")],
  ["in a locked thread", lock],
  [
    "from a member who can neither post nor use commands",
    (w) => allow(w.channel, []),
  ],
]) {
  test(`a resignation ${what} is taken`, async (t) => {
    const world = setup(t);
    Object.assign(world.channel, { isThread: () => true, parent: world.home });
    arrange(world);
    assert.deepStrictEqual(await send(world, "resign", { plyIndex: 0 }), {
      status: "done",
    });
  });
}

test("a chat refused for a locked thread doesn't count against the limit", async (t) => {
  const { world, make } = await readyInThread(t, "chat");
  const lift = lock(world);
  for (let i = 0; i < 5; i++) await world.handle(make());
  lift();
  const next = make();
  await world.handle(next);
  assert.strictEqual(answer(world, next.id).status, "done");
});

for (const type of ["move", "undo", "draw", "rematch", "newGame"]) {
  test(`a ${type} in a thread whose parent can't be had is unavailable`, async (t) => {
    const { world, make } = await readyInThread(t, type);
    world.channel.parent = null;
    world.channels.delete(HOME);
    await assertRejected(world, make(), "Game unavailable");
  });
}

test("a move's uncached thread parent is fetched to tell permissions", async (t) => {
  const world = setup(t);
  const { permissionsFor } = world.channel;
  // As discord.js does, a thread's permissions can't be told without its parent
  Object.assign(world.channel, {
    isThread: () => true,
    parentId: HOME,
    parent: null,
    permissionsFor() {
      return this.parent ? permissionsFor() : null;
    },
  });
  const { fetch } = world.client.channels;
  world.client.channels.fetch = async (id) => {
    const found = await fetch(id);
    if (id === HOME) world.channel.parent = found;
    return found;
  };
  assert.deepStrictEqual(await send(world, "move", movePayload), {
    status: "done",
  });
});

test("a seek posted where not everyone can see is answered as unlisted", async (t) => {
  const world = setup(t);
  const { permissionsFor } = world.home;
  // The @everyone role has its guild's id
  world.home.permissionsFor = (who) =>
    who === GUILD ? new PermissionsBitField() : permissionsFor(who);
  const { result } = await send(world, "newGame", { size: 5 });
  assert.strictEqual(result.listed, false);
});

test("a seek posted from PTN Ninja pings it too", async (t) => {
  const world = setup(t);
  seeks.setPingRole("123");
  t.after(() => seeks.setPingRole(null));
  world.home.guild.roles = { cache: new Map([["123", {}]]) };
  await postSeek(world);
  const [{ content, allowedMentions }] = world.home.sent;
  assert.match(content, /^Ann is looking for a game: 5x5 <@&123>$/);
  assert.deepStrictEqual(allowedMentions, { parse: [], roles: ["123"] });
});
