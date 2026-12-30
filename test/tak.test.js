const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const tak = require("../commands/tak");
const resign = require("../commands/resign");
const { createRemoteMessage } = require("../remote");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const client = { user: { id: "999" } };

function slash(channel, values, member = ann()) {
  const ix = h.interaction(channel, member);
  ix.options = h.options({ opponent: bob(), ...values });
  return ix;
}

test("/tak makes a thread, adds both players and posts the first board", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  const ix = slash(home, { color: 1, size: 6, komi: 2 });
  await tak.execute(ix, client);
  const thread = home.createdThreads[0];
  assert.strictEqual(thread.name, "Ann-🆚-Bob");
  assert.deepStrictEqual(thread.addedMembers, ["111", "222"]);
  assert.deepStrictEqual(ix.replies, [
    { content: `<#${thread.id}>`, ephemeral: false },
  ]);
  assert.strictEqual(thread.sent.length, 1);
  assert.match(thread.sent[0].content, /^Your turn 1, <@111>\./);
  const game = util.getGameData({ channel: thread });
  assert.strictEqual(game.player1Id, "111");
  assert.strictEqual(game.player2Id, "222");
  assert.strictEqual(game.size, 6);
  assert.strictEqual(game.komi, 2);
  assert.strictEqual(game.opening, "swap");
  assert.strictEqual(game.inactiveInterval, 864e5);
  assert.strictEqual(
    fs.readdirSync(path.join(paths.getRoot(), "ptn")).length,
    1,
  );
});

test("/tak with color 2 puts the starter second, and takes piece counts and toggles", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(
    slash(home, {
      color: 2,
      size: 5,
      caps: 2,
      flats1: 12,
      "inactive-interval": -1,
      "flat-counts": false,
      scratchboard: false,
      blind: true,
      highlight: "pieces",
    }),
    client,
  );
  const game = util.getGameData({ channel: home.createdThreads[0] });
  assert.strictEqual(game.player1Id, "222");
  assert.strictEqual(game.player2Id, "111");
  assert.strictEqual(game.caps, 2);
  assert.strictEqual(game.flats1, 12);
  assert.strictEqual(game.inactiveInterval, -1);
  assert.strictEqual(game.flatCounts, false);
  assert.strictEqual(game.scratchboard, false);
  assert.strictEqual(game.blind, true);
  assert.strictEqual(game.hlPieces, true);
});

test("/tak refuses bad options with a private reply", async (t) => {
  h.useTempRoot(t);
  // parseTheme logs the JSON error of the bad theme
  t.mock.method(console, "log", () => {});
  const cases = [
    [{ size: 9 }, "Invalid board size."],
    [{ komi: 5 }, "Invalid komi."],
    [{ opening: "x" }, "Invalid opening."],
    [{ theme: "{not json" }, "Invalid theme"],
    [{ opponent: null }, "Invalid opponent"],
    [
      { opponent: { id: "999", displayName: "takBot" } },
      "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!",
    ],
  ];
  for (const [values, reply] of cases) {
    const home = h.fakeChannel("500", "tak-challenges");
    const ix = slash(home, values);
    await tak.execute(ix, client);
    assert.deepStrictEqual(ix.replies, [{ content: reply, ephemeral: true }]);
    assert.strictEqual(home.createdThreads.length, 0);
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
});

test("/tak is refused while a game is in progress", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = slash(channel, {});
  await tak.execute(ix, client);
  assert.deepStrictEqual(ix.replies, [
    { content: "There's a game in progress!", ephemeral: true },
  ]);
});

test("/tak in a finished game's channel reuses the channel", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const first = h.seedGame(channel);
  await resign.execute(h.interaction(channel, ann()));
  const ix = slash(channel, { color: 2, size: 4 });
  await tak.execute(ix, client);
  assert.strictEqual(channel.createdThreads.length, 0);
  assert.strictEqual(channel.name, "Bob-🆚-Ann");
  const game = util.getGameData({ channel });
  assert.strictEqual(game.size, 4);
  assert.strictEqual(game.player1Id, "222");
  assert.notStrictEqual(game.gameId, first.gameId);
  assert.match(ix.replies[0].content, /^Your turn 1, <@222>\./);
});

test("/tak says so privately when the thread can't be made, and leaves nothing", async (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const home = h.fakeChannel("500", "tak-challenges");
  home.threads.create = () => {
    throw new Error("no threads");
  };
  const ix = slash(home, {});
  await tak.execute(ix, client);
  assert.deepStrictEqual(ix.replies, [
    { content: "I wasn't able to create a new channel.", ephemeral: true },
  ]);
  assert.deepStrictEqual(fs.readdirSync(path.join(paths.getRoot(), "ptn")), []);
  assert.deepStrictEqual(
    fs.readdirSync(path.join(paths.getRoot(), "data")),
    [],
  );
});

function ptnOf(channel) {
  const { gameId } = util.getGameData({ channel });
  return fs.readFileSync(paths.ptnFile(gameId), "utf8");
}

test("the PTN file carries the game's piece counts", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(slash(home, { caps: 2, flats: 20 }), client);
  const ptn = ptnOf(home.createdThreads[0]);
  assert.match(ptn, /\[caps "2"\]\n\[flats "20"\]\n/);
  assert.doesNotMatch(ptn, /caps[12]|flats[12]/);
});

test("the PTN file carries per-player piece counts", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(
    slash(home, { caps1: 1, flats1: 18, caps2: 0, flats2: 21 }),
    client,
  );
  const ptn = ptnOf(home.createdThreads[0]);
  assert.match(
    ptn,
    /\[caps1 "1"\]\n\[flats1 "18"\]\n\[caps2 "0"\]\n\[flats2 "21"\]\n/,
  );
  assert.doesNotMatch(ptn, /\[caps "|\[flats "/);
});

test("a game with no piece counts has none in its PTN file", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(slash(home, {}), client);
  assert.doesNotMatch(ptnOf(home.createdThreads[0]), /caps|flats/);
});

test("a rematch's PTN file carries the same piece counts", async (t) => {
  h.useTempRoot(t);
  const home = h.fakeChannel("500", "tak-challenges");
  await tak.execute(
    slash(home, { color: 1, caps: 2, flats: 20, flats1: 18, caps2: 0 }),
    client,
  );
  const thread = home.createdThreads[0];
  const first = ptnOf(thread);
  await resign.execute(h.interaction(thread, ann()));
  await require("../commands/rematch").execute(h.interaction(thread, ann()));
  const second = ptnOf(thread);
  assert.notStrictEqual(second, first);
  for (const tag of ["caps", "flats", "flats1", "caps2"]) {
    const line = first.match(new RegExp(`\\[${tag} "\\d+"\\]\\n`))[0];
    assert.ok(second.includes(line), tag);
  }
});

test("a game stored under the option's old name still has its scratch board off", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("700", "old-game");
  const metaDir = path.join(paths.channelDir(channel.id), "meta");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(
    path.join(metaDir, "game.json"),
    JSON.stringify({ gameId: "g1", allowLinks: false }),
  );
  const game = util.getGameData({ channel });
  assert.strictEqual(game.scratchboard, false);
  assert.ok(!("allowLinks" in game));
});

test("/tak shows each default beside its option, not among the choices", () => {
  const { options } = tak.data.toJSON();
  for (const { name, description, required, choices = [] } of options) {
    if (!required) assert.match(description, /\([^()]+\)$/, name);
    assert.doesNotMatch(description, /default/i, name);
    for (const choice of choices) {
      assert.doesNotMatch(choice.name, /default/i, name);
    }
  }
});

test("each highlight is saved as the board draws it, and carries over", () => {
  const cases = [
    ["squares", {}],
    ["pieces", { hlPieces: true }],
    ["both", { hlPieces: true, hlSquares: true }],
    ["none", { hlSquares: false }],
  ];
  const tps = "x6/x6/x6/x6/x6/1,x5 2 2";
  const images = new Set();
  for (const [highlight, prefs] of cases) {
    assert.deepStrictEqual(util.getBoardPrefs({ highlight }, null), prefs);
    assert.deepStrictEqual(util.getBoardPrefs({}, prefs), prefs);
    const board = { ...prefs, size: 6, moveNumber: 2, turnMarker: "2", tps };
    const canvas = util.drawBoard({ ...board, hl: "a1" }, "discord");
    images.add(canvas.toDataURL());
  }
  assert.strictEqual(images.size, 4);
});

const ptnFiles = () => {
  const dir = path.join(paths.getRoot(), "ptn");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
// The parser takes no 9, so a 9x9 row is written in two parts
const emptyTps = (size) => {
  const row = size > 8 ? `x8,x${size > 9 ? size - 8 : ""}` : `x${size}`;
  return `${Array(size).fill(row).join("/")} 1 1`;
};
// From Discord and from PTN Ninja, with how each is told of a refusal
const callers = {
  "/tak": async (channel, params) => {
    const ix = slash(channel, params);
    await tak.execute(ix, client);
    return ix.replies.map(({ content }) => content)[0];
  },
  "a remote start": async (channel, params) => {
    const msg = createRemoteMessage({ channel, member: ann() });
    await tak.startGame(msg, bob(), params);
    return msg.rejection;
  },
};

for (const [who, start] of Object.entries(callers)) {
  for (const size of [2, 9]) {
    test(`${who} with a ${size}x${size} TPS is refused before any thread`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      assert.strictEqual(
        await start(home, { tps: emptyTps(size) }),
        "Invalid board size.",
      );
      assert.strictEqual(home.createdThreads.length, 0);
      assert.deepStrictEqual(ptnFiles(), []);
    });
  }

  for (const size of [3, 8]) {
    test(`${who} starts a game from a ${size}x${size} TPS`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      await start(home, { tps: emptyTps(size) });
      const game = util.getGameData({ channel: home.createdThreads[0] });
      assert.strictEqual(game.size, size);
    });
  }

  test(`${who} whose board can't be drawn makes no thread`, async (t) => {
    h.useTempRoot(t);
    t.mock.method(console, "error", () => {});
    const home = h.fakeChannel("500", "tak-challenges");
    const meta = path.join(paths.channelDir(home.id), "meta");
    fs.mkdirSync(meta, { recursive: true });
    fs.writeFileSync(path.join(meta, "theme"), "no-such-theme");
    assert.strictEqual(
      await start(home, {}),
      "Something went wrong when I tried to draw the board.",
    );
    assert.strictEqual(home.createdThreads.length, 0);
    assert.deepStrictEqual(ptnFiles(), []);
  });
}

test("a remote start says when it has made a thread, though it fails", async (t) => {
  h.useTempRoot(t);
  t.mock.method(console, "error", () => {});
  const home = h.fakeChannel("500", "tak-challenges");
  home.threads.create = async () => {
    const thread = h.fakeChannel("501");
    thread.members.add = async () => {
      throw new Error("no members");
    };
    return thread;
  };
  const msg = createRemoteMessage({ channel: home, member: ann() });
  await tak.startGame(msg, bob());
  assert.strictEqual(msg.rejection, "I wasn't able to create a new channel.");
  assert.strictEqual(msg.madeThread, true);
});

// A 3x3 TPS of the given length, made long by its move number
const longTps = (length) => {
  const start = "x3/x3/x3 1 ";
  return start + "1".padStart(length - start.length, "0");
};

for (const [who, start] of Object.entries(callers)) {
  for (const [what, tps] of [
    ["x88", "x88 1 1"],
    ["a count of millions", "x8888888/x3/x3 1 1"],
    ["1001 characters", longTps(1001)],
  ]) {
    test(`${who} with a TPS of ${what} is refused before it's read`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      const before = Date.now();
      assert.strictEqual(await start(home, { tps }), "Invalid TPS notation");
      assert.ok(Date.now() - before < 500);
      assert.strictEqual(home.createdThreads.length, 0);
      assert.deepStrictEqual(ptnFiles(), []);
    });
  }

  test(`${who} takes a TPS of 1000 characters`, async (t) => {
    h.useTempRoot(t);
    const home = h.fakeChannel("500", "tak-challenges");
    await start(home, { tps: longTps(1000) });
    assert.strictEqual(home.createdThreads.length, 1);
  });

  for (const name of ["caps", "flats", "caps1", "flats1", "caps2", "flats2"]) {
    test(`${who} takes 100 ${name} and no more`, async (t) => {
      h.useTempRoot(t);
      const home = h.fakeChannel("500", "tak-challenges");
      assert.strictEqual(
        await start(home, { [name]: 101 }),
        `Invalid ${name}.`,
      );
      assert.strictEqual(home.createdThreads.length, 0);
      await start(home, { [name]: 100 });
      const game = util.getGameData({ channel: home.createdThreads[0] });
      assert.strictEqual(game[name], 100);
    });
  }
}

test("/tak's piece counts stop at 100 in Discord too", () => {
  const counts = tak.data
    .toJSON()
    .options.filter(({ name }) => /^(caps|flats)[12]?$/.test(name));
  assert.deepStrictEqual(
    counts.map(({ max_value }) => max_value),
    Array(6).fill(100),
  );
});
